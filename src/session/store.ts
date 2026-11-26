import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, getCheckpointsDir, getSessionsDir } from "../config/paths.ts";
import type { SessionEntry, SessionEntryType, TokenUsage } from "../core/types.ts";

export interface SessionSummary {
  sessionId: string;
  filePath: string;
  updatedAt: number;
  entryCount: number;
  preview: string;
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
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as SessionEntry;
        if (entry && typeof entry.id === "string") {
          this.entries.set(entry.id, entry);
          this.orderedIds.push(entry.id);
          this.leafId = entry.id;
        }
      } catch {
        // Crash-safe: ignore a truncated trailing JSONL line
      }
    }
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
    if (this.persist) appendFileSync(this.filePath, JSON.stringify(entry) + "\n", "utf8");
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
      try {
        updatedAt = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      const lines = readFileSync(full, "utf8").split(/\r?\n/).filter(Boolean);
      let preview = "(empty session)";
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as SessionEntry<{ content?: string }>;
          if (entry.type === "user_message" && entry.payload?.content) {
            preview = entry.payload.content.replace(/\s+/g, " ").slice(0, 72);
            break;
          }
        } catch {
          // ignore
        }
      }
      summaries.push({ sessionId, filePath: full, updatedAt, entryCount: lines.length, preview });
    }

    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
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
        deleted.push(id);
      } catch {
        failed.push(id);
      }
    }
    return { deleted, failed };
  }
}
