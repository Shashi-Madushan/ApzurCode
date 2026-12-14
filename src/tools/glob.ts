import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createIgnoreMatcher } from "../config/ignore.ts";
import { resolveWorkspacePath } from "./path-guard.ts";
import type { ToolDefinition } from "./types.ts";

/** Index of the `}` closing the brace at `open`, when the group has a top-level comma; otherwise -1. */
function braceGroupEnd(pattern: string, open: number): number {
  let depth = 0;
  let comma = false;
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "{") depth++;
    else if (ch === "," && depth === 1) comma = true;
    else if (ch === "}" && --depth === 0) return comma ? i : -1;
  }
  return -1;
}

export function globToRegex(rawPattern: string): RegExp {
  const pattern = rawPattern.replace(/^\.\//, "");
  const groupEnds: number[] = [];
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` matches whole folders (or none), so src/**/foo.ts must not match src/xfoo.ts.
        const wholeFolders = pattern[i + 2] === "/" && (i === 0 || "/{,".includes(pattern[i - 1]!));
        regex += wholeFolders ? "(?:.*/)?" : ".*";
        i += wholeFolders ? 3 : 2;
      } else {
        regex += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i++;
    } else if (ch === "{" && braceGroupEnd(pattern, i) !== -1) {
      groupEnds.push(braceGroupEnd(pattern, i));
      regex += "(?:";
      i++;
    } else if (ch === "," && groupEnds.length > 0) {
      regex += "|";
      i++;
    } else if (ch === "}" && groupEnds[groupEnds.length - 1] === i) {
      groupEnds.pop();
      regex += ")";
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

    const guarded = resolveWorkspacePath(ctx, String(args.cwd ?? "."));
    if (!guarded.ok) return { ok: false, output: guarded.error };
    const searchRoot = guarded.path;
    const { globDefaultLimit, globMaxLimit } = ctx.config.limits.tools;
    const limit = Math.max(1, Math.min(globMaxLimit, Number(args.limit ?? globDefaultLimit) || globDefaultLimit));
    const re = globToRegex(pattern);
    const isIgnored = createIgnoreMatcher(searchRoot);

    const results: Array<{ rel: string; mtimeMs: number }> = [];

    const walk = (dir: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        const rel = relative(searchRoot, full).replace(/\\/g, "/");
        if (isIgnored(rel, entry.isDirectory())) continue;
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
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
