import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function getForgeHome(): string {
  return process.env.FORGE_HOME ? resolve(process.env.FORGE_HOME) : join(homedir(), ".forge");
}

function getProjectHash(workspaceRoot: string): string {
  return createHash("sha256").update(resolve(workspaceRoot)).digest("hex").slice(0, 16);
}

export function getGlobalSettingsPath(): string {
  return join(getForgeHome(), "settings.json");
}

export function getProjectSettingsPath(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), ".forge", "settings.json");
}

export function getSubagentLogsDir(): string {
  return join(getForgeHome(), "subagent-logs");
}

export function getGlobalProfilesDir(): string {
  return join(getForgeHome(), "agents");
}

export function getProjectProfilesDir(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), ".forge", "agents");
}

export function getGlobalCommandsDir(): string {
  return join(getForgeHome(), "commands");
}

export function getProvidersConfigPath(): string {
  return join(getForgeHome(), "providers.json");
}

export function getCredentialsPath(): string {
  return join(getForgeHome(), "credentials.json");
}

export function getGlobalAgentsMdPath(): string {
  return join(getForgeHome(), "AGENTS.md");
}

export function getProjectMemoryPath(workspaceRoot: string): string {
  return join(getForgeHome(), "projects", getProjectHash(workspaceRoot), "MEMORY.md");
}

export function getSessionsDir(workspaceRoot: string): string {
  return join(getForgeHome(), "sessions", getProjectHash(workspaceRoot));
}

export function getCheckpointsDir(sessionId: string): string {
  return join(getForgeHome(), "checkpoints", sessionId);
}

export function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}
