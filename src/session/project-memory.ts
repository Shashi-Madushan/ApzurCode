import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getGlobalAgentsMdPath, getProjectMemoryPath } from "../config/paths.ts";

const MAX_MEMORY_LINES = 200;
const MAX_MEMORY_BYTES = 25 * 1024;

function readCappedFile(filePath: string, maxLines: number, maxBytes: number): string | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/).slice(0, maxLines);
  let text = lines.join("\n");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    text = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  }
  return text.trim() || null;
}

export interface LoadedProjectContext {
  globalInstructions: string | null;
  repoInstructions: string | null;
  repoInstructionsPath: string | null;
  autoMemory: string | null;
  autoMemoryPath: string;
}

export function loadProjectMemory(workspaceRoot: string): LoadedProjectContext {
  const globalInstructions = readCappedFile(getGlobalAgentsMdPath(), 300, 32 * 1024);

  const agentsPath = join(workspaceRoot, "AGENTS.md");
  const claudePath = join(workspaceRoot, "CLAUDE.md");
  let repoInstructions: string | null = null;
  let repoInstructionsPath: string | null = null;

  if (existsSync(agentsPath)) {
    repoInstructions = readCappedFile(agentsPath, 400, 48 * 1024);
    repoInstructionsPath = agentsPath;
  } else if (existsSync(claudePath)) {
    repoInstructions = readCappedFile(claudePath, 400, 48 * 1024);
    repoInstructionsPath = claudePath;
  }

  const autoMemoryPath = getProjectMemoryPath(workspaceRoot);
  const autoMemory = readCappedFile(autoMemoryPath, MAX_MEMORY_LINES, MAX_MEMORY_BYTES);

  return {
    globalInstructions,
    repoInstructions,
    repoInstructionsPath,
    autoMemory,
    autoMemoryPath,
  };
}

export function initStarterAgentsMd(workspaceRoot: string): { path: string; created: boolean } {
  const target = join(workspaceRoot, "AGENTS.md");
  if (existsSync(target)) {
    return { path: target, created: false };
  }
  const content = `# Project Instructions (AGENTS.md)

## Overview
Describe your project's purpose, architecture, and key directories here.

## Commands
- Build / Typecheck: \`bun run typecheck\`
- Test: \`bun test\`

## Conventions
- Keep changes minimal, focused, and well-tested.
- Update tests whenever changing behavior.

## Compact Instructions
When compacting context, always preserve modified file paths, active test failures, and architectural constraints.
`;
  writeFileSync(target, content, "utf8");
  return { path: target, created: true };
}
