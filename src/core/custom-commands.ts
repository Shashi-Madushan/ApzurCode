import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { reportProblem } from "./problems.ts";
import { getGlobalCommandsDir, getProjectDir } from "../config/paths.ts";

export const BUILTIN_COMMANDS: Record<string, string> = {
  commit: `Commit the current work. Run git status and git diff, then stage only files that belong to this change (never secrets or build output). Write a short imperative subject line under 72 characters, plus a body when the why is not obvious. Make small, focused commits; split unrelated changes. If you are on main or master, create a branch first. Do not push. $ARGUMENTS`,
  pr: `Prepare a pull request for the current branch. Check git status and make sure the work is committed (use the same rules as /commit). Run git log and git diff against the base branch, then write a title and a description with: what changed, why, how it was tested, and anything a reviewer should look at. Push the branch and open the PR with gh only if the user's message asks for it; otherwise print the title and description. $ARGUMENTS`,
};

export function loadCustomCommands(workspaceRoot: string): Map<string, string> {
  const commands = new Map<string, string>(Object.entries(BUILTIN_COMMANDS));
  for (const dir of [getGlobalCommandsDir(), join(getProjectDir(workspaceRoot), "commands")]) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".md")) continue;
      if (!/^[\w-]+\.md$/.test(file)) {
        reportProblem("commands", `Command file ${join(dir, file)} was skipped: use only letters, digits, - and _ in the name`);
        continue;
      }
      try {
        commands.set(file.replace(/\.md$/, ""), readFileSync(join(dir, file), "utf8").trim());
      } catch (err) {
        reportProblem("commands", `Command file ${join(dir, file)} could not be read and was skipped`, err);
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
