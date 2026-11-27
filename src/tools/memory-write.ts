import { updateMemory, type MemoryScope } from "../memory/memory-store.ts";
import { sanitizeNotes } from "../memory/memory-doc.ts";
import type { ToolDefinition } from "./types.ts";

const SCOPES: MemoryScope[] = ["project", "user"];

export const memoryWriteTool: ToolDefinition = {
  name: "memory_write",
  description:
    "Save a fact that must outlive this conversation. scope 'project' (default) writes MEMORY.md, shared by every session, worktree and clone of this repository. scope 'user' writes USER.md, which applies in every project: use it only for preferences the user stated. The memory file is in your context, so check it first, and correct an outdated note (action replace or delete) instead of adding a contradictory one.",
  mutating: true,
  parameters: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["project", "user"], description: "project (default) or user" },
      action: {
        type: "string",
        enum: ["append", "replace", "delete"],
        description: "append (default) adds notes, replace rewrites one existing note, delete removes it",
      },
      section: { type: "string", description: "Heading to file the note under (e.g. 'Architecture', 'Conventions', 'Pitfalls')" },
      content: { type: "string", description: "Concise markdown bullet(s): the note(s) to add, or the replacement text" },
      old_content: { type: "string", description: "For replace or delete: the existing note to change, or a fragment that identifies it uniquely" },
    },
    required: ["section"],
  },
  async execute(args, ctx) {
    const scope = SCOPES.includes(args.scope as MemoryScope) ? (args.scope as MemoryScope) : "project";
    const action = args.action === "replace" || args.action === "delete" ? args.action : "append";
    const section = String(args.section ?? "");
    const content = String(args.content ?? "");
    const find = String(args.old_content ?? "").trim();
    const notes = sanitizeNotes(content);

    if (action !== "delete" && notes.length === 0) {
      return { ok: false, output: "Error: a section and non-empty content are required." };
    }
    if (action === "delete" && !find) {
      return { ok: false, output: "Error: old_content is required to delete a note." };
    }
    if (!section.replace(/[\r\n#]+/g, " ").trim()) {
      return { ok: false, output: "Error: a section name is required." };
    }

    let res;
    try {
      res = await updateMemory(scope, ctx.workspaceRoot, ctx.config.limits.memory, {
        kind: action,
        section,
        find,
        notes,
      } as Parameters<typeof updateMemory>[3]);
    } catch (err) {
      return { ok: false, output: `Error: could not update ${scope} memory (${(err as Error).message}).` };
    }

    const file = res.path.split("/").pop();
    const evicted = res.evicted ? ` (${res.evicted} oldest note(s) evicted to stay within the memory cap)` : "";
    if (action === "append") {
      if (res.added.length === 0) return { ok: true, output: "Already recorded; nothing new to save." };
      return { ok: true, output: `Saved ${res.added.length} note(s) under "${res.section}" in ${file}${evicted}.` };
    }
    if (res.match === "not_found") {
      return { ok: false, output: `Error: no note under "${res.section}" matches old_content. Use the full text of the note.` };
    }
    if (res.match === "ambiguous") {
      return { ok: false, output: `Error: old_content matches more than one note under "${res.section}". Use the full text of the note.` };
    }
    return {
      ok: true,
      output: `${action === "replace" ? "Replaced a note" : "Deleted a note"} under "${res.section}" in ${file}${evicted}.`,
    };
  },
};
