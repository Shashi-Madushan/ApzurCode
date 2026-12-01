import { flat } from "../session/threads.ts";
import { changedFiles, findThread, firstRequest, lastAnswer, latestSummary, openTodos, searchThreads, threadStatus, type Thread } from "../session/threads.ts";
import type { ToolDefinition } from "./types.ts";

const MAX_HITS = 8;
const REQUEST_CHARS = 500;
const ANSWER_CHARS = 1500;
const SUMMARY_CHARS = 2000;
const FILES_SHOWN = 20;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function digest(t: Thread, root: string): string {
  let out = `Thread "${flat(t.title, 100)}" (${t.id})\nUpdated ${day(t.updatedAt)}, ${threadStatus(t)}\n`;
  const first = firstRequest(t);
  if (first) out += `\nFirst request:\n${flat(first, REQUEST_CHARS)}\n`;
  const answer = lastAnswer(t);
  if (answer) out += `\nLast answer:\n${flat(answer, ANSWER_CHARS)}\n`;
  const files = changedFiles(t, root);
  if (files.length > 0) out += `\nFiles changed: ${files.slice(0, FILES_SHOWN).join(", ")}${files.length > FILES_SHOWN ? ` +${files.length - FILES_SHOWN}` : ""}\n`;
  const todos = openTodos(t).map((d) => `- ${flat(d.content, 160)}`);
  if (todos.length > 0) out += `\nOpen todos:\n${todos.join("\n")}\n`;
  const summary = latestSummary(t);
  if (summary) out += `\nLatest compaction summary:\n${flat(summary, SUMMARY_CHARS)}\n`;
  return out;
}

export const recallTool: ToolDefinition = {
  name: "recall",
  description:
    "Look up earlier threads (sessions) of this project, read-only. Pass query to search them by text (up to 8 hits, newest first, the current thread excluded), or thread_id to read one thread's digest: first request, last answer, files changed, open todos and compaction summary. Use it before redoing work that may already have been done.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Text to search for in past threads of this project" },
      thread_id: { type: "string", description: "A thread id from a search or the project state, or its short tag" },
    },
  },
  async execute(args, ctx) {
    const text = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
    const id = text("thread_id");
    if (id) {
      const found = findThread(ctx.workspaceRoot, id);
      if (!found) return { ok: false, output: `Error: no single thread of this project has the id "${id}"; search with a query to find it.` };
      return { ok: true, output: digest(found, ctx.workspaceRoot) };
    }
    const query = text("query");
    if (!query) return { ok: false, output: "Error: give a query to search past threads, or a thread_id to read one." };
    const hits = searchThreads(ctx.workspaceRoot, query, ctx.sessionId, MAX_HITS);
    if (hits.length === 0) return { ok: true, output: `No past thread in this project mentions "${query}".` };
    let out = `${hits.length} past thread(s) match "${query}", newest first. Read one with thread_id.\n`;
    hits.forEach((hit, i) => {
      out += `\n${i + 1}. ${hit.threadId}  "${flat(hit.title, 80)}"  ${day(hit.updatedAt)}\n`;
      if (hit.snippet) out += `   ${hit.snippet}\n`;
    });
    return { ok: true, output: out };
  },
};
