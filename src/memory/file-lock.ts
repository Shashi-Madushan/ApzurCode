import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Serialises a read-modify-write across every caller in this process and across
 * processes. The in-process queue is what stops parallel subagents from racing
 * each other; the lock file is what stops two apzur processes (for example on two
 * worktrees of the same remote) from racing each other.
 */

const DEFAULT_TIMEOUT_MS = 3_000;
const STALE_AFTER_MS = 10_000;
const POLL_MS = 20;

const queues = new Map<string, Promise<void>>();

export class LockTimeoutError extends Error {
  constructor(lockPath: string) {
    super(`${lockPath} is held by another process; give up and retry later.`);
    this.name = "LockTimeoutError";
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A held lock is stale when its owner is gone or it is far older than any write should take. */
function lockIsStale(lockPath: string): boolean {
  let holder: string;
  try {
    holder = readFileSync(lockPath, "utf8");
  } catch {
    return true; // vanished between calls: let the caller retry
  }
  const pid = Number(holder.split(/\s/, 1)[0]);
  if (Number.isInteger(pid) && pid !== process.pid) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs > STALE_AFTER_MS;
  } catch {
    return true;
  }
}

async function acquire(lockPath: string, timeoutMs: number): Promise<void> {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      // "wx" fails with EEXIST if the file is already there, so only one process can win.
      const fd = openSync(lockPath, "wx");
      try {
        writeSync(fd, `${process.pid} ${Date.now()}`);
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }

    if (lockIsStale(lockPath)) {
      // Renaming is atomic: when several waiters find the same stale lock, exactly one
      // of them removes it, and nobody can remove a lock that a live process just took.
      const junk = `${lockPath}.stale-${randomBytes(4).toString("hex")}`;
      try {
        renameSync(lockPath, junk);
        unlinkSync(junk);
      } catch {
        // another waiter broke it first
      }
      continue;
    }
    if (Date.now() >= deadline) throw new LockTimeoutError(lockPath);
    await sleep(POLL_MS);
  }
}

export async function withFileLock<T>(
  filePath: string,
  fn: () => T | Promise<T>,
  opts: { timeoutMs?: number } = {}
): Promise<T> {
  const previous = queues.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => turn);
  queues.set(filePath, queued);

  const lockPath = `${filePath}.lock`;
  let held = false;
  try {
    await previous;
    await acquire(lockPath, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    held = true;
    return await fn();
  } finally {
    if (held) {
      try {
        unlinkSync(lockPath);
      } catch {
        // already gone
      }
    }
    release();
    if (queues.get(filePath) === queued) queues.delete(filePath);
  }
}
