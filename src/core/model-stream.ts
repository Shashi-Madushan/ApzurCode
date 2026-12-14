import { rescueToolCalls } from "../providers/normalize/tool-rescue.ts";
import type { ModelRouter, RouteOptions } from "../providers/router.ts";
import type { ChatRequest } from "../providers/types.ts";
import type { EventBus } from "./events.ts";
import type { ProviderModelRef, TokenUsage, ToolCall } from "./types.ts";

export interface StreamedResponse {
  assistantText: string;
  thinkingText: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  finishReason?: string;
}

export async function streamModelResponse(
  router: ModelRouter,
  events: EventBus,
  ref: ProviderModelRef,
  request: Omit<ChatRequest, "model">,
  signal: AbortSignal,
  route: RouteOptions = {}
): Promise<StreamedResponse> {
  let assistantText = "";
  let thinkingText = "";
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

  for await (const { event } of router.streamWithFailover(ref, request, signal, true, route)) {
    if (event.type === "route_reset") {
      assistantText = "";
      thinkingText = "";
      usage = undefined;
      finishReason = undefined;
      toolCallMap.clear();
      events.emit({ type: "stream_reset" });
    } else if (event.type === "thinking_delta") {
      thinkingText += event.text;
      events.emit({ type: "thinking_delta", text: event.text });
    } else if (event.type === "text_delta") {
      assistantText += event.text;
      events.emit({ type: "text_delta", text: event.text });
    } else if (event.type === "tool_call_delta") {
      const existing = toolCallMap.get(event.index) ?? {
        id: event.id || `call_${event.index}_${Date.now()}`,
        name: "",
        arguments: "",
      };
      if (event.id) existing.id = event.id;
      if (event.name && event.name !== existing.name) existing.name += event.name;
      if (event.argumentsDelta) existing.arguments += event.argumentsDelta;
      toolCallMap.set(event.index, existing);
    } else if (event.type === "usage") {
      usage = event.usage;
    } else if (event.type === "done") {
      finishReason = event.finishReason;
    }
  }

  let toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, tc]) => tc)
    .filter((tc) => Boolean(tc.name));

  if (toolCalls.length === 0 && request.tools?.length && assistantText) {
    const rescued = rescueToolCalls(assistantText, request.tools.map((t) => t.name));
    if (rescued) {
      toolCalls = rescued.calls;
      assistantText = rescued.text;
      finishReason = "tool_calls";
      events.emit({ type: "stream_reset" });
      if (assistantText) events.emit({ type: "text_delta", text: assistantText });
    }
  }

  return { assistantText, thinkingText, toolCalls, usage, finishReason };
}
