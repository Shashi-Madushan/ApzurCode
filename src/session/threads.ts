/**
 * Read-only view of this project's past sessions ("threads"): what they were about, which files
 * they changed, their open todos and how they ended. Used by the project state block, the
 * progress log and the `recall` tool.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { getSessionsDir } from "../config/paths.ts";
import type { SessionEntry } from "../core/types.ts";

export interface ThreadTodo {
  content: string;
  status: string;
}

export interface Thread {
  id: string;
  title: string;
  updatedAt: number;
  entries: SessionEntry[];
}

const ENV_TAG = /^<env [^>]*\/>\n?/;
const FILE_TOOLS = new Set(["write_file", "edit_file", "multi_edit"]);
/** Newest session files read when scanning a project's threads. */
const SCAN_FILES = 300;

/** `text` on one line, cut to `max` characters with an ellipsis. */
export function flat(text: string, max: number): string {
  const one = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = Array.from(one);
  return chars.length <= max ? one : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

/** The short tag of a session id, such as `abcd1234` (the random part, so ids made in the same minute differ). */
export function threadTag(id: string): string {
  return (id.split("_").pop() ?? id).slice(0, 8);
}

function userText(entry: SessionEntry): string | null {
  if (entry.type !== "user_message") return null;
  const content = (entry.payload as { content?: unknown })?.content;
  return typeof content === "string" ? content.replace(ENV_TAG, "") : null;
}

const isSynthetic = (text: string) => /^\[(verify|User Steering|stop hook|System)/.test(text);

function titleFrom(text: string): string {
  const line = text.split("\n").find((l) => l.trim())?.trim() ?? "New thread";
  const chars = Array.from(line);
  return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : line;
}

function parseEntries(raw: string): SessionEntry[] {
  const out: SessionEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as SessionEntry;
      if (e && typeof e.id === "string") out.push(e);
    } catch {
      // a half-written last line is ignored
    }
  }
  return out;
}

export function threadOf(id: string, updatedAt: number, entries: SessionEntry[]): Thread {
  const first = entries.map(userText).find((t) => t !== null && !isSynthetic(t));
  return { id, title: first ? titleFrom(first) : "New thread", updatedAt, entries };
}

function sessionFiles(root: string): Array<{ id: string; path: string; mtime: number }> {
  const dir = getSessionsDir(root);
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const files: Array<{ id: string; path: string; mtime: number }> = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      files.push({ id: name.replace(/\.jsonl$/, ""), path, mtime: statSync(path).mtimeMs });
    } catch {
      continue;
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}

function loadFile(f: { id: string; path: string; mtime: number }): Thread | null {
  try {
    const entries = parseEntries(readFileSync(f.path, "utf8"));
    return entries.some((e) => userText(e) !== null) ? threadOf(f.id, f.mtime, entries) : null;
  } catch {
    return null;
  }
}

/** The project's newest threads that have a user message, newest first. `exclude` is left out. */
export function recentThreads(root: string, limit: number, exclude?: string): Thread[] {
  const out: Thread[] = [];
  for (const f of sessionFiles(root)) {
    if (f.id === exclude) continue;
    const t = loadFile(f);
    if (t) out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

/** One thread by its full id, or by a unique prefix or short tag. */
export function findThread(root: string, id: string): Thread | null {
  const files = sessionFiles(root).slice(0, SCAN_FILES);
  const exact = files.find((f) => f.id === id);
  if (exact) return loadFile(exact);
  const matches = files.filter((f) => f.id.startsWith(id) || threadTag(f.id) === id);
  return matches.length === 1 ? loadFile(matches[0]!) : null;
}

export function firstRequest(t: Thread): string | null {
  return t.entries.map(userText).find((x): x is string => x !== null && !isSynthetic(x)) ?? null;
}

export function lastAnswer(t: Thread): string | null {
  for (let i = t.entries.length - 1; i >= 0; i--) {
    const e = t.entries[i]!;
    const content = e.type === "assistant_message" ? (e.payload as { content?: string }).content : undefined;
    if (content && content.trim()) return content;
  }
  return null;
}

export function latestSummary(t: Thread): string | null {
  for (let i = t.entries.length - 1; i >= 0; i--) {
    const e = t.entries[i]!;
    if (e.type === "compaction") {
      const summary = (e.payload as { summary?: string }).summary;
      if (summary) return summary;
    }
  }
  return null;
}

/** Files the thread wrote or edited successfully, relative to `root`, in order of first change. */
export function changedFiles(t: Thread, root: string): string[] {
  const out: string[] = [];
  for (const e of t.entries) {
    if (e.type !== "tool_result") continue;
    const p = e.payload as { toolName?: string; isError?: boolean; args?: { path?: unknown } };
    if (p.isError || !p.toolName || !FILE_TOOLS.has(p.toolName) || typeof p.args?.path !== "string") continue;
    const rel = isAbsolute(p.args.path) ? relative(root, p.args.path) : p.args.path;
    const shown = rel.startsWith("..") ? p.args.path : rel;
    if (!out.includes(shown)) out.push(shown);
  }
  return out;
}

/** The thread's todos as of its last todo_write. */
export function todosOf(t: Thread): ThreadTodo[] {
  for (let i = t.entries.length - 1; i >= 0; i--) {
    const e = t.entries[i]!;
    if (e.type !== "tool_result") continue;
    const p = e.payload as { toolName?: string; isError?: boolean; args?: { todos?: unknown } };
    if (p.toolName !== "todo_write" || p.isError || !Array.isArray(p.args?.todos)) continue;
    return (p.args!.todos as Array<{ content?: unknown; status?: unknown }>).map((d) => ({ content: String(d.content ?? ""), status: String(d.status ?? "pending") }));
  }
  return [];
}

export const openTodos = (t: Thread): ThreadTodo[] => todosOf(t).filter((d) => d.status !== "completed");

/** `finished`, `stopped` or `waiting on user` (a failed turn leaves no mark in the session file, so it reads as stopped). */
export function threadStatus(t: Thread): string {
  const last = [...t.entries].reverse().find((e) => e.type === "assistant_message" || e.type === "tool_result" || e.type === "user_message");
  if (last?.type === "assistant_message") {
    const calls = (last.payload as { toolCalls?: Array<{ name: string }> }).toolCalls ?? [];
    if (calls.some((c) => c.name === "ask_user" || c.name === "exit_plan_mode")) return "waiting on user";
    return calls.length === 0 ? "finished" : "stopped";
  }
  return "stopped";
}

const SNIPPET_CHARS = 120;

function snippetAround(text: string, needle: string): string | null {
  const flatText = text.replace(/\s/g, " ");
  const at = flatText.toLowerCase().indexOf(needle);
  if (at < 0) return null;
  const start = Math.max(0, at - 40);
  const chars = Array.from(flatText.slice(start));
  const body = chars.slice(0, SNIPPET_CHARS).join("");
  return `${start > 0 ? "…" : ""}${body}${chars.length > SNIPPET_CHARS ? "…" : ""}`;
}

export interface ThreadHit {
  threadId: string;
  title: string;
  snippet: string;
  updatedAt: number;
}

/** Threads whose title or messages contain `query` (case-insensitive), newest first. */
export function searchThreads(root: string, query: string, exclude: string | undefined, limit: number): ThreadHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: ThreadHit[] = [];
  for (const f of sessionFiles(root).slice(0, SCAN_FILES)) {
    if (f.id === exclude) continue;
    const t = loadFile(f);
    if (!t) continue;
    let snippet: string | null = null;
    for (const e of t.entries) {
      const text = e.type === "user_message" ? userText(e) : e.type === "assistant_message" ? (e.payload as { content?: string }).content : e.type === "compaction" ? (e.payload as { summary?: string }).summary : null;
      if (text && (snippet = snippetAround(text, needle))) break;
    }
    if (snippet === null && t.title.toLowerCase().includes(needle)) snippet = "";
    if (snippet === null) continue;
    hits.push({ threadId: t.id, title: t.title, snippet, updatedAt: t.updatedAt });
    if (hits.length >= limit) break;
  }
  return hits;
}
