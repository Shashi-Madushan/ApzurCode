import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createIgnoreMatcher } from "../config/ignore.ts";
import { resolveWorkspacePath } from "./path-guard.ts";
import type { ToolDefinition } from "./types.ts";

const MAX_ENTRIES = 300;

export const listDirTool: ToolDefinition = {
  name: "list_dir",
  description: "List files and directories (respects ignore rules). depth 1 lists one level; up to 4.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory (default cwd)" },
      depth: { type: "integer", description: "Levels to descend (default 1, max 4)" },
    },
  },
  async execute(args, ctx) {
    const guarded = resolveWorkspacePath(ctx, String(args.path ?? "."));
    if (!guarded.ok) return { ok: false, output: guarded.error };
    const root = guarded.path;
    try {
      if (!statSync(root).isDirectory()) return { ok: false, output: `Error: not a directory: ${root}` };
    } catch {
      return { ok: false, output: `Error: not found: ${root}` };
    }

    const maxDepth = Math.max(1, Math.min(4, Number(args.depth ?? 1) || 1));
    const isIgnored = createIgnoreMatcher(root);
    const lines: string[] = [];

    const walk = (dir: string, level: number) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return;
      }
      for (const entry of entries) {
        if (lines.length >= MAX_ENTRIES) return;
        const full = join(dir, entry.name);
        const rel = relative(root, full).replace(/\\/g, "/");
        if (isIgnored(rel, entry.isDirectory())) continue;
        lines.push(`${"  ".repeat(level - 1)}${entry.name}${entry.isDirectory() ? "/" : ""}`);
        if (entry.isDirectory() && level < maxDepth) walk(full, level + 1);
      }
    };
    walk(root, 1);

    if (lines.length === 0) return { ok: true, output: `(empty) ${root}` };
    const suffix = lines.length >= MAX_ENTRIES ? `\n... [capped at ${MAX_ENTRIES} entries]` : "";
    return { ok: true, output: `${root}\n${lines.join("\n")}${suffix}` };
  },
};
