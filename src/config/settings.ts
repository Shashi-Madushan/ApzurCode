import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentConfig, PermissionMode } from "../core/types.ts";
import { ensureDir, getGlobalSettingsPath, getProjectSettingsPath } from "./paths.ts";

export interface PartialSettings {
  permissionMode?: PermissionMode;
  maxStepsPerTurn?: number;
  compaction?: Partial<AgentConfig["compaction"]>;
  permissions?: {
    allow?: string[];
    deny?: string[];
  };
  bash?: Partial<AgentConfig["bash"]>;
}

export function createDefaultConfig(workspaceRoot: string): AgentConfig {
  return {
    workspaceRoot,
    permissionMode: "accept-edits",
    maxStepsPerTurn: 25,
    compaction: {
      autoCompact: true,
      pruneThresholdRatio: 0.6,
      compactThresholdRatio: 0.75,
      preserveRecentRatio: 0.15,
      maxConsecutiveCompactions: 2,
    },
    permissions: {
      allow: [
        "bash(git status*)",
        "bash(git diff*)",
        "bash(git log*)",
        "bash(bun test*)",
        "bash(npm test*)",
        "bash(ls*)",
        "bash(pwd)",
      ],
      deny: [],
    },
    bash: {
      defaultTimeoutMs: 120_000,
      maxOutputBytes: 16_384,
    },
  };
}

function readJsonSafe(filePath: string): PartialSettings {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as PartialSettings;
  } catch {
    return {};
  }
}

export function loadAgentConfig(workspaceRoot: string): AgentConfig {
  const base = createDefaultConfig(workspaceRoot);
  const globalCfg = readJsonSafe(getGlobalSettingsPath());
  const projectCfg = readJsonSafe(getProjectSettingsPath(workspaceRoot));

  const merge = (target: AgentConfig, src: PartialSettings): AgentConfig => ({
    ...target,
    permissionMode: src.permissionMode ?? target.permissionMode,
    maxStepsPerTurn: src.maxStepsPerTurn ?? target.maxStepsPerTurn,
    compaction: { ...target.compaction, ...(src.compaction ?? {}) },
    permissions: {
      allow: src.permissions?.allow
        ? Array.from(new Set([...target.permissions.allow, ...src.permissions.allow]))
        : target.permissions.allow,
      deny: src.permissions?.deny
        ? Array.from(new Set([...target.permissions.deny, ...src.permissions.deny]))
        : target.permissions.deny,
    },
    bash: { ...target.bash, ...(src.bash ?? {}) },
  });

  return merge(merge(base, globalCfg), projectCfg);
}

export function saveProjectSettings(workspaceRoot: string, settings: PartialSettings): void {
  const filePath = getProjectSettingsPath(workspaceRoot);
  ensureDir(dirname(filePath));
  writeFileSync(filePath, JSON.stringify(settings, null, 2) + "\n", "utf8");
}
