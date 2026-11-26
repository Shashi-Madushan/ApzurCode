import type { ToolSchema } from "../providers/types.ts";
import { bashTool } from "./bash.ts";
import { editFileTool } from "./edit-file.ts";
import { globTool } from "./glob.ts";
import { grepTool } from "./grep.ts";
import { memoryWriteTool } from "./memory-write.ts";
import type { PermissionEngine } from "./permissions.ts";
import { readFileTool } from "./read-file.ts";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./types.ts";
import { writeFileTool } from "./write-file.ts";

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
    ]) {
      this.register(tool);
    }
  }

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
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

    const summary =
      name === "bash"
        ? `bash(${String(parsedArgs.command ?? "").slice(0, 80)})`
        : `${name}(${String(parsedArgs.path ?? parsedArgs.pattern ?? parsedArgs.section ?? "")})`;

    const ruleKey =
      name === "bash"
        ? `bash(${String(parsedArgs.command ?? "").trim()})`
        : `${name}(${String(parsedArgs.path ?? "*")})`;

    const perm = await permissions.check(
      { toolName: name, mutating: tool.mutating, summary, ruleKey },
      name === "bash" ? String(parsedArgs.command ?? "") : undefined
    );

    if (!perm.allowed) {
      return { ok: false, output: perm.reason ?? `Permission denied for ${summary}.` };
    }

    try {
      return await tool.execute(parsedArgs, ctx);
    } catch (err) {
      return { ok: false, output: `Tool "${name}" threw an error: ${(err as Error).message}` };
    }
  }
}
