import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getGlobalCommandsDir, getProjectDir } from "../config/paths.ts";

export function loadCustomCommands(workspaceRoot: string): Map<string, string> {
  const commands = new Map<string, string>();
  for (const dir of [getGlobalCommandsDir(), join(getProjectDir(workspaceRoot), "commands")]) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".md")) continue;
      try {
        commands.set(file.replace(/\.md$/, ""), readFileSync(join(dir, file), "utf8").trim());
      } catch {
        continue;
      }
    }
  }
  return commands;
}

export function expandCustomCommand(raw: string, commands: Map<string, string>): string | null {
  const match = raw.trim().match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const template = commands.get(match[1]!);
  if (template === undefined) return null;
  const args = (match[2] ?? "").trim();
  return template.includes("$ARGUMENTS") ? template.split("$ARGUMENTS").join(args) : args ? `${template}\n\n${args}` : template;
}
