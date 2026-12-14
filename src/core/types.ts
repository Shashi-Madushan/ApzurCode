import type { LimitsConfig } from "../config/limits.ts";

export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // Raw JSON string
}

export interface ChatMessage {
  role: Role;
  content: string;
  thinking?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
}

export type PermissionMode = "plan" | "manual" | "accept-edits" | "auto";

export interface ProviderModelRef {
  providerId: string;
  modelId: string;
}

export interface CompactionPayload {
  summary: string;
  compactedUpToId: string;
  preTokens: number;
  postTokens: number;
  focus?: string;
  firstKeptEntryId?: string;
}

export type SessionEntryType =
  | "session_meta"
  | "user_message"
  | "assistant_message"
  | "tool_result"
  | "compaction"
  | "model_change"
  | "shared_memory"
  | "checkpoint_ref";

export interface SessionEntry<T = unknown> {
  id: string;
  parentId: string | null;
  timestamp: string;
  type: SessionEntryType;
  payload: T;
  usage?: TokenUsage;
}

export interface AgentConfig {
  workspaceRoot: string;
  permissionMode: PermissionMode;
  limits: LimitsConfig;
  compaction: {
    autoCompact: boolean;
    pruneThresholdRatio: number;
    compactThresholdRatio: number;
    preserveRecentRatio: number;
    maxConsecutiveCompactions: number;
    /** Promote durable notes extracted at compaction into project memory (through the permission engine) */
    consolidateMemory: boolean;
  };
  permissions: {
    allow: string[];
    deny: string[];
    /** Tool names or globs (or "*") that always require explicit human approval. */
    requireApproval: string[];
    /** Milliseconds before an unanswered approval prompt fails closed (0 disables timeout). */
    approvalTimeoutMs: number;
  };
  bash: {
    defaultTimeoutMs: number;
    maxOutputBytes: number;
  };
  allowedDirs: string[];
  /** Confine bash writes to the workspace (seatbelt on macOS, bubblewrap on Linux). Global setting only. */
  sandbox: boolean;
  /** Commands run after a turn that edited files; "auto" detects them from the project. Global setting only. */
  verify: string[] | "auto" | false;
  ignoredProjectSettings: string[];
  sessionRetentionDays: number;
  /** Log one line per thread under `## Recent work` in the project memory after each turn that changed something. */
  recordProgress: boolean;
  hooks: HooksConfig;
  mcpServers: Record<string, McpServerConfig>;
}

export interface HookRule {
  matcher: string;
  command: string;
}

export interface HooksConfig {
  preToolUse: HookRule[];
  postToolUse: HookRule[];
  userPromptSubmit: HookRule[];
  stop: HookRule[];
}

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}
