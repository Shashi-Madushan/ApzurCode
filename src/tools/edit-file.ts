import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolveWorkspacePath, recordFileState, staleFileError } from "./path-guard.ts";
import type { ToolDefinition } from "./types.ts";

export function buildSimpleDiff(filePath: string, oldText: string, newText: string): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= start && newEnd >= start && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }

  const ctxStart = Math.max(0, start - 2);
  const oldCtxEnd = Math.min(oldLines.length - 1, oldEnd + 2);
  const newCtxEnd = Math.min(newLines.length - 1, newEnd + 2);

  out.push(
    `@@ -${ctxStart + 1},${Math.max(0, oldCtxEnd - ctxStart + 1)} +${ctxStart + 1},${Math.max(0, newCtxEnd - ctxStart + 1)} @@`
  );
  for (let i = ctxStart; i < start; i++) out.push(` ${oldLines[i]}`);
  for (let i = start; i <= oldEnd; i++) out.push(`-${oldLines[i]}`);
  for (let i = start; i <= newEnd; i++) out.push(`+${newLines[i]}`);
  for (let i = oldEnd + 1; i <= oldCtxEnd; i++) out.push(` ${oldLines[i]}`);

  return out.join("\n");
}

function findTrimmedLineMatch(content: string, needle: string): { start: number; end: number } | null {
  const contentLines = content.split("\n");
  const needleLines = needle.split("\n").map((l) => l.trim());
  if (needleLines.length === 0) return null;

  const matches: Array<{ start: number; end: number }> = [];
  for (let i = 0; i <= contentLines.length - needleLines.length; i++) {
    let allMatch = true;
    for (let j = 0; j < needleLines.length; j++) {
      if (contentLines[i + j]?.trim() !== needleLines[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      matches.push({ start: i, end: i + needleLines.length });
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

export const editFileTool: ToolDefinition = {
  name: "edit_file",
  description:
    "Surgically replace an exact string in an existing file (str_replace). old_string must match uniquely unless replace_all is true.",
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
    const replaceAll = Boolean(args.replace_all);

    if (!rawPath || !oldString) {
      return { ok: false, output: "Error: path and non-empty old_string are required." };
    }
    if (oldString === newString) {
      return { ok: false, output: "Error: old_string and new_string are identical." };
    }

    const guarded = resolveWorkspacePath(ctx, rawPath);
    if (!guarded.ok) return { ok: false, output: guarded.error };
    const fullPath = guarded.path;
    if (!existsSync(fullPath)) {
      return { ok: false, output: `Error: File not found: ${fullPath}` };
    }

    const stale = staleFileError(ctx, fullPath);
    if (stale) return { ok: false, output: stale };

    const original = readFileSync(fullPath, "utf8");
    let updated: string;
    let fallbackUsed = false;

    const occurrences = original.split(oldString).length - 1;
    if (occurrences === 1) {
      updated = original.replace(oldString, () => newString);
    } else if (occurrences > 1) {
      if (!replaceAll) {
        return {
          ok: false,
          output: `Error: old_string matched ${occurrences} times in ${fullPath}. Provide more surrounding context or set replace_all: true.`,
        };
      }
      updated = original.split(oldString).join(newString);
    } else {
      // Unique line-trimmed whitespace fallback
      const match = findTrimmedLineMatch(original, oldString);
      if (!match) {
        return {
          ok: false,
          output: `Error: old_string not found in ${fullPath}. Re-read the file with read_file to verify exact content.`,
        };
      }
      const lines = original.split("\n");
      lines.splice(match.start, match.end - match.start, ...newString.split("\n"));
      updated = lines.join("\n");
      fallbackUsed = true;
    }

    ctx.checkpoints.snapshotFile(ctx.sessionNodeId, fullPath);
    const tmpPath = `${fullPath}.forge-tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, updated, "utf8");
    renameSync(tmpPath, fullPath);
    recordFileState(ctx, fullPath);

    const diff = buildSimpleDiff(rawPath, original, updated);
    return {
      ok: true,
      output: `${fallbackUsed ? "[Applied via whitespace-normalized match]\n" : ""}Edited ${fullPath}:\n${diff}`,
      diff,
      modifiedFile: fullPath,
    };
  },
};
