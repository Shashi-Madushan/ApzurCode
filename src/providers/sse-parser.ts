import { ProviderHttpError, type StreamEvent } from "./types.ts";

interface RawSSEChunk {
  error?: { message?: string; code?: number | string; type?: string; status?: number } | string | null;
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

type RawToolCall = NonNullable<NonNullable<NonNullable<RawSSEChunk["choices"]>[number]["delta"]>["tool_calls"]>[number];

/**
 * Gives every tool call its own slot. Some providers leave `index` out, or send 0 for each of
 * several parallel calls; trusting it would join those calls into one.
 */
class ToolCallSlots {
  private slots: Array<{ key: number | undefined; id?: string; name: string; args: string }> = [];

  private find(tc: RawToolCall): number {
    for (let i = this.slots.length - 1; i >= 0; i--) {
      if (tc.id && this.slots[i]!.id === tc.id) return i;
    }
    for (let i = this.slots.length - 1; i >= 0; i--) {
      if (tc.index === undefined || tc.index === null || this.slots[i]!.key === tc.index) return i;
    }
    return -1;
  }

  private startsNewCall(slot: { id?: string; name: string; args: string }, tc: RawToolCall): boolean {
    if (!tc.function?.name || !slot.name) return false;
    let complete = slot.args.trim() === "";
    if (!complete) {
      try {
        JSON.parse(slot.args);
        complete = true;
      } catch {
        return false;
      }
    }
    if (tc.id) return slot.id !== undefined && slot.id !== tc.id;
    return tc.index == null && slot.args !== "" && Boolean(tc.function.arguments);
  }

  assign(tc: RawToolCall): number {
    let at = this.find(tc);
    if (at === -1 || this.startsNewCall(this.slots[at]!, tc)) {
      this.slots.push({ key: tc.index, name: "", args: "" });
      at = this.slots.length - 1;
    }
    const slot = this.slots[at]!;
    slot.id ??= tc.id;
    slot.name ||= tc.function?.name ?? "";
    slot.args += tc.function?.arguments ?? "";
    return at;
  }
}

function streamError(error: NonNullable<RawSSEChunk["error"]>): ProviderHttpError {
  const detail = typeof error === "string" ? { message: error } : error;
  const message = detail.message ?? JSON.stringify(error);
  const code = [detail.code, detail.status].map(Number).find((n) => n >= 400 && n <= 599);
  const overflow = /(context_length_exceeded|maximum context length|too many tokens|exceeds.*context)/i.test(JSON.stringify(error));
  return new ProviderHttpError(`Provider error during the reply: ${message.slice(0, 300)}`, code ?? (overflow ? 400 : 502), JSON.stringify(error), undefined, overflow);
}

export async function* parseOpenAISSEStream(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const thinkSplitter = new ThinkTagSplitter();
  let lineBuffer = "";
  let finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "error" = "stop";
  let sawFinish = false;
  let ended = false;
  const toolSlots = new ToolCallSlots();

  try {
    while (!ended) {
      const { value, done } = await reader.read();
      ended = done;
      lineBuffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      const lines = lineBuffer.split(/\r?\n/);
      // The last line may be incomplete, unless the stream is over.
      lineBuffer = done ? "" : (lines.pop() ?? "");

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
        if (parsed?.error) throw streamError(parsed.error);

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
                index: toolSlots.assign(tc),
                id: tc.id,
                name: tc.function?.name,
                argumentsDelta: tc.function?.arguments ?? "",
              };
            }
          }
        }

        if (choice.finish_reason) {
          sawFinish = true;
          const fr = choice.finish_reason;
          if (fr === "tool_calls" || fr === "function_call") finishReason = "tool_calls";
          else if (fr === "length") finishReason = "length";
          else if (fr === "content_filter") finishReason = "content_filter";
          else finishReason = "stop";
        }
      }
    }

    for (const ev of thinkSplitter.flush()) yield ev;
    // Neither a finish reason nor [DONE]: the connection was probably lost partway.
    yield { type: "done", finishReason: sawFinish ? finishReason : "incomplete" };
  } finally {
    reader.releaseLock();
  }
}
