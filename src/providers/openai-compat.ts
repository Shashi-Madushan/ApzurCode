import { resolveApiKey } from "../config/credentials.ts";
import type { ChatMessage } from "../core/types.ts";
import { inferModelSpec } from "./presets.ts";
import { parseOpenAISSEStream } from "./sse-parser.ts";
import {
  ProviderHttpError,
  type ChatRequest,
  type LLMProvider,
  type ModelSpec,
  type ProviderConfig,
  type StreamEvent,
} from "./types.ts";

interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

function normalizeMessages(messages: ChatMessage[], strictAlternation = false): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments || "{}" },
        })),
      });
      continue;
    }

    if (msg.role === "tool") {
      out.push({
        role: "tool",
        content: msg.content,
        tool_call_id: msg.toolCallId,
        name: msg.toolName,
      });
      continue;
    }

    // Merge consecutive user messages if provider enforces strict role alternation
    const prev = out[out.length - 1];
    if (strictAlternation && msg.role === "user" && prev && prev.role === "user") {
      prev.content = `${prev.content ?? ""}\n\n${msg.content}`;
      continue;
    }

    out.push({
      role: msg.role,
      content: msg.content,
    });
  }

  return out;
}

function parseRetryAfterMs(headers: Headers): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (!Number.isNaN(secs) && secs >= 0) return Math.ceil(secs * 1000);
    const dateMs = Date.parse(retryAfter);
    if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  }
  const resetReq = headers.get("x-ratelimit-reset-requests");
  if (resetReq) {
    const match = resetReq.match(/(\d+(?:\.\d+)?)(ms|s|m)/);
    if (match) {
      const val = Number(match[1]);
      const unit = match[2];
      if (unit === "ms") return Math.ceil(val);
      if (unit === "s") return Math.ceil(val * 1000);
      if (unit === "m") return Math.ceil(val * 60_000);
    }
  }
  return undefined;
}

function joinUrl(base: string, path: string): string {
  const cleanBase = base.endsWith("/") ? base.slice(0, -1) : base;
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(this.config.extraHeaders ?? {}),
    };
    const apiKey = resolveApiKey(this.config.id, this.config.apiKeyEnv);
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    } else if (this.config.apiKeyRequired) {
      throw new ProviderHttpError(
        `Missing API key for provider "${this.config.id}". Set ${this.config.apiKeyEnv ?? "an API key"} or run /provider add.`,
        401,
        "missing_api_key"
      );
    }
    return headers;
  }

  async *streamChat(request: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const url = joinUrl(this.config.baseUrl, "/chat/completions");
    const maxTokensField = this.config.quirks?.maxTokensField ?? "max_tokens";

    const body: Record<string, unknown> = {
      model: request.model,
      messages: normalizeMessages(request.messages, this.config.quirks?.strictAlternation),
      stream: true,
    };

    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined) {
      body[maxTokensField] = request.maxTokens;
    }
    if (this.config.quirks?.includeStreamUsage) {
      body.stream_options = { include_usage: true };
    }
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = "auto";
    }

    const res = await fetch(url, {
      method: "POST",
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => "");
      const retryAfterMs = parseRetryAfterMs(res.headers);
      const isContextOverflow =
        res.status === 400 &&
        /(context_length_exceeded|maximum context length|too many tokens|token limit|exceeds.*context)/i.test(
          errorText
        );

      throw new ProviderHttpError(
        `[${this.config.id}] HTTP ${res.status}: ${errorText.slice(0, 300)}`,
        res.status,
        errorText,
        retryAfterMs,
        isContextOverflow
      );
    }

    if (!res.body) {
      throw new ProviderHttpError(`[${this.config.id}] Empty response body`, 502, "empty_body");
    }

    yield* parseOpenAISSEStream(res.body);
  }

  async listModels(signal?: AbortSignal): Promise<ModelSpec[]> {
    const url = joinUrl(this.config.baseUrl, "/models");
    const headers: Record<string, string> = { ...(this.config.extraHeaders ?? {}) };
    const apiKey = resolveApiKey(this.config.id, this.config.apiKeyEnv);
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    const res = await fetch(url, { method: "GET", headers, signal });
    if (!res.ok) {
      throw new ProviderHttpError(
        `[${this.config.id}] Failed to list models (HTTP ${res.status})`,
        res.status,
        await res.text().catch(() => "")
      );
    }

    const json = (await res.json()) as { data?: Array<{ id?: string; context_length?: number }> };
    const items = Array.isArray(json.data) ? json.data : [];
    return items
      .filter((item): item is { id: string; context_length?: number } => typeof item.id === "string")
      .map((item) => {
        const spec = inferModelSpec(this.config.id, item.id, this.config);
        if (typeof item.context_length === "number" && item.context_length > 0) {
          spec.contextWindow = item.context_length;
        }
        return spec;
      });
  }
}
