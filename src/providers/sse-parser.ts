import type { StreamEvent } from "./types.ts";

interface RawSSEChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
}

/**
 * Stateful splitter for inline <think>...</think> reasoning tags emitted by some open-weight models.
 */
export class ThinkTagSplitter {
  private inThink = false;
  private buffer = "";

  push(chunk: string): StreamEvent[] {
    const events: StreamEvent[] = [];
    this.buffer += chunk;

    while (this.buffer.length > 0) {
      if (!this.inThink) {
        const openIdx = this.buffer.indexOf("<think>");
        if (openIdx === -1) {
          // Keep tail if it could be a partial "<think>" prefix
          const safeLen = this.safePrefixLength(this.buffer, "<think>");
          if (safeLen > 0) {
            events.push({ type: "text_delta", text: this.buffer.slice(0, safeLen) });
            this.buffer = this.buffer.slice(safeLen);
          }
          break;
        }
        if (openIdx > 0) {
          events.push({ type: "text_delta", text: this.buffer.slice(0, openIdx) });
        }
        this.buffer = this.buffer.slice(openIdx + "<think>".length);
        this.inThink = true;
      } else {
        const closeIdx = this.buffer.indexOf("</think>");
        if (closeIdx === -1) {
          const safeLen = this.safePrefixLength(this.buffer, "</think>");
          if (safeLen > 0) {
            events.push({ type: "thinking_delta", text: this.buffer.slice(0, safeLen) });
            this.buffer = this.buffer.slice(safeLen);
          }
          break;
        }
        if (closeIdx > 0) {
          events.push({ type: "thinking_delta", text: this.buffer.slice(0, closeIdx) });
        }
        this.buffer = this.buffer.slice(closeIdx + "</think>".length);
        this.inThink = false;
      }
    }

    return events;
  }

  flush(): StreamEvent[] {
    if (!this.buffer) return [];
    const text = this.buffer;
    this.buffer = "";
    return [{ type: this.inThink ? "thinking_delta" : "text_delta", text }];
  }

  private safePrefixLength(buf: string, tag: string): number {
    for (let len = Math.min(buf.length, tag.length - 1); len > 0; len--) {
      if (buf.endsWith(tag.slice(0, len))) {
        return buf.length - len;
      }
    }
    return buf.length;
  }
}

export async function* parseOpenAISSEStream(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const thinkSplitter = new ThinkTagSplitter();
  let lineBuffer = "";
  let finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "error" = "stop";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      lineBuffer += decoder.decode(value, { stream: true });

      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(":")) continue;
        if (!line.startsWith("data:")) continue;

        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          for (const ev of thinkSplitter.flush()) yield ev;
          yield { type: "done", finishReason };
          return;
        }

        let parsed: RawSSEChunk;
        try {
          parsed = JSON.parse(payload) as RawSSEChunk;
        } catch {
          continue; // Ignore malformed heartbeat chunks
        }

        if (parsed.usage && (parsed.usage.prompt_tokens !== undefined || parsed.usage.completion_tokens !== undefined)) {
          yield {
            type: "usage",
            usage: {
              promptTokens: parsed.usage.prompt_tokens ?? 0,
              completionTokens: parsed.usage.completion_tokens ?? 0,
              cachedTokens: parsed.usage.prompt_tokens_details?.cached_tokens,
            },
          };
        }

        const choice = parsed.choices?.[0];
        if (!choice) continue;

        const delta = choice.delta;
        if (delta) {
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (reasoning) {
            yield { type: "thinking_delta", text: reasoning };
          }

          if (delta.content) {
            for (const ev of thinkSplitter.push(delta.content)) {
              yield ev;
            }
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              yield {
                type: "tool_call_delta",
                index: tc.index ?? 0,
                id: tc.id,
                name: tc.function?.name,
                argumentsDelta: tc.function?.arguments ?? "",
              };
            }
          }
        }

        if (choice.finish_reason) {
          const fr = choice.finish_reason;
          if (fr === "tool_calls" || fr === "function_call") finishReason = "tool_calls";
          else if (fr === "length") finishReason = "length";
          else if (fr === "content_filter") finishReason = "content_filter";
          else finishReason = "stop";
        }
      }
    }

    for (const ev of thinkSplitter.flush()) yield ev;
    yield { type: "done", finishReason };
  } finally {
    reader.releaseLock();
  }
}
