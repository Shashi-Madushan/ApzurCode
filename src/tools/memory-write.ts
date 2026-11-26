import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir, getProjectMemoryPath } from "../config/paths.ts";
import type { ToolDefinition } from "./types.ts";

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
    const section = String(args.section ?? "").trim();
    const content = String(args.content ?? "").trim();
    if (!section || !content) {
      return { ok: false, output: "Error: section and content are required." };
    }

    const memPath = getProjectMemoryPath(ctx.workspaceRoot);
    ensureDir(dirname(memPath));
    const existing = existsSync(memPath) ? readFileSync(memPath, "utf8") : "# Project Memory\n";
    const heading = `## ${section}`;

    let updated: string;
    const headingRe = new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*$`, "m");
    if (headingRe.test(existing)) {
      updated = existing.replace(headingRe, () => `${heading}\n${content}`);
    } else {
      updated = `${existing.trimEnd()}\n\n${heading}\n${content}\n`;
    }

    writeFileSync(memPath, updated, "utf8");
    return {
      ok: true,
      output: `Saved durable memory under "${heading}" in ${memPath}.`,
    };
  },
};
