import { resolveApiKeys } from "../config/credentials.ts";
import type { ChatMessage } from "../core/types.ts";
import { toPromptMessages } from "./normalize/prompt-tools.ts";
import { parseRetryAfterMs } from "./openai-compat.ts";
import { inferModelSpec } from "./presets.ts";
import {
  ProviderHttpError,
  type ChatRequest,
  type LLMProvider,
  type ModelSpec,
  type ProviderConfig,
  type StreamEvent,
} from "./types.ts";

const ORIGIN = "https://api.puter.com";

export const PUTER_MODELS: Record<string, string> = {
  "gemini-2.5-flash": "google:google/gemini-2.5-flash",
  "gpt-4.1": "openai:openai/gpt-4.1",
  "gpt-4.1-mini": "openai:openai/gpt-4.1-mini",
  "gpt-4o-mini": "openai:openai/gpt-4o-mini",
  "mistral-large-2512": "mistralai:mistralai/mistral-large-2512",
  "codestral-2508": "mistralai:mistralai/codestral-2508",
  "glm-4.6": "z-ai:z-ai/glm-4.6",
  "glm-4.7": "z-ai:z-ai/glm-4.7",
  "kimi-k2.6": "moonshotai:moonshotai/kimi-k2.6",
  "qwen-plus": "alibaba:qwen/qwen-plus",
};

interface PuterLine {
  type?: string;
  text?: string;
  error?: unknown;
  usageDetails?: { fallbackModel?: unknown };
  finish_reason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

function flatten(messages: ChatMessage[], tooled: boolean, tools: ChatRequest["tools"]): Array<{ role: string; content: string }> {
  const prepared = tooled ? toPromptMessages(messages, tools ?? []) : messages;
  return prepared.map((m) => {
    if (m.role === "tool") return { role: "user", content: `<tool_result name="${m.toolName ?? "tool"}">\n${m.content}\n</tool_result>` };
    if (m.role === "assistant" && m.toolCalls?.length) {
      const calls = m.toolCalls.map((tc) => `<tool_call>{"name": ${JSON.stringify(tc.name)}, "arguments": ${tc.arguments || "{}"}}</tool_call>`);
      return { role: "assistant", content: [m.content, ...calls].filter(Boolean).join("\n") };
    }
    return { role: m.role, content: m.content };
  });
}

export class PuterProvider implements LLMProvider {
  readonly config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  async *streamChat(request: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    const wire = PUTER_MODELS[request.model];
    if (!wire) throw new ProviderHttpError(`[puter] Unsupported model "${request.model}"`, 404, "model not found");
    const key = resolveApiKeys(this.config.id, this.config.apiKeyEnv)[request.keyIndex ?? 0];
    if (!key) throw new ProviderHttpError(`Missing API key for provider "puter".`, 401, "missing_api_key");

    const tooled = Boolean(request.tools?.length);
    const res = await fetch(`${ORIGIN}/drivers/call`, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        interface: "puter-chat-completion",
        driver: "ai-chat",
        method: "complete",
        args: {
          model: wire,
          messages: flatten(request.messages, tooled, request.tools),
          stream: true,
          normalize: true,
          refusalFallback: false,
          max_tokens: request.maxTokens,
          temperature: request.temperature,
        },
      }),
      signal,
    });
    request.onHeaders?.(res.headers);

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ProviderHttpError(`[puter] HTTP ${res.status}: ${text.slice(0, 300)}`, res.status, text, parseRetryAfterMs(res.headers));
    }
    if (!res.body) throw new ProviderHttpError("[puter] Empty response body", 502, "empty_body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let sawText = false;
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buf += decoder.decode(value, { stream: !done });
        const lines = buf.split("\n");
        buf = done ? "" : lines.pop()!;
        if (buf.length > 2_000_000) throw new ProviderHttpError("[puter] Oversized stream frame", 502, "oversized");
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          const e = JSON.parse(line) as PuterLine;
          if (e.error || e.type === "error" || e.type === "refusal_fallback" || e.usageDetails?.fallbackModel) {
            throw new ProviderHttpError("[puter] Provider returned an error or substituted the model", 502, JSON.stringify(e).slice(0, 300));
          }
          if (e.type === "text" && e.text) {
            sawText = true;
            yield { type: "text_delta", text: e.text };
          } else if (e.type === "reasoning" && e.text) {
            yield { type: "thinking_delta", text: e.text };
          } else if (e.type === "usage" && sawText && !finished) {
            finished = true;
            yield { type: "usage", usage: { promptTokens: e.usage?.prompt_tokens ?? 0, completionTokens: e.usage?.completion_tokens ?? 0 } };
            yield { type: "done", finishReason: e.finish_reason === "length" ? "length" : "stop" };
          }
        }
        if (done) break;
      }
      if (!finished) throw new ProviderHttpError("[puter] Incomplete stream", 502, "incomplete");
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }

  async listModels(): Promise<ModelSpec[]> {
    return Object.keys(PUTER_MODELS).map((id) => inferModelSpec(this.config.id, id, this.config));
  }
}
