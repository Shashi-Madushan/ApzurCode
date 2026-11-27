import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

function getForgeHome(): string {
  return process.env.FORGE_HOME ? resolve(process.env.FORGE_HOME) : join(homedir(), ".forge");
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function getProjectHash(workspaceRoot: string): string {
  return hashText(resolve(workspaceRoot));
}

function runGit(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync("git", args, { cwd, encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function normalizeRemoteUrl(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\/)/, "$1/")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
}

interface ProjectIdentity {
  root: string;
  canonicalRoot: string;
  remote: string | null;
}

const identityCache = new Map<string, ProjectIdentity>();

function getProjectIdentity(workspaceRoot: string): ProjectIdentity {
  const root = resolve(workspaceRoot);
  const cached = identityCache.get(root);
  if (cached) return cached;

  let canonicalRoot = root;
  const common = runGit(root, ["rev-parse", "--git-common-dir"]);
  if (common) {
    const commonDir = resolve(root, common);
    canonicalRoot = basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
  }
  const remoteRaw = runGit(root, ["config", "--get", "remote.origin.url"]);
  const identity = { root, canonicalRoot, remote: remoteRaw ? normalizeRemoteUrl(remoteRaw) : null };
  identityCache.set(root, identity);
  return identity;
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
  const id = getProjectIdentity(workspaceRoot);
  const pathFor = (hash: string) => join(getForgeHome(), "projects", hash, "MEMORY.md");
  const preferred = pathFor(id.remote ? hashText(`remote:${id.remote}`) : hashText(id.canonicalRoot));
  if (existsSync(preferred)) return preferred;

  for (const hash of [hashText(id.canonicalRoot), hashText(id.root)]) {
    const legacy = pathFor(hash);
    if (legacy !== preferred && existsSync(legacy)) {
      mkdirSync(dirname(preferred), { recursive: true });
      copyFileSync(legacy, preferred);
      break;
    }
  }
  return preferred;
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

export function getRouterStatePath(): string {
  return join(getForgeHome(), "router-state.json");
}
