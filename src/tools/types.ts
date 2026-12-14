import type { EventBus } from "../core/events.ts";
import type { AgentConfig, PermissionMode } from "../core/types.ts";
import type { SharedMemory } from "../memory/shared-memory.ts";
import type { CheckpointManager } from "./checkpoints.ts";

export interface ToolResult {
  ok: boolean;
  output: string;
  diff?: string;
  modifiedFile?: string;
  metadata?: Record<string, unknown>;
}

export interface ToolExecutionContext {
  workspaceRoot: string;
  cwd: string;
  setCwd: (nextCwd: string) => void;
  config: AgentConfig;
  checkpoints: CheckpointManager;
  sessionNodeId: string;
  /** Id of the session (thread) this call belongs to; `recall` leaves it out of searches. */
  sessionId?: string;
  /** Current tool call id from the model response (used for approval events and hooks). */
  toolCallId?: string;
  /** Optional event bus for emitting approval lifecycle events. */
  events?: EventBus;
  signal: AbortSignal;
  onOutputDelta?: (chunk: string) => void;
  spawnSubAgent?: (req: SubAgentRequest) => Promise<SubAgentOutcome>;
  askUser?: (question: string) => Promise<string>;
  fileState?: Map<string, number>;
  agentName?: string;
  getPermissionMode?: () => PermissionMode;
  setPermissionMode?: (mode: PermissionMode) => void;
  /** Shared task board for the whole agent tree (absent in raw tool tests). */
  sharedMemory?: SharedMemory;
  /** Rendered checklist of this agent's todo_write state, kept across compactions. */
  todos?: { current: string };
  /** Workspace-relative folders the file-editing tools may write in; absent means unrestricted. */
  writeScope?: string[];
  /** When true, bash may only run commands the read-only policy accepts (no pipes, redirects or writes). */
  bashReadOnly?: boolean;
}

export interface SubAgentRequest {
  description: string;
  prompt: string;
  subagentType?: string;
  isolation?: "worktree";
  signal?: AbortSignal;
}

export interface SubAgentOutcome {
  ok: boolean;
  finalText: string;
  steps: number;
  totalTokens: number;
  aborted: boolean;
  error?: string;
  worktree?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  mutating: boolean;
  parameters: Record<string, unknown>;
  /** Optional per-tool timeout override (ms). */
  timeoutMs?: number;
  /** Skip registry-level timeout for tools that manage their own timeout or wait on user/subagent input. */
  skipRegistryTimeout?: boolean;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolResult>;
}
