import type { SharedMemory } from "../memory/shared-memory.ts";
import type { ToolDefinition } from "./types.ts";

export const sharedMemoryTool: ToolDefinition = {
  name: "shared_memory",
  description:
    "Post a finding to the shared task board for this session. Every other agent working on this task (the main agent, sibling subagents, subagents spawned later) receives new entries automatically at their next step, so post what others need instead of repeating work: files explored and what was learned, decisions taken, blockers hit. Keys are short labels; values are one self-contained note.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["set", "get", "delete", "list"], description: "Board operation (default set)" },
      key: { type: "string", description: "Short label for the note, e.g. 'auth-flow', 'blocker-tests'" },
      value: { type: "string", description: "The note itself (for set); self-contained and concise" },
    },
    required: [],
  },
  async execute(args, ctx) {
    const shared = ctx.sharedMemory;
    if (!shared) {
      return { ok: false, output: "Error: shared memory is unavailable in this context." };
    }
    const agent = ctx.agentName ?? "main";
    const action = typeof args.action === "string" ? args.action : "set";

    if (action === "set") {
      const key = String(args.key ?? "").trim();
      const value = String(args.value ?? "").trim();
      if (!key || !value) return { ok: false, output: "Error: key and value are required to set a note." };
      shared.set(key, value, agent);
      return { ok: true, output: `Posted "${key}" to the shared board; all agents will see it at their next step.` };
    }
    if (action === "get") {
      const entry = shared.get(String(args.key ?? ""));
      if (!entry) return { ok: false, output: `Error: no shared-memory note "${String(args.key ?? "")}".` };
      return { ok: true, output: `${entry.key} (by ${entry.agent}): ${entry.value}` };
    }
    if (action === "delete") {
      const removed = shared.delete(String(args.key ?? ""), agent);
      return removed
        ? { ok: true, output: `Deleted "${String(args.key ?? "")}" from the shared board.` }
        : { ok: false, output: `Error: no shared-memory note "${String(args.key ?? "")}".` };
    }
    const entries = shared.list();
    if (entries.length === 0) return { ok: true, output: "The shared board is empty." };
    return {
      ok: true,
      output: `Shared board (${entries.length} note(s)):\n${entries.map((e) => `- ${e.key} (by ${e.agent}): ${e.value}`).join("\n")}`,
    };
  },
};
