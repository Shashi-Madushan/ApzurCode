import { execFileSync } from "node:child_process";
import type { LoadedProjectContext } from "../session/project-memory.ts";

/**
 * Builds a byte-for-byte stable system prompt prefix to maximize prompt caching.
 * Never embeds timestamps or mutable per-turn values here.
 */
export function buildStableSystemPrompt(projectCtx: LoadedProjectContext): string {
  const sections: string[] = [
    `You are Forge, an autonomous CLI coding agent operating directly in the user's local workspace.

Core Operating Principles:
1. Gather context first using glob, grep, and read_file before editing code.
2. Prefer surgical edits with edit_file (str_replace) for existing files; use write_file for new files or complete rewrites.
3. Verify your changes by running tests, typechecks, or linters via bash whenever possible.
4. Record durable architectural decisions, project conventions, or user preferences with memory_write so they persist across sessions and compactions.
5. Be concise, accurate, and direct. Never fabricate file contents or command outputs.`,
  ];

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
