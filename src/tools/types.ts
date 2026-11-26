import type { AgentConfig } from "../core/types.ts";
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
  signal: AbortSignal;
  onOutputDelta?: (chunk: string) => void;
}

export interface ToolDefinition {
  name: string;
  description: string;
  mutating: boolean;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolResult>;
}
