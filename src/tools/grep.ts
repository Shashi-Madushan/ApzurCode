import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createIgnoreMatcher } from "../config/ignore.ts";
import { resolveWorkspacePath } from "./path-guard.ts";
import { hasRipgrep, runRipgrep } from "./rg.ts";
import { isSensitiveFilePath, isSensitiveTarget } from "./security.ts";
import type { ToolDefinition } from "./types.ts";

export const grepTool: ToolDefinition = {
  name: "grep",
  description: "Search file contents with a regular expression. Returns file:line:content matches.",
  mutating: false,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regular expression to search for" },
      path: { type: "string", description: "File or directory to search (default cwd)" },
      case_insensitive: { type: "boolean", description: "Case-insensitive search (default false)" },
      limit: { type: "integer", description: "Max matching lines (default 100)" },
    },
    required: ["pattern"],
  },
  async execute(args, ctx) {
    const patternStr = String(args.pattern ?? "");
    if (!patternStr) return { ok: false, output: "Error: pattern is required." };

    let regex: RegExp;
    try {
      regex = new RegExp(patternStr, args.case_insensitive ? "i" : "");
    } catch (err) {
      return { ok: false, output: `Error: Invalid regex "${patternStr}": ${(err as Error).message}` };
    }

    const guarded = resolveWorkspacePath(ctx, String(args.path ?? "."));
    if (!guarded.ok) return { ok: false, output: guarded.error };
    const target = guarded.path;
    const { grepDefaultLimit, grepMaxLimit, grepMaxFileBytes, grepMaxLineChars } = ctx.config.limits.tools;
    const limit = Math.max(1, Math.min(grepMaxLimit, Number(args.limit ?? grepDefaultLimit) || grepDefaultLimit));
    const matches: string[] = [];
    // Naming a sensitive path asked for approval already; a folder search must not read one on the side.
    const allowSensitive = isSensitiveTarget(ctx, String(args.path ?? "."));
    const hidden = new Set<string>();
    const isHidden = (file: string): boolean => {
      if (allowSensitive || !isSensitiveFilePath(relative(target, resolve(ctx.cwd, file)))) return false;
      hidden.add(file);
      return true;
    };
    const hiddenNote = () =>
      hidden.size > 0 ? `\n[Matches in ${hidden.size} sensitive file(s) are not shown: ${Array.from(hidden).slice(0, 5).join(", ")}. Name the file in path to ask for approval.]` : "";

    if (hasRipgrep()) {
      const rgArgs = [
        "--line-number",
        "--no-heading",
        "--color=never",
        "--with-filename",
        "--null",
        "--max-columns",
        String(grepMaxLineChars),
        "--max-columns-preview",
        "--max-filesize",
        String(grepMaxFileBytes),
        ...(args.case_insensitive ? ["-i"] : []),
        "-e",
        patternStr,
        "--",
        target,
      ];
      const rg = await runRipgrep(rgArgs, ctx.cwd, limit, ctx.signal, (line) => {
        const end = line.indexOf("\0");
        if (end === -1) return line;
        const file = line.slice(0, end);
        return isHidden(file) ? null : `${file}:${line.slice(end + 1)}`;
      });
      if (!rg.failed) {
        if (rg.lines.length === 0) return { ok: true, output: `No matches for /${patternStr}/ in ${target}.${hiddenNote()}` };
        const suffix = rg.truncated ? `\n... [Capped at ${limit} matches]` : "";
        return { ok: true, output: rg.lines.join("\n") + suffix + hiddenNote() };
      }
    }

    const scanFile = (filePath: string) => {
      if (matches.length >= limit) return;
      let stat;
      try {
        stat = statSync(filePath);
      } catch {
        return;
      }
      if (!stat.isFile() || stat.size > grepMaxFileBytes) return;
      const buf = readFileSync(filePath);
      if (buf.subarray(0, 1024).includes(0)) return; // Skip binary

      const rel = relative(ctx.cwd, filePath) || filePath;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (regex.test(line)) {
          if (isHidden(filePath)) return;
          const clipped = line.length > grepMaxLineChars ? `${line.slice(0, grepMaxLineChars)}...` : line;
          matches.push(`${rel}:${i + 1}:${clipped}`);
          if (matches.length >= limit) return;
        }
      }
    };

    const isIgnored = createIgnoreMatcher(ctx.cwd);

    let scanned = 0;
    const walk = async (dir: string): Promise<void> => {
      if (matches.length >= limit || ctx.signal?.aborted) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        const rel = relative(ctx.cwd, full).replace(/\\/g, "/");
        if (isIgnored(rel, entry.isDirectory())) continue;
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          scanFile(full);
          if (++scanned % 100 === 0) await new Promise((r) => setImmediate(r));
        }
        if (matches.length >= limit) return;
      }
    };

    try {
      const st = statSync(target);
      if (st.isFile()) scanFile(target);
      else await walk(target);
    } catch (err) {
      return { ok: false, output: `Error accessing ${target}: ${(err as Error).message}` };
    }

    if (matches.length === 0) {
      return { ok: true, output: `No matches for /${patternStr}/ in ${target}.${hiddenNote()}` };
    }
    const suffix = matches.length >= limit ? `\n... [Capped at ${limit} matches]` : "";
    return { ok: true, output: matches.join("\n") + suffix + hiddenNote() };
  },
};
