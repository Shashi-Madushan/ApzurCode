import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir, getProjectMemoryPath } from "../config/paths.ts";
import type { ToolDefinition } from "./types.ts";

const MAX_SECTION_CHARS = 60;
const MAX_LINE_CHARS = 300;
const MAX_LINES = 8;
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export const memoryWriteTool: ToolDefinition = {
  name: "memory_write",
  description:
    "Persist durable project facts, architectural decisions, or user conventions to MEMORY.md so they survive across sessions and context compactions.",
  mutating: true,
  parameters: {
    type: "object",
    properties: {
      section: { type: "string", description: "Heading section name (e.g. 'Architecture', 'Conventions')" },
      content: { type: "string", description: "Concise markdown bullet(s) to record" },
    },
    required: ["section", "content"],
  },
  async execute(args, ctx) {
    const section = String(args.section ?? "")
      .replace(/[\r\n#]+/g, " ")
      .trim()
      .slice(0, MAX_SECTION_CHARS);
    const bullets = String(args.content ?? "")
      .split(/\r?\n/)
      .map((l) => l.replace(CONTROL_CHARS, "").replace(/^[\s#>*-]+/, "").trim().slice(0, MAX_LINE_CHARS))
      .filter(Boolean)
      .slice(0, MAX_LINES)
      .map((l) => `- ${l}`);
    if (!section || bullets.length === 0) {
      return { ok: false, output: "Error: section and content are required." };
    }

    const memPath = getProjectMemoryPath(ctx.workspaceRoot);
    ensureDir(dirname(memPath));
    const existing = existsSync(memPath) ? readFileSync(memPath, "utf8") : "# Project Memory\n";
    const known = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const fresh = bullets.filter((b) => !known.has(b));
    if (fresh.length === 0) return { ok: true, output: "Already recorded; nothing new to save." };

    const lines = existing.replace(/\s+$/, "").split(/\r?\n/);
    const heading = `## ${section}`;
    const headIdx = lines.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase());
    if (headIdx === -1) {
      lines.push("", heading, ...fresh);
    } else {
      let end = lines.length;
      for (let i = headIdx + 1; i < lines.length; i++) {
        if (/^##\s/.test(lines[i]!)) {
          end = i;
          break;
        }
      }
      while (end > headIdx + 1 && lines[end - 1]!.trim() === "") end--;
      lines.splice(end, 0, ...fresh);
    }

    const { maxMemoryBytes, maxMemoryLines } = ctx.config.limits.memory;
    let evicted = 0;
    while ((Buffer.byteLength(lines.join("\n"), "utf8") > maxMemoryBytes || lines.length > maxMemoryLines) && evicted < 500) {
      const idx = lines.findIndex((l) => l.startsWith("- "));
      if (idx === -1) break;
      lines.splice(idx, 1);
      evicted++;
    }

    const tmp = `${memPath}.tmp-${process.pid}`;
    writeFileSync(tmp, lines.join("\n") + "\n", "utf8");
    renameSync(tmp, memPath);
    return {
      ok: true,
      output: `Saved ${fresh.length} note(s) under "${heading}"${evicted ? ` (evicted ${evicted} oldest to stay within the memory cap)` : ""}.`,
    };
  },
};
