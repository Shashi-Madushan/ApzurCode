import { existsSync } from "node:fs";
import { buildDiff } from "./diff.ts";
import { applyEdit } from "./edit-core.ts";
import { introducedPlaceholders, placeholderError } from "./omission.ts";
import { detectEol, loadTextFile, readFirstError, writeFileAtomic } from "./file-io.ts";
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
    "Apply several exact-string edits to one file atomically, in order. Read the file with read_file first. If any edit fails, none are written. Line endings, file mode and symlinks are preserved.",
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
    const unread = readFirstError(ctx, fullPath);
    if (unread) return { ok: false, output: unread };
    const stale = staleFileError(ctx, fullPath);
    if (stale) return { ok: false, output: stale };

    const loaded = loadTextFile(fullPath);
    if (!loaded.ok) return { ok: false, output: loaded.error };
    const original = loaded.text;
    const eol = detectEol(original);
    const norm = (s: string) => (eol === "mixed" ? s : s.replace(/\r\n/g, "\n"));

    let working = eol === "crlf" ? norm(original) : original;
    const notes: string[] = [];
    for (let i = 0; i < edits.length; i++) {
      const { old_string: oldStr, new_string: newStr, replace_all: all } = edits[i]!;
      if (typeof oldStr !== "string" || typeof newStr !== "string" || !oldStr) {
        return { ok: false, output: `Error: edit #${i + 1} needs non-empty old_string and a new_string.` };
      }
      if (oldStr === newStr) return { ok: false, output: `Error: edit #${i + 1} old_string equals new_string.` };
      const invented = introducedPlaceholders(oldStr, newStr);
      if (invented.length > 0) return { ok: false, output: `Edit #${i + 1}: ${placeholderError(invented)}` };
      const outcome = applyEdit(working, norm(oldStr), norm(newStr), Boolean(all));
      if (!outcome.ok) return { ok: false, output: `Error in edit #${i + 1}: ${outcome.error} No changes written.` };
      working = outcome.text;
      if (outcome.note) notes.push(`edit #${i + 1} ${outcome.note}`);
    }
    const updated = eol === "crlf" ? working.replace(/\n/g, "\r\n") : working;

    ctx.checkpoints.snapshotFile(ctx.sessionNodeId, fullPath);
    writeFileAtomic(fullPath, updated);
    recordFileState(ctx, fullPath, updated);

    const diff = buildDiff(rawPath, original, updated);
    return {
      ok: true,
      output: `${notes.length ? `[Applied: ${notes.join("; ")}]\n` : ""}Applied ${edits.length} edit(s) to ${fullPath}:\n${diff}`,
      diff,
      modifiedFile: fullPath,
    };
  },
};
