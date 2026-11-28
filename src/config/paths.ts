import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const PROJECT_DIR = ".apzur";
const LEGACY_PROJECT_DIR = ".forge";
let migrationChecked = false;

function getAppHome(): string {
  const override = process.env.APZUR_HOME || process.env.FORGE_HOME;
  if (override) return resolve(override);
  const home = join(homedir(), ".apzur");
  if (!migrationChecked) {
    migrationChecked = true;
    const legacy = join(homedir(), ".forge");
    if (!existsSync(home) && existsSync(legacy)) {
      try {
        cpSync(legacy, home, { recursive: true });
      } catch {
        return legacy;
      }
    }
  }
  return home;
}

export function getProjectDir(workspaceRoot: string): string {
  const root = resolve(workspaceRoot);
  const current = join(root, PROJECT_DIR);
  const legacy = join(root, LEGACY_PROJECT_DIR);
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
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
  return join(getAppHome(), "settings.json");
}

export function getProjectSettingsPath(workspaceRoot: string): string {
  return join(getProjectDir(workspaceRoot), "settings.json");
}

/** Agent-written notes about the user that apply in every project (written with `memory_write` `scope: "user"`). */
export function getUserMemoryPath(): string {
  return join(getAppHome(), "USER.md");
}

/** Transcripts of subagents, grouped by the session that spawned them. */
export function getSubagentLogsDir(sessionId?: string): string {
  return join(getAppHome(), "subagent-logs", ...(sessionId ? [sessionId] : []));
}

/** Git worktrees created for isolated subagents. */
export function getWorktreesDir(): string {
  return join(getAppHome(), "worktrees");
}

export function getGlobalProfilesDir(): string {
  return join(getAppHome(), "agents");
}

export function getProjectProfilesDir(workspaceRoot: string): string {
  return join(getProjectDir(workspaceRoot), "agents");
}

export function getGlobalAidlcDir(): string {
  return join(getAppHome(), "aidlc");
}

export function getProjectAidlcDir(workspaceRoot: string): string {
  return join(getProjectDir(workspaceRoot), "aidlc");
}

export function getGlobalCommandsDir(): string {
  return join(getAppHome(), "commands");
}

export function getProvidersConfigPath(): string {
  return join(getAppHome(), "providers.json");
}

export function getCredentialsPath(): string {
  return join(getAppHome(), "credentials.json");
}

export function getGlobalAgentsMdPath(): string {
  return join(getAppHome(), "AGENTS.md");
}

export function getProjectMemoryPath(workspaceRoot: string): string {
  const id = getProjectIdentity(workspaceRoot);
  const pathFor = (hash: string) => join(getAppHome(), "projects", hash, "MEMORY.md");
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
  return join(getAppHome(), "sessions", getProjectHash(workspaceRoot));
}

export function getCheckpointsDir(sessionId: string): string {
  return join(getAppHome(), "checkpoints", sessionId);
}

export function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}

export function getProblemLogPath(): string {
  return join(getAppHome(), "problems.log");
}

export function getUsageLogPath(): string {
  return join(getAppHome(), "usage.jsonl");
}

export function getRouterStatePath(): string {
  return join(getAppHome(), "router-state.json");
}
