import { resolve, sep } from "node:path";
import type { ToolSchema } from "../providers/types.ts";
import { bashTool } from "./bash.ts";
import { isSafeReadOnlyBash } from "./bash-policy.ts";
import { runHookEvent, runHooks } from "./hooks.ts";
import { bashKillTool, bashOutputTool } from "./background.ts";
import { editFileTool } from "./edit-file.ts";
import { globTool } from "./glob.ts";
import { askUserTool, exitPlanModeTool, todoWriteTool } from "./interaction.ts";
import { listDirTool } from "./list-dir.ts";
import { multiEditTool } from "./multi-edit.ts";
import { grepTool } from "./grep.ts";
import { memoryWriteTool } from "./memory-write.ts";
import type { PermissionEngine } from "./permissions.ts";
import { readFileTool } from "./read-file.ts";
import { recallTool } from "./recall.ts";
import { createSecretRedactionHook, isSensitiveTarget, type ToolHook, type ToolHookCall } from "./security.ts";
import { sharedMemoryTool } from "./shared-memory.ts";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./types.ts";
import { taskOutputTool, taskTool } from "./task.ts";
import { normalizeToolArgs, validateToolArgs } from "./validate.ts";
import { webFetchTool } from "./web-fetch.ts";
import { writeFileTool } from "./write-file.ts";

const FILE_WRITE_TOOLS = new Set(["write_file", "edit_file", "multi_edit"]);
const FILE_PATH_TOOLS = new Set(["read_file", "write_file", "edit_file", "multi_edit", "grep"]);
/** Tools that manage their own timeouts or wait on user/subagent completion. */
const SELF_MANAGED_TIMEOUT_TOOLS = new Set(["bash", "task", "task_output", "ask_user", "exit_plan_mode"]);

function outOfWriteScope(name: string, args: Record<string, unknown>, ctx: ToolExecutionContext): string | null {
  if (ctx.bashReadOnly && name === "bash" && !isSafeReadOnlyBash(String(args.command ?? ""), ctx.workspaceRoot, ctx.cwd)) {
    const dirs = ctx.writeScope?.join(", ") ?? "the allowed folder";
    return `Blocked: this stage may only run read-only shell commands (ls, cat, head, tail, wc, rg, find, git status/diff/log) with no pipes, redirects or writes. Use write_file to create files in ${dirs}.`;
  }
  if (!ctx.writeScope || !FILE_WRITE_TOOLS.has(name)) return null;
  const target = resolve(ctx.cwd, String(args.path ?? ""));
  const allowed = ctx.writeScope.map((dir) => resolve(ctx.workspaceRoot, dir));
  if (allowed.some((dir) => target === dir || target.startsWith(dir + sep))) return null;
  return `Blocked: this stage may only write inside ${ctx.writeScope.join(", ")}. ${target} is outside it. Do not work around this with bash.`;
}

function truncateToolOutput(output: string, maxChars: number): string {
  if (maxChars <= 0 || output.length <= maxChars) return output;
  const omitted = output.length - maxChars;
  return `${output.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

async function runWithTimeout<T>(fn: () => Promise<T>, timeoutMs: number): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (timeoutMs <= 0) {
    return { timedOut: false, value: await fn() };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn().then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type ToolGateResult =
  | { ok: true; tool: ToolDefinition; name: string; parsedArgs: Record<string, unknown>; hookCall: ToolHookCall }
  | { ok: false; name: string; parsedArgs: Record<string, unknown>; result: ToolResult };

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private inProcessHooks: ToolHook[] = [createSecretRedactionHook()];

  constructor() {
    for (const tool of [
      readFileTool,
      writeFileTool,
      editFileTool,
      globTool,
      grepTool,
      bashTool,
      memoryWriteTool,
      sharedMemoryTool,
      recallTool,
      multiEditTool,
      listDirTool,
      bashOutputTool,
      bashKillTool,
      todoWriteTool,
      askUserTool,
      exitPlanModeTool,
      webFetchTool,
      taskTool,
      taskOutputTool,
    ]) {
      this.register(tool);
    }
  }

  scoped(filter: (tool: ToolDefinition) => boolean): ToolRegistry {
    const child = new ToolRegistry();
    child.tools = new Map(Array.from(this.tools).filter(([, t]) => filter(t)));
    child.inProcessHooks = [...this.inProcessHooks];
    return child;
  }

  addHook(hook: ToolHook): void {
    this.inProcessHooks.push(hook);
  }

  removeHook(hook: ToolHook): void {
    const idx = this.inProcessHooks.indexOf(hook);
    if (idx !== -1) this.inProcessHooks.splice(idx, 1);
  }

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  listSchemas(): ToolSchema[] {
    return Array.from(this.tools.values()).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  private async applyAfterHooks(call: ToolHookCall, result: ToolResult): Promise<ToolResult> {
    let out = result.output;
    for (const hook of this.inProcessHooks) {
      if (!hook.afterTool) continue;
      const override = await hook.afterTool(call, { ...result, output: out });
      if (override !== null && override !== undefined) {
        out = override;
      }
    }
    return out === result.output ? result : { ...result, output: out };
  }

  /**
   * Phase 1 (Sequential Gate): lookup -> JSON parse -> JSON-Schema validation ->
   * write-scope check -> beforeTool/preToolUse hooks -> PermissionEngine approval.
   * Run sequentially across a tool-call batch so approval prompts never race.
   */
  async prepareAndGate(
    name: string,
    rawArgs: string,
    ctx: ToolExecutionContext,
    permissions: PermissionEngine
  ): Promise<ToolGateResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, name, parsedArgs: {}, result: { ok: false, output: `Error: Unknown tool "${name}".` } };
    }

    let rawParsed: unknown;
    try {
      rawParsed = normalizeToolArgs(tool.parameters, rawArgs.trim() ? JSON.parse(rawArgs) : {});
    } catch (err) {
      return {
        ok: false,
        name,
        parsedArgs: {},
        result: { ok: false, output: `Error: Invalid JSON arguments for tool "${name}": ${(err as Error).message}` },
      };
    }

    const validationError = validateToolArgs(tool.parameters, rawParsed);
    if (validationError) {
      const safeArgs = typeof rawParsed === "object" && rawParsed !== null && !Array.isArray(rawParsed)
        ? (rawParsed as Record<string, unknown>)
        : {};
      return {
        ok: false,
        name,
        parsedArgs: safeArgs,
        result: { ok: false, output: `Error: Invalid arguments for tool "${name}": ${validationError}` },
      };
    }

    const parsedArgs = rawParsed as Record<string, unknown>;
    const hookCall: ToolHookCall = { toolCallId: ctx.toolCallId, name, args: parsedArgs, ctx };

    const scopeError = outOfWriteScope(name, parsedArgs, ctx);
    if (scopeError) {
      return { ok: false, name, parsedArgs, result: { ok: false, output: scopeError } };
    }

    // Deterministic in-process beforeTool hooks run before prompting the human
    for (const hook of this.inProcessHooks) {
      if (!hook.beforeTool) continue;
      const blocked = await hook.beforeTool(hookCall);
      if (blocked) {
        return { ok: false, name, parsedArgs, result: { ok: false, output: `Blocked by hook: ${blocked}` } };
      }
    }

    // Deterministic shell preToolUse hooks run before prompting the human
    const hooks = ctx.config.hooks;
    if (hooks?.preToolUse.length) {
      const blocked = await runHooks(hooks.preToolUse, name, parsedArgs, ctx.cwd);
      if (blocked) {
        return { ok: false, name, parsedArgs, result: { ok: false, output: `Blocked by preToolUse hook: ${blocked}` } };
      }
    }

    const agentTag = ctx.agentName ? `[${ctx.agentName}] ` : "";
    const summary =
      agentTag +
      (name === "bash"
        ? `bash(${String(parsedArgs.command ?? "").slice(0, 240)})`
        : name === "memory_write"
          ? `memory_write(${String(parsedArgs.section ?? "")}: ${String(parsedArgs.content ?? "").slice(0, 200)})`
          : `${name}(${String(parsedArgs.path ?? parsedArgs.pattern ?? parsedArgs.section ?? parsedArgs.query ?? parsedArgs.thread_id ?? parsedArgs.url ?? "")})`);

    const ruleKey =
      name === "bash"
        ? `bash(${String(parsedArgs.command ?? "").trim()})`
        : `${name}(${String(parsedArgs.path ?? "*")})`;

    const sensitive = FILE_PATH_TOOLS.has(name) && isSensitiveTarget(ctx, String(parsedArgs.path ?? ""));
    const verifiedReadOnly = ctx.bashReadOnly === true && name === "bash";
    const perm: { allowed: boolean; reason?: string } = verifiedReadOnly
      ? { allowed: true }
      : await permissions.check(
          {
            toolName: name,
            mutating: tool.mutating,
            summary,
            ruleKey,
            agentName: ctx.agentName,
            toolCallId: ctx.toolCallId,
            sensitive,
          },
          name === "bash" ? String(parsedArgs.command ?? "") : undefined,
          ctx.signal,
          { events: ctx.events }
        );

    if (!perm.allowed) {
      return {
        ok: false,
        name,
        parsedArgs,
        result: { ok: false, output: perm.reason ?? `Permission denied for ${summary}.` },
      };
    }

    return { ok: true, tool, name, parsedArgs, hookCall };
  }

  /**
   * Phase 2 (Execution): execute approved tool with uniform timeout, never-throw error
   * wrapping, global output truncation, afterTool hooks (including secret redaction),
   * and shell postToolUse hooks.
   */
  async runApproved(
    gate: Extract<ToolGateResult, { ok: true }>,
    ctx: ToolExecutionContext
  ): Promise<ToolResult> {
    const { tool, name, parsedArgs, hookCall } = gate;
    const skipTimeout = tool.skipRegistryTimeout || SELF_MANAGED_TIMEOUT_TOOLS.has(name);
    const timeoutMs = skipTimeout ? 0 : (tool.timeoutMs ?? ctx.config.limits.tools.toolDefaultTimeoutMs);

    let result: ToolResult;
    try {
      const raced = await runWithTimeout(() => tool.execute(parsedArgs, ctx), timeoutMs);
      if (raced.timedOut) {
        const secs = Math.max(1, Math.round(timeoutMs / 1000));
        result = { ok: false, output: `Error: Tool "${name}" timed out after ${secs}s.` };
      } else {
        result = raced.value;
      }
    } catch (err) {
      result = { ok: false, output: `Tool "${name}" threw an error: ${(err as Error).message}` };
    }

    const maxChars = ctx.config.limits.tools.toolMaxOutputChars;
    result = { ...result, output: truncateToolOutput(result.output, maxChars) };

    // afterTool hooks (such as secret redaction) run on ALL results, including errors
    result = await this.applyAfterHooks(hookCall, result);

    const hooks = ctx.config.hooks;
    if (hooks?.postToolUse.length) {
      const post = await runHookEvent(
        hooks.postToolUse,
        name,
        { tool: name, args: parsedArgs, output: result.output, ok: result.ok },
        ctx.cwd
      );
      const feedback = post.blocked ? [post.blocked, ...post.notes] : post.notes;
      if (feedback.length) {
        result = { ...result, output: `${result.output}\n\n[postToolUse hook]\n${feedback.join("\n")}` };
      }
    }

    return result;
  }

  async execute(
    name: string,
    rawArgs: string,
    ctx: ToolExecutionContext,
    permissions: PermissionEngine
  ): Promise<ToolResult> {
    const gate = await this.prepareAndGate(name, rawArgs, ctx, permissions);
    if (!gate.ok) {
      return this.applyAfterHooks({ toolCallId: ctx.toolCallId, name, args: gate.parsedArgs, ctx }, gate.result);
    }
    return this.runApproved(gate, ctx);
  }
}
