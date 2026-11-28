import { existsSync, readFileSync, statSync } from "node:fs";
import { resolveWorkspacePath, recordFileState } from "./path-guard.ts";
import type { ToolDefinition } from "./types.ts";

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export const readFileTool: ToolDefinition = {
  name: "read_file",
  description:
    "Read a text file with 1-indexed line numbers. Use offset and limit for large files.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute or workspace-relative file path" },
      offset: { type: "integer", description: "1-indexed start line (default 1)" },
      limit: { type: "integer", description: "Maximum number of lines to read (default 250)" },
    },
    required: ["path"],
  },
  async execute(args, ctx) {
    const rawPath = String(args.path ?? "");
    if (!rawPath) return { ok: false, output: "Error: path is required." };

    const guarded = resolveWorkspacePath(ctx, rawPath);
    if (!guarded.ok) return { ok: false, output: guarded.error };
    const fullPath = guarded.path;
    if (!existsSync(fullPath)) {
      return { ok: false, output: `Error: File not found: ${fullPath}` };
    }

    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      return { ok: false, output: `Error: Path is a directory, not a file: ${fullPath}` };
    }

    const buf = readFileSync(fullPath);
    if (isLikelyBinary(buf)) {
      return { ok: false, output: `Error: Binary file detected (${stat.size} bytes): ${fullPath}` };
    }

    recordFileState(ctx, fullPath, buf);
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const { readFileDefaultLines, readFileMaxLines, readFileMaxLineChars } = ctx.config.limits.tools;
    const offset = Math.max(1, Number(args.offset ?? 1) || 1);
    const limit = Math.max(
      1,
      Math.min(readFileMaxLines, Number(args.limit ?? readFileDefaultLines) || readFileDefaultLines)
    );

    const startIdx = offset - 1;
    const slice = lines.slice(startIdx, startIdx + limit);
    const padWidth = String(startIdx + slice.length).length;

    const formatted = slice.map((line, i) => {
      const lineNo = String(startIdx + i + 1).padStart(padWidth, " ");
      const clipped =
        line.length > readFileMaxLineChars ? `${line.slice(0, readFileMaxLineChars)} ... [truncated]` : line;
      return `${lineNo} | ${clipped}`;
    });

    const footer =
      startIdx + slice.length < lines.length
        ? `\n... [Showing lines ${offset}-${startIdx + slice.length} of ${lines.length}. Pass offset=${startIdx + slice.length + 1} to read more.]`
        : `\n[End of file: ${lines.length} total lines]`;

    return {
      ok: true,
      output: formatted.join("\n") + footer,
      metadata: { path: fullPath, offset, limit, totalLines: lines.length },
    };
  },
};
