import { existsSync, readFileSync } from "node:fs";
import type { AgentConfig, HooksConfig, McpServerConfig, PermissionMode } from "../core/types.ts";
import { DEFAULT_LIMITS, mergeLimits, type PartialLimitsConfig } from "./limits.ts";
import { reportProblem } from "../core/problems.ts";
import { getGlobalSettingsPath, getProjectSettingsPath } from "./paths.ts";

export interface PartialSettings {
  permissionMode?: PermissionMode;
  maxStepsPerTurn?: number;
  limits?: PartialLimitsConfig;
  compaction?: Partial<AgentConfig["compaction"]>;
  permissions?: {
    allow?: string[];
    deny?: string[];
    requireApproval?: string[];
    approvalTimeoutMs?: number;
  };
  bash?: Partial<AgentConfig["bash"]>;
  allowedDirs?: string[];
  sandbox?: boolean;
  verify?: string[] | "auto" | false;
  sessionRetentionDays?: number;
  memory?: { recordProgress?: boolean };
  hooks?: Partial<HooksConfig>;
  mcpServers?: Record<string, McpServerConfig>;
}

export function createDefaultConfig(workspaceRoot: string): AgentConfig {
  const limits = mergeLimits(DEFAULT_LIMITS);
  return {
    workspaceRoot,
    permissionMode: "accept-edits",
    limits,
    compaction: {
      autoCompact: limits.compaction.autoCompact,
      pruneThresholdRatio: limits.compaction.pruneThresholdRatio,
      compactThresholdRatio: limits.compaction.compactThresholdRatio,
      preserveRecentRatio: limits.compaction.preserveRecentRatio,
      maxConsecutiveCompactions: limits.compaction.maxConsecutiveCompactions,
      consolidateMemory: limits.compaction.consolidateMemory,
    },
    permissions: {
      allow: [
        "bash(git status*)",
        "bash(git diff*)",
        "bash(git log*)",
        "bash(bun test*)",
        "bash(npm test*)",
        "bash(bun run test*)",
        "bash(bun run typecheck*)",
        "bash(bun run check*)",
        "bash(npm run test*)",
        "bash(npm run typecheck*)",
        "bash(npm run lint*)",
        "bash(cargo test*)",
        "bash(go test*)",
        "bash(ls*)",
        "bash(pwd)",
      ],
      deny: [],
      requireApproval: [],
      approvalTimeoutMs: 0,
    },
    bash: {
      defaultTimeoutMs: limits.tools.bashDefaultTimeoutMs,
      maxOutputBytes: limits.tools.bashMaxOutputBytes,
    },
    allowedDirs: [],
    sandbox: true,
    verify: "auto",
    ignoredProjectSettings: [],
    sessionRetentionDays: 0,
    recordProgress: true,
    hooks: { preToolUse: [], postToolUse: [], userPromptSubmit: [], stop: [] },
    mcpServers: {},
  };
}

function readJsonSafe(filePath: string): PartialSettings {
  if (!existsSync(filePath)) return {};
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as PartialSettings;
  } catch (err) {
    reportProblem("settings", `${filePath} is not valid JSON, so none of its settings were applied. Fix the file and restart`, err);
    return {};
  }
}

export function loadAgentConfig(workspaceRoot: string): AgentConfig {
  const base = createDefaultConfig(workspaceRoot);
  const globalCfg = readJsonSafe(getGlobalSettingsPath());
  const projectCfg = readJsonSafe(getProjectSettingsPath(workspaceRoot));

  const merge = (target: AgentConfig, src: PartialSettings): AgentConfig => {
    const mergedLimits = mergeLimits(target.limits, src.limits);
    if (src.maxStepsPerTurn !== undefined) mergedLimits.agent.maxStepsPerTurn = src.maxStepsPerTurn;
    if (src.compaction) Object.assign(mergedLimits.compaction, src.compaction);
    if (src.bash?.defaultTimeoutMs !== undefined) mergedLimits.tools.bashDefaultTimeoutMs = src.bash.defaultTimeoutMs;
    if (src.bash?.maxOutputBytes !== undefined) mergedLimits.tools.bashMaxOutputBytes = src.bash.maxOutputBytes;

    return {
      ...target,
      permissionMode: src.permissionMode ?? target.permissionMode,
      limits: mergedLimits,
      compaction: {
        autoCompact: mergedLimits.compaction.autoCompact,
        pruneThresholdRatio: mergedLimits.compaction.pruneThresholdRatio,
        compactThresholdRatio: mergedLimits.compaction.compactThresholdRatio,
        preserveRecentRatio: mergedLimits.compaction.preserveRecentRatio,
        maxConsecutiveCompactions: mergedLimits.compaction.maxConsecutiveCompactions,
        consolidateMemory: mergedLimits.compaction.consolidateMemory,
      },
      permissions: {
        allow: src.permissions?.allow
          ? Array.from(new Set([...target.permissions.allow, ...src.permissions.allow]))
          : target.permissions.allow,
        deny: src.permissions?.deny
          ? Array.from(new Set([...target.permissions.deny, ...src.permissions.deny]))
          : target.permissions.deny,
        requireApproval: src.permissions?.requireApproval
          ? Array.from(new Set([...target.permissions.requireApproval, ...src.permissions.requireApproval]))
          : target.permissions.requireApproval,
        approvalTimeoutMs: src.permissions?.approvalTimeoutMs ?? target.permissions.approvalTimeoutMs,
      },
      bash: {
        defaultTimeoutMs: mergedLimits.tools.bashDefaultTimeoutMs,
        maxOutputBytes: mergedLimits.tools.bashMaxOutputBytes,
      },
      sessionRetentionDays: src.sessionRetentionDays ?? target.sessionRetentionDays,
      recordProgress: src.memory?.recordProgress ?? target.recordProgress,
      sandbox: src.sandbox ?? target.sandbox,
      verify: src.verify ?? target.verify,
      allowedDirs: Array.from(new Set([...target.allowedDirs, ...(src.allowedDirs ?? [])])),
      hooks: {
        preToolUse: [...target.hooks.preToolUse, ...(src.hooks?.preToolUse ?? [])],
        postToolUse: [...target.hooks.postToolUse, ...(src.hooks?.postToolUse ?? [])],
        userPromptSubmit: [...target.hooks.userPromptSubmit, ...(src.hooks?.userPromptSubmit ?? [])],
        stop: [...target.hooks.stop, ...(src.hooks?.stop ?? [])],
      },
      mcpServers: { ...target.mcpServers, ...(src.mcpServers ?? {}) },
    };
  };

  const ignored: string[] = [];
  const { permissionMode, permissions, hooks, mcpServers, allowedDirs, sandbox, verify, ...safeProject } = projectCfg;
  if (permissionMode !== undefined) ignored.push("permissionMode");
  if (permissions?.allow?.length) ignored.push("permissions.allow");
  if (hooks) ignored.push("hooks");
  if (mcpServers) ignored.push("mcpServers");
  if (allowedDirs) ignored.push("allowedDirs");
  if (sandbox !== undefined) ignored.push("sandbox");
  if (verify !== undefined) ignored.push("verify");
  const trustedProject: PartialSettings = {
    ...safeProject,
    permissions: { deny: permissions?.deny, requireApproval: permissions?.requireApproval },
  };

  const merged = merge(merge(base, globalCfg), trustedProject);
  merged.ignoredProjectSettings = ignored;
  return merged;
}
