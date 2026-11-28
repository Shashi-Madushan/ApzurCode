import { existsSync } from "node:fs";
import { buildDiff } from "./diff.ts";
import { applyEdit } from "./edit-core.ts";
import { introducedPlaceholders, placeholderError } from "./omission.ts";
import { detectEol, loadTextFile, readFirstError, writeFileAtomic } from "./file-io.ts";
import { resolveWorkspacePath, recordFileState, staleFileError } from "./path-guard.ts";
import type { ToolDefinition } from "./types.ts";

export const buildSimpleDiff = buildDiff;

export const editFileTool: ToolDefinition = {
  name: "edit_file",
  description:
    "Surgically replace an exact string in an existing file (str_replace). Read the file with read_file first. old_string must match uniquely unless replace_all is true; include enough surrounding lines to be unique. Never use placeholders such as '// ... rest of code' in new_string. Line endings, file mode and symlinks are preserved.",
  mutating: true,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Absolute or workspace-relative file path" },
      old_string: { type: "string", description: "Exact text to locate and replace" },
      new_string: { type: "string", description: "Replacement text" },
      replace_all: { type: "boolean", description: "Replace all occurrences (default false)" },
    },
    required: ["path", "old_string", "new_string"],
  },
  async execute(args, ctx) {
    const rawPath = String(args.path ?? "");
    const oldString = typeof args.old_string === "string" ? args.old_string : "";
    const newString = typeof args.new_string === "string" ? args.new_string : "";

    if (!rawPath || !oldString) return { ok: false, output: "Error: path and non-empty old_string are required." };
    if (oldString === newString) return { ok: false, output: "Error: old_string and new_string are identical." };

    const invented = introducedPlaceholders(oldString, newString);
    if (invented.length > 0) return { ok: false, output: placeholderError(invented) };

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
    const outcome = applyEdit(eol === "crlf" ? norm(original) : original, norm(oldString), norm(newString), Boolean(args.replace_all));
    if (!outcome.ok) return { ok: false, output: `Error in ${fullPath}: ${outcome.error}` };
    const updated = eol === "crlf" ? outcome.text.replace(/\n/g, "\r\n") : outcome.text;

    ctx.checkpoints.snapshotFile(ctx.sessionNodeId, fullPath);
    writeFileAtomic(fullPath, updated);
    recordFileState(ctx, fullPath, updated);

    const diff = buildDiff(rawPath, original, updated);
    return {
      ok: true,
      output: `${outcome.note ? `[Applied: ${outcome.note}]\n` : ""}Edited ${fullPath}:\n${diff}`,
      diff,
      modifiedFile: fullPath,
    };
  },
};
