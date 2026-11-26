import { execFileSync } from "node:child_process";
import type { LoadedProjectContext } from "../session/project-memory.ts";
import type { AgentProfile } from "./profiles.ts";

export function buildSystemPrompt(profile: AgentProfile, projectCtx: LoadedProjectContext): string {
  const sections: string[] = [profile.systemPrompt];
  if (!profile.projectContext) return sections.join("\n\n");

  if (projectCtx.globalInstructions) {
    sections.push(`# Global User Instructions (~/.forge/AGENTS.md)\n${projectCtx.globalInstructions}`);
  }
  if (projectCtx.repoInstructions) {
    sections.push(`# Repository Instructions (${projectCtx.repoInstructionsPath})\n${projectCtx.repoInstructions}`);
  }
  if (projectCtx.autoMemory) {
    sections.push(`# Persistent Project Memory (MEMORY.md)\n${projectCtx.autoMemory}`);
  }
  return sections.join("\n\n");
}

/**
 * Dynamic per-turn metadata attached to the user turn so the system prefix stays cacheable.
 */
export function buildDynamicTurnContext(cwd: string): string {
  let branch = "";
  try {
    branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
    }).trim();
  } catch {
    // not a git repo
  }
  return `<env cwd="${cwd}"${branch ? ` git_branch="${branch}"` : ""} />`;
}
