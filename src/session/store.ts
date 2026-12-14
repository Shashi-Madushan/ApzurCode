import { reportProblem } from "../core/problems.ts";
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, openSync, readSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, getCheckpointsDir, getSessionsDir, getSubagentLogsDir } from "../config/paths.ts";
import type { SessionEntry, SessionEntryType, TokenUsage } from "../core/types.ts";

export interface SessionSummary {
  sessionId: string;
  filePath: string;
  updatedAt: number;
  entryCount: number;
  preview: string;
}

const HEAD_BYTES = 64 * 1024;

function readSessionHead(filePath: string, size: number): { head: string; entryCount: number } {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.min(size, HEAD_BYTES));
    const read = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, read).toString("utf8");
    const headLines = head.split("\n").length - 1;
    const entryCount = size <= HEAD_BYTES ? headLines : Math.round((headLines / Math.max(1, read)) * size);
    return { head, entryCount };
  } finally {
    closeSync(fd);
  }
}

function generateId(prefix = "n"): string {
  const ts = Date.now().toString(36);
  const rand = randomBytes(4).toString("hex");
  return `${prefix}_${ts}_${rand}`;
}

export class SessionStore {
  readonly sessionId: string;
  readonly filePath: string;
  private entries = new Map<string, SessionEntry>();
  private orderedIds: string[] = [];
  private leafId: string | null = null;

  private persist: boolean;
  /** The last write was cut short; the next entry must start on its own line. */
  private needsNewline = false;

  constructor(workspaceRoot: string, sessionId?: string, opts: { persist?: boolean } = {}) {
    this.persist = opts.persist !== false;
    const dir = getSessionsDir(workspaceRoot);
    if (this.persist) ensureDir(dir);
    this.sessionId = sessionId ?? generateId("sess");
    this.filePath = join(dir, `${this.sessionId}.jsonl`);
    if (this.persist && existsSync(this.filePath)) {
      this.loadFromDisk();
    } else {
      this.append("session_meta", {
        workspaceRoot,
        createdAt: new Date().toISOString(),
      });
    }
  }

  private loadFromDisk(): void {
    const raw = readFileSync(this.filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    let skipped = 0;
    this.needsNewline = raw.length > 0 && !raw.endsWith("\n");
    let lastIndex = lines.length - 1;
    while (lastIndex > 0 && !lines[lastIndex]!.trim()) lastIndex--;
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as SessionEntry;
        if (entry && typeof entry.id === "string") {
          // If the parent's line was lost, link to the entry before it instead of dropping all earlier history.
          if (entry.parentId && !this.entries.has(entry.parentId)) entry.parentId = this.leafId;
          this.entries.set(entry.id, entry);
          this.orderedIds.push(entry.id);
          this.leafId = entry.id;
        }
      } catch {
        if (index !== lastIndex) skipped++;
      }
    }
    if (skipped > 0) reportProblem("session", `${skipped} unreadable line(s) in ${this.filePath} were skipped; parts of the history may be missing`);
  }

  append<T>(type: SessionEntryType, payload: T, usage?: TokenUsage): SessionEntry<T> {
    const entry: SessionEntry<T> = {
      id: generateId("e"),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      type,
      payload,
      ...(usage ? { usage } : {}),
    };
    if (this.persist) {
      appendFileSync(this.filePath, `${this.needsNewline ? "\n" : ""}${JSON.stringify(entry)}\n`, "utf8");
      this.needsNewline = false;
    }
    this.entries.set(entry.id, entry);
    this.orderedIds.push(entry.id);
    this.leafId = entry.id;
    return entry;
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  setLeafId(id: string): boolean {
    if (!this.entries.has(id)) return false;
    this.leafId = id;
    return true;
  }

  getEntry(id: string): SessionEntry | undefined {
    return this.entries.get(id);
  }

  getAllEntries(): SessionEntry[] {
    return this.orderedIds
      .map((id) => this.entries.get(id))
      .filter((e): e is SessionEntry => Boolean(e));
  }

  forkToNewSession(workspaceRoot: string, fromNodeId?: string): SessionStore {
    const targetLeaf = fromNodeId ?? this.leafId;
    const ancestorPath = this.getAncestors(targetLeaf);
    const newId = generateId("sess");
    const dir = getSessionsDir(workspaceRoot);
    ensureDir(dir);
    const newPath = join(dir, `${newId}.jsonl`);
    const lines = ancestorPath.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(newPath, lines, "utf8");
    return new SessionStore(workspaceRoot, newId);
  }

  getAncestors(nodeId: string | null = this.leafId): SessionEntry[] {
    const chain: SessionEntry[] = [];
    let cursor = nodeId;
    const guard = new Set<string>();
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor);
      const entry = this.entries.get(cursor);
      if (!entry) break;
      chain.push(entry);
      cursor = entry.parentId;
    }
    return chain.reverse();
  }

  static listSessions(workspaceRoot: string): SessionSummary[] {
    const dir = getSessionsDir(workspaceRoot);
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    const summaries: SessionSummary[] = [];

    for (const file of files) {
      const full = join(dir, file);
      const sessionId = file.replace(/\.jsonl$/, "");
      let updatedAt = 0;
      let updatedSize = 0;
      try {
        const st = statSync(full);
        updatedAt = st.mtimeMs;
        updatedSize = st.size;
      } catch {
        continue;
      }
      const { head, entryCount } = readSessionHead(full, updatedSize);
      let preview = "(empty session)";
      for (const line of head.split(/\r?\n/)) {
        if (!line) continue;
        try {
          const entry = JSON.parse(line) as SessionEntry<{ content?: string }>;
          if (entry.type === "user_message" && entry.payload?.content) {
            preview = entry.payload.content.replace(/\s+/g, " ").slice(0, 72);
            break;
          }
        } catch {
          continue;
        }
      }
      summaries.push({ sessionId, filePath: full, updatedAt, entryCount, preview });
    }

    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  static pruneOlderThan(workspaceRoot: string, days: number, keepNewest = 10): string[] {
    if (days <= 0) return [];
    const cutoff = Date.now() - days * 86_400_000;
    const all = SessionStore.listSessions(workspaceRoot);
    const stale = all
      .slice(keepNewest)
      .filter((s) => s.updatedAt < cutoff)
      .map((s) => s.sessionId);
    const deleted = SessionStore.deleteSessions(workspaceRoot, stale).deleted;

    const logsRoot = getSubagentLogsDir();
    if (existsSync(logsRoot)) {
      const activeIds = new Set(all.map((s) => s.sessionId).filter((id) => !deleted.includes(id)));
      for (const entry of readdirSync(logsRoot)) {
        if (activeIds.has(entry)) continue;
        const full = join(logsRoot, entry);
        try {
          if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
        } catch {
          continue;
        }
      }
    }
    return deleted;
  }

  static deleteSessions(
    workspaceRoot: string,
    sessionIds: string[]
  ): { deleted: string[]; failed: string[] } {
    const dir = getSessionsDir(workspaceRoot);
    const deleted: string[] = [];
    const failed: string[] = [];

    for (const id of sessionIds) {
      const filePath = join(dir, `${id}.jsonl`);
      try {
        if (existsSync(filePath)) {
          unlinkSync(filePath);
        }
        const ckptDir = getCheckpointsDir(id);
        if (existsSync(ckptDir)) {
          rmSync(ckptDir, { recursive: true, force: true });
        }
        const logsDir = getSubagentLogsDir(id);
        if (existsSync(logsDir)) {
          rmSync(logsDir, { recursive: true, force: true });
        }
        deleted.push(id);
      } catch {
        failed.push(id);
      }
    }
    return { deleted, failed };
  }
}
