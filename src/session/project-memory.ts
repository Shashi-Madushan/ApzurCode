import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_LIMITS, type LimitsConfig } from "../config/limits.ts";
import { getGlobalAgentsMdPath, getProjectMemoryPath } from "../config/paths.ts";

const INSTRUCTION_FILENAMES = ["AGENTS.md", "AGENT.md", "agents.md", "agent.md", "CLAUDE.md"];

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

function findRepoInstructionsFile(startDir: string): string | null {
  let cur = resolve(startDir);
  for (let depth = 0; depth < 8; depth++) {
    for (const filename of INSTRUCTION_FILENAMES) {
      const candidate = join(cur, filename);
      if (existsSync(candidate)) return candidate;
    }
    // Stop walking up once we pass the git root
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export interface LoadedProjectContext {
  globalInstructions: string | null;
  repoInstructions: string | null;
  repoInstructionsPath: string | null;
  autoMemory: string | null;
  autoMemoryPath: string;
}

export function loadProjectMemory(
  workspaceRoot: string,
  memoryLimits: LimitsConfig["memory"] = DEFAULT_LIMITS.memory
): LoadedProjectContext {
  const globalInstructions = readCappedFile(
    getGlobalAgentsMdPath(),
    memoryLimits.maxGlobalInstructionsLines,
    memoryLimits.maxGlobalInstructionsBytes
  );

  const repoInstructionsPath = findRepoInstructionsFile(workspaceRoot);
  const repoInstructions = repoInstructionsPath
    ? readCappedFile(
        repoInstructionsPath,
        memoryLimits.maxRepoInstructionsLines,
        memoryLimits.maxRepoInstructionsBytes
      )
    : null;

  const autoMemoryPath = getProjectMemoryPath(workspaceRoot);
  const autoMemory = readCappedFile(
    autoMemoryPath,
    memoryLimits.maxMemoryLines,
    memoryLimits.maxMemoryBytes
  );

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
