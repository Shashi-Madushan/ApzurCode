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
import { sharedMemoryTool } from "./shared-memory.ts";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./types.ts";
import { taskOutputTool, taskTool } from "./task.ts";
import { webFetchTool } from "./web-fetch.ts";
import { writeFileTool } from "./write-file.ts";

const FILE_WRITE_TOOLS = new Set(["write_file", "edit_file", "multi_edit"]);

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

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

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
    return child;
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

  async execute(
    name: string,
    rawArgs: string,
    ctx: ToolExecutionContext,
    permissions: PermissionEngine
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, output: `Error: Unknown tool "${name}".` };
    }

    let parsedArgs: Record<string, unknown>;
    try {
      parsedArgs = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    } catch (err) {
      return {
        ok: false,
        output: `Error: Invalid JSON arguments for tool "${name}": ${(err as Error).message}`,
      };
    }

    const scopeError = outOfWriteScope(name, parsedArgs, ctx);
    if (scopeError) return { ok: false, output: scopeError };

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

    const verifiedReadOnly = ctx.bashReadOnly === true && name === "bash";
    const perm: { allowed: boolean; reason?: string } = verifiedReadOnly
      ? { allowed: true }
      : await permissions.check(
          { toolName: name, mutating: tool.mutating, summary, ruleKey, agentName: ctx.agentName },
          name === "bash" ? String(parsedArgs.command ?? "") : undefined,
          ctx.signal
        );

    if (!perm.allowed) {
      return { ok: false, output: perm.reason ?? `Permission denied for ${summary}.` };
    }

    const hooks = ctx.config.hooks;
    if (hooks?.preToolUse.length) {
      const blocked = await runHooks(hooks.preToolUse, name, parsedArgs, ctx.cwd);
      if (blocked) return { ok: false, output: `Blocked by preToolUse hook: ${blocked}` };
    }

    try {
      const result = await tool.execute(parsedArgs, ctx);
      if (hooks?.postToolUse.length) {
        const post = await runHookEvent(hooks.postToolUse, name, { tool: name, args: parsedArgs, output: result.output }, ctx.cwd);
        const feedback = post.blocked ? [post.blocked, ...post.notes] : post.notes;
        if (feedback.length) result.output = `${result.output}\n\n[postToolUse hook]\n${feedback.join("\n")}`;
      }
      return result;
    } catch (err) {
      return { ok: false, output: `Tool "${name}" threw an error: ${(err as Error).message}` };
    }
  }
}
