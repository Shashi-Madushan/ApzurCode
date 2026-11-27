import { DEFAULT_LIMITS } from "../config/limits.ts";
import type { SessionStore } from "../session/store.ts";

/**
 * Shared task memory ("blackboard"): a small key/value board that every agent in the
 * session tree reads and writes, so findings reach the parent, siblings and later
 * subagents without round-trips through reports. Owned by the root agent's
 * dependencies and handed down through Agent.spawn, so the whole tree shares one
 * instance. Every operation is journaled in the session JSONL, which makes the board
 * survive resume and fork, and rewinds with the conversation on /tree.
 */

export interface SharedMemoryEntry {
  key: string;
  value: string;
  /** Name of the agent that wrote the entry. */
  agent: string;
  version: number;
}

interface JournalPayload {
  op: "set" | "delete";
  key: string;
  value?: string;
  agent: string;
}

const KEY_MAX_CHARS = 80;
const TRUNCATION_MARKER = "…[truncated]";

export class SharedMemory {
  private entries = new Map<string, SharedMemoryEntry>();
  private version = 0;
  private store: SessionStore | undefined;
  private maxEntries: number;
  private maxValueChars: number;

  constructor(store?: SessionStore, memoryLimits = DEFAULT_LIMITS.memory) {
    this.store = store;
    this.maxEntries = memoryLimits.maxSharedEntries;
    this.maxValueChars = memoryLimits.maxSharedValueChars;
    this.reload();
  }

  /** Rebuilds the board from the session tree's active path (used on resume, fork and /tree). */
  reload(): void {
    this.entries.clear();
    this.version = 0;
    if (!this.store) return;
    for (const entry of this.store.getAncestors()) {
      if (entry.type !== "shared_memory") continue;
      const payload = entry.payload as JournalPayload;
      if (payload.op === "delete") this.entries.delete(payload.key);
      else this.record(payload.key, payload.value ?? "", payload.agent);
    }
  }

  currentVersion(): number {
    return this.version;
  }

  get(key: string): SharedMemoryEntry | undefined {
    return this.entries.get(key.trim().slice(0, KEY_MAX_CHARS));
  }

  list(): SharedMemoryEntry[] {
    return Array.from(this.entries.values()).sort((a, b) => a.version - b.version);
  }

  /** Records a note; returns the board version after the write. */
  set(rawKey: string, rawValue: string, agent: string): number {
    const key = rawKey.trim().slice(0, KEY_MAX_CHARS);
    let value = rawValue.trim();
    if (!key || !value) return this.version;
    if (value.length > this.maxValueChars) value = value.slice(0, this.maxValueChars) + TRUNCATION_MARKER;
    this.store?.append("shared_memory", { op: "set", key, value, agent });
    return this.record(key, value, agent);
  }

  /** Removes a note; returns false when the key did not exist (nothing is journaled then). */
  delete(rawKey: string, agent: string): boolean {
    const key = rawKey.trim().slice(0, KEY_MAX_CHARS);
    if (!key || !this.entries.has(key)) return false;
    this.store?.append("shared_memory", { op: "delete", key, agent });
    this.entries.delete(key);
    return true;
  }

  /**
   * The entries this agent has not seen yet: written by other agents after
   * sinceVersion, at most the latest version of each key.
   */
  changesSince(agentName: string, sinceVersion: number): SharedMemoryEntry[] {
    return this.list().filter((e) => e.version > sinceVersion && e.agent !== agentName);
  }

  private record(key: string, value: string, agent: string): number {
    this.version++;
    this.entries.set(key, { key, value, agent, version: this.version });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.list()[0];
      if (!oldest) break;
      this.entries.delete(oldest.key);
    }
    return this.version;
  }
}
