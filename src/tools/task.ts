import type { SubAgentOutcome, ToolDefinition } from "./types.ts";

interface BackgroundTask {
  description: string;
  subagentType: string;
  controller: AbortController;
  promise: Promise<SubAgentOutcome>;
  outcome?: SubAgentOutcome;
}

const tasks = new Map<string, BackgroundTask>();
let counter = 0;

function format(subagentType: string, res: SubAgentOutcome): { ok: boolean; output: string } {
  const footer = `\n\n[subagent ${subagentType}: ${res.steps} steps, ${res.totalTokens} tokens${res.aborted ? ", aborted" : ""}]`;
  const wt = res.worktree ? `\n\n[isolated worktree] ${res.worktree}` : "";
  if (!res.ok) return { ok: false, output: `Subagent failed: ${res.error ?? "unknown error"}${wt}${footer}` };
  return { ok: true, output: (res.finalText.trim() || "(subagent returned no text)") + wt + footer };
}

export function abortAllBackgroundTasks(): void {
  for (const t of tasks.values()) if (!t.outcome) t.controller.abort();
}

export const taskTool: ToolDefinition = {
  name: "task",
  description:
    "Delegate a self-contained sub-task to a fresh agent with its own context window and system prompt. subagent_type: 'explore' (read-only research, default), 'general' (can edit and run commands), or a custom profile from .apzur/agents. The subagent cannot see this conversation, so the prompt must contain everything it needs. Several task calls in one response run in parallel. Set isolation='worktree' so an editing agent works in its own git worktree and cannot clash with other agents; its changes stay on a branch for you to review. Set background=true to get a task id immediately and collect the report later with task_output.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      description: { type: "string", description: "Short (3-6 word) label for the task" },
      prompt: { type: "string", description: "Complete, self-contained instructions for the subagent" },
      subagent_type: { type: "string", description: "Agent profile name (default: explore)" },
      isolation: { type: "string", enum: ["worktree"], description: "Run the agent in a separate git worktree" },
      background: { type: "boolean", description: "Return a task id now; read the report with task_output" },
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
    const isolation = args.isolation === "worktree" ? ("worktree" as const) : undefined;

    if (args.background === true) {
      const id = `task_${++counter}`;
      const controller = new AbortController();
      const entry: BackgroundTask = {
        description,
        subagentType,
        controller,
        promise: ctx.spawnSubAgent({ description, prompt, subagentType, isolation, signal: controller.signal }),
      };
      entry.promise = entry.promise.then((res) => (entry.outcome = res));
      tasks.set(id, entry);
      return { ok: true, output: `Started ${subagentType} agent "${description}" in the background as ${id}. Call task_output with this id to read its report.` };
    }

    return format(subagentType, await ctx.spawnSubAgent({ description, prompt, subagentType, isolation }));
  },
};

export const taskOutputTool: ToolDefinition = {
  name: "task_output",
  description:
    "Read the result of a background subagent started with task(background=true). By default returns its status immediately; set wait=true to block until it finishes, or stop=true to cancel it.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      task_id: { type: "string", description: "Id returned by task, e.g. task_1" },
      wait: { type: "boolean", description: "Block until the agent finishes" },
      stop: { type: "boolean", description: "Cancel the agent" },
    },
    required: ["task_id"],
  },
  async execute(args, ctx) {
    const id = String(args.task_id ?? "");
    const entry = tasks.get(id);
    if (!entry) return { ok: false, output: `Error: unknown task id "${id}".` };
    if (args.stop === true && !entry.outcome) entry.controller.abort();
    if ((args.wait === true || args.stop === true) && !entry.outcome) {
      await Promise.race([
        entry.promise,
        new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    }
    if (!entry.outcome) return { ok: true, output: `${id} ("${entry.description}") is still running.` };
    tasks.delete(id);
    return format(entry.subagentType, entry.outcome);
  },
};
