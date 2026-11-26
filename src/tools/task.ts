import type { ToolDefinition } from "./types.ts";

export const taskTool: ToolDefinition = {
  name: "task",
  description:
    "Delegate a self-contained sub-task to a fresh agent with its own context window and system prompt. subagent_type: 'explore' (read-only research, default), 'general' (can edit and run commands), or a custom profile from .forge/agents. The subagent cannot see this conversation, so the prompt must contain everything it needs. Only its final report returns. Several task calls in one response run in parallel.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      description: { type: "string", description: "Short (3-6 word) label for the task" },
      prompt: { type: "string", description: "Complete, self-contained instructions for the subagent" },
      subagent_type: { type: "string", description: "Agent profile name (default: explore)" },
    },
    required: ["description", "prompt"],
  },
  async execute(args, ctx) {
    if (!ctx.spawnSubAgent) {
      return { ok: false, output: "Error: subagents are unavailable here (maximum nesting depth reached)." };
    }
    const description = String(args.description ?? "").trim();
    const prompt = String(args.prompt ?? "").trim();
    if (!description || !prompt) {
      return { ok: false, output: "Error: description and prompt are required." };
    }
    const subagentType = typeof args.subagent_type === "string" && args.subagent_type ? args.subagent_type : "explore";

    const res = await ctx.spawnSubAgent({ description, prompt, subagentType });
    const footer = `\n\n[subagent ${subagentType}: ${res.steps} steps, ${res.totalTokens} tokens${res.aborted ? ", aborted" : ""}]`;
    if (!res.ok) {
      return { ok: false, output: `Subagent failed: ${res.error ?? "unknown error"}${footer}` };
    }
    return { ok: true, output: (res.finalText.trim() || "(subagent returned no text)") + footer };
  },
};
