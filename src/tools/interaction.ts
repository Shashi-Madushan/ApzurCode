import type { ToolDefinition } from "./types.ts";

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export const askUserTool: ToolDefinition = {
  name: "ask_user",
  description:
    "Ask the user a clarifying question and wait for the answer. Use only when a wrong assumption would be costly.",
  mutating: false,
  parameters: {
    type: "object",
    properties: { question: { type: "string", description: "A single, specific question" } },
    required: ["question"],
  },
  async execute(args, ctx) {
    const question = String(args.question ?? "").trim();
    if (!question) return { ok: false, output: "Error: question is required." };
    if (!ctx.askUser) {
      return { ok: false, output: "No interactive user is available. Make a reasonable assumption and state it." };
    }
    try {
      const answer = await abortable(ctx.askUser(question), ctx.signal);
      return { ok: true, output: `User answered: ${answer}` };
    } catch {
      return { ok: false, output: "[Cancelled before the user answered]" };
    }
  },
};

export const exitPlanModeTool: ToolDefinition = {
  name: "exit_plan_mode",
  description:
    "In plan mode, present your finished implementation plan for approval. If approved, editing is enabled.",
  mutating: false,
  parameters: {
    type: "object",
    properties: { plan: { type: "string", description: "The plan in markdown" } },
    required: ["plan"],
  },
  async execute(args, ctx) {
    if (ctx.getPermissionMode?.() !== "plan") {
      return { ok: false, output: "Not in plan mode; nothing to exit." };
    }
    const plan = String(args.plan ?? "").trim();
    if (!plan) return { ok: false, output: "Error: plan is required." };
    if (!ctx.askUser) return { ok: false, output: "No interactive user available to approve the plan." };

    try {
      const answer = await abortable(ctx.askUser(`${plan}\n\nApprove this plan? (yes / or type feedback)`), ctx.signal);
      if (/^\s*(y|yes|ok|approve|approved|go)\b/i.test(answer)) {
        ctx.setPermissionMode?.("accept-edits");
        return { ok: true, output: "Plan approved. Edit mode enabled; proceed with the implementation." };
      }
      return { ok: true, output: `Plan not approved. User feedback: ${answer}` };
    } catch {
      return { ok: false, output: "[Cancelled before the plan was approved]" };
    }
  },
};

export const todoWriteTool: ToolDefinition = {
  name: "todo_write",
  description:
    "Create or update your task checklist for multi-step work. Send the full list each time; keep one item in_progress.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          properties: {
            content: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
          required: ["content", "status"],
        },
      },
    },
    required: ["todos"],
  },
  async execute(args, ctx) {
    const todos = Array.isArray(args.todos) ? (args.todos as Array<{ content?: string; status?: string }>) : [];
    if (todos.length === 0) return { ok: false, output: "Error: todos must be a non-empty array." };
    const mark: Record<string, string> = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };
    const lines = todos.map((t) => `${mark[t.status ?? "pending"] ?? "[ ]"} ${String(t.content ?? "").trim()}`);
    const done = todos.filter((t) => t.status === "completed").length;
    const rendered = `Todos (${done}/${todos.length} done)\n${lines.join("\n")}`;
    // Kept on the agent so the list survives context compaction.
    if (ctx.todos) ctx.todos.current = rendered;
    return { ok: true, output: rendered };
  },
};
