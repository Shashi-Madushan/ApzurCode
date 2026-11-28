import { resolveApiKeys } from "../config/credentials.ts";
import { estimateTextTokens } from "../context/token-counter.ts";
import type { ChatMessage } from "../core/types.ts";
import { sanitizeSchema } from "./normalize/schema.ts";
import { toPromptMessages } from "./normalize/prompt-tools.ts";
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

function normalizeMessages(messages: ChatMessage[], strictAlternation = false, emptyContent = false): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push({
        role: "assistant",
        content: msg.content || (emptyContent ? "" : null),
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

export function parseRetryAfterMs(headers: Headers): number | undefined {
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

interface JsonCompletion {
  choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export class OpenAICompatibleProvider implements LLMProvider {
  readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  private credentials(keyIndex: number): { apiKey?: string; accountId?: string } {
    const keys = resolveApiKeys(this.config.id, this.config.apiKeyEnv);
    let apiKey = keys[keyIndex] ?? (keyIndex === 0 ? keys[0] : undefined);
    if (!apiKey && this.config.anonymousKey) apiKey = this.config.anonymousKey;
    if (apiKey && this.config.keyFormat === "account_token") {
      const sep = apiKey.indexOf(":");
      if (sep === -1) {
        throw new ProviderHttpError(
          `Key for "${this.config.id}" must look like account_id:api_token.`,
          401,
          "bad_key_format"
        );
      }
      return { accountId: apiKey.slice(0, sep), apiKey: apiKey.slice(sep + 1) };
    }
    return { apiKey };
  }

  private baseUrl(accountId?: string): string {
    return accountId ? this.config.baseUrl.replace("{account_id}", accountId) : this.config.baseUrl;
  }

  private buildHeaders(apiKey: string | undefined): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(this.config.extraHeaders ?? {}),
    };
    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`;
    } else if (this.config.apiKeyRequired) {
      throw new ProviderHttpError(
        `Missing API key for provider "${this.config.id}". Set ${this.config.apiKeyEnv ?? "an API key"} or run /providers add.`,
        401,
        "missing_api_key"
      );
    }
    return headers;
  }

  async *streamChat(request: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const creds = this.credentials(request.keyIndex ?? 0);
    const url = joinUrl(this.baseUrl(creds.accountId), "/chat/completions");
    const quirks = this.config.quirks;
    const maxTokensField = this.config.quirks?.maxTokensField ?? "max_tokens";

    const promptMode = request.toolMode === "prompt" && Boolean(request.tools?.length);
    const sourceMessages = promptMode ? toPromptMessages(request.messages, request.tools!) : request.messages;
    const body: Record<string, unknown> = {
      model: request.model,
      messages: normalizeMessages(sourceMessages, quirks?.strictAlternation || promptMode, quirks?.nullContentAsEmpty),
      stream: !quirks?.noStream,
    };
    if (request.cacheKey && this.config.id === "openai") body.prompt_cache_key = request.cacheKey;

    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.maxTokens !== undefined || quirks?.minMaxTokens || quirks?.defaultMaxTokens) {
      const wanted = request.maxTokens ?? quirks?.defaultMaxTokens ?? 1024;
      body[maxTokensField] = Math.max(wanted, quirks?.minMaxTokens ?? 0);
    }
    if (quirks?.includeStreamUsage && !quirks.noStream) {
      body.stream_options = { include_usage: true };
    }
    if (request.tools && request.tools.length > 0 && !promptMode) {
      const dialect = request.schemaDialect ?? this.config.schemaDialect ?? "openai";
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: sanitizeSchema(t.parameters, dialect),
        },
      }));
      body.tool_choice = "auto";
    }

    const res = await fetch(url, {
      method: "POST",
      headers: this.buildHeaders(creds.apiKey),
      body: JSON.stringify(body),
      signal,
    });
    request.onHeaders?.(res.headers);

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

    if (quirks?.noStream) {
      yield* this.eventsFromJson((await res.json()) as JsonCompletion, request);
      return;
    }

    yield* parseOpenAISSEStream(res.body);
  }

  private *eventsFromJson(json: JsonCompletion, request: ChatRequest): Generator<StreamEvent> {
    const choice = json.choices?.[0];
    const msg = choice?.message;
    if (msg?.reasoning_content) yield { type: "thinking_delta", text: msg.reasoning_content };
    if (msg?.content) yield { type: "text_delta", text: msg.content };
    const prompt = json.usage?.prompt_tokens ?? request.messages.reduce((n, m) => n + estimateTextTokens(m.content), 0);
    const completion = json.usage?.completion_tokens ?? estimateTextTokens(msg?.content ?? "");
    yield { type: "usage", usage: { promptTokens: prompt, completionTokens: completion } };
    const finish = choice?.finish_reason;
    yield { type: "done", finishReason: finish === "length" ? "length" : "stop" };
  }

  async listModels(signal?: AbortSignal): Promise<ModelSpec[]> {
    const url = joinUrl(this.baseUrl(this.credentials(0).accountId), "/models");
    const headers: Record<string, string> = { ...(this.config.extraHeaders ?? {}) };
    const creds = this.credentials(0);
    if (creds.apiKey) headers["Authorization"] = `Bearer ${creds.apiKey}`;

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
