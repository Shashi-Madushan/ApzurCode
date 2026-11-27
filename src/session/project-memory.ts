import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DEFAULT_LIMITS, type LimitsConfig } from "../config/limits.ts";
import { getGlobalAgentsMdPath, getProjectMemoryPath, getUserMemoryPath } from "../config/paths.ts";

const INSTRUCTION_FILENAMES = ["AGENTS.md", "AGENT.md", "agents.md", "agent.md", "CLAUDE.md"];

export function capText(raw: string, maxLines: number, maxBytes: number, keep: "head" | "tail" = "head"): string {
  let lines = raw.split(/\r?\n/);
  if (lines.length > maxLines) lines = keep === "tail" ? lines.slice(-maxLines) : lines.slice(0, maxLines);
  let text = lines.join("\n");
  while (Buffer.byteLength(text, "utf8") > maxBytes && lines.length > 1) {
    if (keep === "tail") lines.shift();
    else lines.pop();
    text = lines.join("\n");
  }
  while (Buffer.byteLength(text, "utf8") > maxBytes && text.length > 0) {
    text = keep === "tail" ? text.slice(Math.ceil(text.length * 0.1)) : text.slice(0, Math.floor(text.length * 0.9));
  }
  return text;
}

export function readCappedFile(
  filePath: string,
  maxLines: number,
  maxBytes: number,
  keep: "head" | "tail" = "head"
): string | null {
  if (!existsSync(filePath)) return null;
  return capText(readFileSync(filePath, "utf8"), maxLines, maxBytes, keep).trim() || null;
}

function findInstructionsIn(dir: string): string | null {
  for (const filename of INSTRUCTION_FILENAMES) {
    const candidate = join(dir, filename);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Instruction files from the git root (or the nearest ancestor with one) down to startDir, outermost first. */
export function findInstructionChain(startDir: string): string[] {
  const dirs: string[] = [];
  let cur = resolve(startDir);
  for (let depth = 0; depth < 8; depth++) {
    dirs.unshift(cur);
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const found: string[] = [];
  for (const dir of dirs) {
    const file = findInstructionsIn(dir);
    if (file) found.push(file);
  }
  return found;
}

const IMPORT_LINE = /^@(\S+\.(?:md|txt))\s*$/;

function expandImports(file: string, text: string): string {
  const base = dirname(file);
  return text
    .split("\n")
    .map((line) => {
      const m = IMPORT_LINE.exec(line.trim());
      if (!m) return line;
      const target = resolve(base, m[1]!);
      const rel = relative(base, target);
      if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(target)) return line;
      return `<!-- imported from ${rel} -->\n${readFileSync(target, "utf8").trim()}`;
    })
    .join("\n");
}

function loadInstructionChain(chain: string[], maxLines: number, maxBytes: number): string | null {
  if (chain.length === 0) return null;
  const parts = chain.map((file) => {
    const raw = expandImports(file, readFileSync(file, "utf8")).trim();
    return chain.length === 1 ? raw : `<!-- ${file} -->\n${raw}`;
  });
  return capText(parts.join("\n\n"), maxLines, maxBytes).trim() || null;
}

export interface LoadedProjectContext {
  globalInstructions: string | null;
  repoInstructions: string | null;
  repoInstructionsPath: string | null;
  userMemory: string | null;
  userMemoryPath: string;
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

  const chain = findInstructionChain(workspaceRoot);
  const repoInstructionsPath = chain.length > 0 ? chain[chain.length - 1]! : null;
  const repoInstructions = loadInstructionChain(
    chain,
    memoryLimits.maxRepoInstructionsLines,
    memoryLimits.maxRepoInstructionsBytes
  );

  const userMemoryPath = getUserMemoryPath();
  const userMemory = readCappedFile(userMemoryPath, memoryLimits.maxMemoryLines, memoryLimits.maxMemoryBytes, "tail");

  const autoMemoryPath = getProjectMemoryPath(workspaceRoot);
  const autoMemory = readCappedFile(
    autoMemoryPath,
    memoryLimits.maxMemoryLines,
    memoryLimits.maxMemoryBytes,
    "tail"
  );

  return {
    globalInstructions,
    repoInstructions,
    repoInstructionsPath,
    userMemory,
    userMemoryPath,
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
