import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ToolExecutionContext } from "./types.ts";

const MAX_FILES = 300;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout: 3000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function gitBytes(cwd: string, args: string[]): Buffer | null {
  try {
    return execFileSync("git", args, { cwd, timeout: 3000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

function dirtyFiles(root: string): Set<string> | null {
  const out = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (out === null) return null;
  const files = new Set<string>();
  for (const entry of out.split("\0")) {
    if (entry.length > 3) files.add(entry.slice(3));
  }
  return files.size > MAX_FILES ? null : files;
}

function safeRead(path: string): Buffer | null {
  try {
    return statSync(path).size <= MAX_FILE_BYTES ? readFileSync(path) : null;
  } catch {
    return null;
  }
}

/**
 * Makes files changed by a shell command visible to /rewind. Files already modified are
 * snapshotted before the command; files that become modified afterwards are restored to HEAD
 * (or removed, when untracked). Does nothing outside a git repository.
 */
export function beginBashCheckpoint(ctx: ToolExecutionContext): () => void {
  const root = git(ctx.workspaceRoot, ["rev-parse", "--show-toplevel"])?.trim();
  const before = root ? dirtyFiles(root) : null;
  if (!root || !before) return () => undefined;
  for (const rel of before) {
    const abs = join(root, rel);
    const bytes = safeRead(abs);
    if (bytes) ctx.checkpoints.snapshotFile(ctx.sessionNodeId, abs);
  }
  return () => {
    const after = dirtyFiles(root);
    if (!after) return;
    for (const rel of after) {
      if (before.has(rel)) continue;
      const abs = join(root, rel);
      ctx.checkpoints.recordPriorState(ctx.sessionNodeId, abs, gitBytes(root, ["show", `HEAD:${rel}`]));
    }
  };
}
