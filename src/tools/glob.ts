import { readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ToolDefinition } from "./types.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", ".forge", "dist", ".next", "coverage"]);

function globToRegex(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        regex += ".*";
        i += pattern[i + 2] === "/" ? 3 : 2;
      } else {
        regex += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i++;
    } else if ("/.+^${}()|[]\\".includes(ch)) {
      regex += `\\${ch}`;
      i++;
    } else {
      regex += ch;
      i++;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

export const globTool: ToolDefinition = {
  name: "glob",
  description: "Find files matching a glob pattern (e.g. 'src/**/*.ts'), sorted by most recently modified.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern relative to cwd" },
      cwd: { type: "string", description: "Optional search directory" },
      limit: { type: "integer", description: "Max results (default 100)" },
    },
    required: ["pattern"],
  },
  async execute(args, ctx) {
    const pattern = String(args.pattern ?? "");
    if (!pattern) return { ok: false, output: "Error: pattern is required." };

    const searchRoot = args.cwd
      ? isAbsolute(String(args.cwd))
        ? String(args.cwd)
        : resolve(ctx.cwd, String(args.cwd))
      : ctx.cwd;
    const limit = Math.max(1, Math.min(500, Number(args.limit ?? 100) || 100));
    const re = globToRegex(pattern);

    const results: Array<{ rel: string; mtimeMs: number }> = [];

    const walk = (dir: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const rel = relative(searchRoot, full).replace(/\\/g, "/");
          if (re.test(rel)) {
            let mtimeMs = 0;
            try {
              mtimeMs = statSync(full).mtimeMs;
            } catch {
              // ignore
            }
            results.push({ rel, mtimeMs });
          }
        }
      }
    };

    walk(searchRoot);
    results.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const sliced = results.slice(0, limit);

    if (sliced.length === 0) {
      return { ok: true, output: `No files matched pattern "${pattern}" in ${searchRoot}.` };
    }
    const suffix = results.length > limit ? `\n... [${results.length - limit} more matches omitted]` : "";
    return {
      ok: true,
      output: sliced.map((r) => r.rel).join("\n") + suffix,
      metadata: { totalMatches: results.length },
    };
  },
};
