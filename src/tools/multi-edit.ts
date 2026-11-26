import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { buildSimpleDiff } from "./edit-file.ts";
import { recordFileState, resolveWorkspacePath, staleFileError } from "./path-guard.ts";
import type { ToolDefinition } from "./types.ts";

interface EditSpec {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export const multiEditTool: ToolDefinition = {
  name: "multi_edit",
  description:
    "Apply several exact-string edits to one file atomically, in order. If any edit fails, none are written.",
  mutating: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute or workspace-relative file path" },
      edits: {
        type: "array",
        description: "Edits applied sequentially; each sees the result of the previous one",
        items: {
          type: "object",
          properties: {
            old_string: { type: "string" },
            new_string: { type: "string" },
            replace_all: { type: "boolean" },
          },
          required: ["old_string", "new_string"],
        },
      },
    },
    required: ["path", "edits"],
  },
  async execute(args, ctx) {
    const rawPath = String(args.path ?? "");
    const edits = Array.isArray(args.edits) ? (args.edits as EditSpec[]) : [];
    if (!rawPath || edits.length === 0) return { ok: false, output: "Error: path and a non-empty edits array are required." };

    const guarded = resolveWorkspacePath(ctx, rawPath);
    if (!guarded.ok) return { ok: false, output: guarded.error };
    const fullPath = guarded.path;
    if (!existsSync(fullPath)) return { ok: false, output: `Error: File not found: ${fullPath}` };
    const stale = staleFileError(ctx, fullPath);
    if (stale) return { ok: false, output: stale };

    const original = readFileSync(fullPath, "utf8");
    let working = original;
    for (let i = 0; i < edits.length; i++) {
      const { old_string: oldStr, new_string: newStr, replace_all: all } = edits[i]!;
      if (typeof oldStr !== "string" || typeof newStr !== "string" || !oldStr) {
        return { ok: false, output: `Error: edit #${i + 1} needs non-empty old_string and a new_string.` };
      }
      if (oldStr === newStr) return { ok: false, output: `Error: edit #${i + 1} old_string equals new_string.` };
      const count = working.split(oldStr).length - 1;
      if (count === 0) return { ok: false, output: `Error: edit #${i + 1} old_string not found. No changes written.` };
      if (count > 1 && !all) {
        return { ok: false, output: `Error: edit #${i + 1} matched ${count} times; add context or set replace_all. No changes written.` };
      }
      working = working.split(oldStr).join(newStr);
    }

    ctx.checkpoints.snapshotFile(ctx.sessionNodeId, fullPath);
    const tmpPath = `${fullPath}.forge-tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, working, "utf8");
    renameSync(tmpPath, fullPath);
    recordFileState(ctx, fullPath);

    const diff = buildSimpleDiff(rawPath, original, working);
    return { ok: true, output: `Applied ${edits.length} edit(s) to ${fullPath}:\n${diff}`, diff, modifiedFile: fullPath };
  },
};
