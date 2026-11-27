import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadTextFile, readFirstError, writeFileAtomic } from "./file-io.ts";
import { resolveWorkspacePath, recordFileState, staleFileError } from "./path-guard.ts";
import type { ToolDefinition } from "./types.ts";

export const writeFileTool: ToolDefinition = {
  name: "write_file",
  description:
    "Create a new file or completely overwrite an existing file (read it with read_file first). Prefer edit_file for changes to existing files. Automatically creates parent directories and snapshots existing content for /rewind.",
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

    const guarded = resolveWorkspacePath(ctx, rawPath);
    if (!guarded.ok) return { ok: false, output: guarded.error };
    const fullPath = guarded.path;
    const existed = existsSync(fullPath);
    if (existed) {
      const unread = readFirstError(ctx, fullPath);
      if (unread) return { ok: false, output: unread.replace("change", "overwrite") };
      const stale = staleFileError(ctx, fullPath);
      if (stale) return { ok: false, output: stale };
      const current = loadTextFile(fullPath);
      if (!current.ok) return { ok: false, output: current.error };
    }

    ctx.checkpoints.snapshotFile(ctx.sessionNodeId, fullPath);
    mkdirSync(dirname(fullPath), { recursive: true });

    writeFileAtomic(fullPath, content);
    recordFileState(ctx, fullPath);

    const lineCount = content.split(/\r?\n/).length;
    return {
      ok: true,
      output: `${existed ? "Overwrote" : "Created"} ${fullPath} (${lineCount} lines, ${Buffer.byteLength(content, "utf8")} bytes).`,
      modifiedFile: fullPath,
    };
  },
};
