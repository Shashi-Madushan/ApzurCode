import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ToolDefinition } from "./types.ts";

export const writeFileTool: ToolDefinition = {
  name: "write_file",
  description:
    "Create a new file or completely overwrite an existing file. Automatically creates parent directories and snapshots existing content for /rewind.",
  mutating: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute or workspace-relative file path" },
      content: { type: "string", description: "Full file content to write" },
    },
    required: ["path", "content"],
  },
  async execute(args, ctx) {
    const rawPath = String(args.path ?? "");
    const content = typeof args.content === "string" ? args.content : undefined;
    if (!rawPath || content === undefined) {
      return { ok: false, output: "Error: path and content are required." };
    }

    const fullPath = isAbsolute(rawPath) ? rawPath : resolve(ctx.cwd, rawPath);
    const existed = existsSync(fullPath);

    ctx.checkpoints.snapshotFile(ctx.sessionNodeId, fullPath);
    mkdirSync(dirname(fullPath), { recursive: true });

    const tmpPath = `${fullPath}.forge-tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, fullPath);

    const lineCount = content.split(/\r?\n/).length;
    return {
      ok: true,
      output: `${existed ? "Overwrote" : "Created"} ${fullPath} (${lineCount} lines, ${Buffer.byteLength(content, "utf8")} bytes).`,
      modifiedFile: fullPath,
    };
  },
};
