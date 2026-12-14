import { reportProblem } from "./problems.ts";
import type { TokenUsage, ToolCall } from "./types.ts";

export type AgentEvent =
  | { type: "turn_start"; prompt: string }
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call_start"; toolCall: ToolCall }
  | { type: "approval_request"; toolCallId?: string; toolName: string; summary: string; ruleKey: string; agentName?: string }
  | {
      type: "approval_result";
      toolCallId?: string;
      toolName: string;
      summary: string;
      ruleKey: string;
      approved: boolean;
      decision: "once" | "session" | "deny" | "aborted" | "timeout";
      agentName?: string;
    }
  | { type: "tool_output_delta"; toolCallId: string; chunk: string }
  | { type: "tool_call_end"; toolCall: ToolCall; ok: boolean; output: string; diff?: string; durationMs: number }
  | { type: "usage"; usage: TokenUsage; contextTokens: number; contextWindow: number }
  | { type: "compaction_start"; reason: "auto" | "manual" | "overflow"; currentTokens: number }
  | { type: "compaction_end"; preTokens: number; postTokens: number; summary: string }
  | { type: "failover"; from: string; to: string; reason: string }
  | { type: "route"; target: string; switched: boolean; reason?: string }
  | { type: "stream_reset" }
  | { type: "info"; message: string }
  | { type: "warning"; message: string }
  | { type: "error"; message: string }
  | { type: "subagent_start"; id: string; name: string; subagentType: string; description: string }
  | { type: "subagent_progress"; id: string; name: string; message: string }
  | { type: "subagent_queued"; id: string; name: string }
  | { type: "subagent_end"; id: string; name: string; ok: boolean; aborted?: boolean; steps: number; totalTokens: number; report?: string; transcript?: string }
  | { type: "turn_end"; steps: number; aborted?: boolean };

export type EventListener = (event: AgentEvent) => void;

export class EventBus {
  private listeners = new Set<EventListener>();

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        reportProblem("events", `An event listener failed on "${event.type}"`, err);
      }
    }
  }
}
