import type { ChatMessage, ProviderModelRef, TokenUsage } from "../core/types.ts";

export interface ProviderQuirks {
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  strictAlternation?: boolean;
  includeStreamUsage?: boolean;
}

export interface RateLimitConfig {
  rpm?: number;
  tpm?: number;
  rpd?: number;
}

export interface ProviderConfig {
  id: string;
  name: string;
  type: "openai-compatible";
  baseUrl: string;
  apiKeyEnv?: string;
  apiKeyRequired?: boolean;
  freeTier?: boolean;
  local?: boolean;
  enabled?: boolean;
  extraHeaders?: Record<string, string>;
  rateLimits?: RateLimitConfig;
  quirks?: ProviderQuirks;
}

export interface ModelSpec {
  id: string;
  providerId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsReasoning: boolean;
  supportsVision: boolean;
  isFreeTier: boolean;
  isLocal?: boolean;
  isFavorite?: boolean;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
}

export type StreamEvent =
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "error" };

export interface ProvidersFile {
  defaultPrimary: ProviderModelRef;
  defaultCompaction?: ProviderModelRef;
  fallbackChain: ProviderModelRef[];
  favorites: string[]; // "providerId/modelId"
  providers: ProviderConfig[];
  cachedModels?: Record<string, ModelSpec[]>;
}

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly isContextOverflow: boolean;
  readonly body: string;

  constructor(
    message: string,
    status: number,
    body: string,
    retryAfterMs?: number,
    isContextOverflow = false
  ) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
    this.isContextOverflow = isContextOverflow;
  }
}

export interface LLMProvider {
  readonly config: ProviderConfig;
  streamChat(request: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamEvent>;
  listModels(signal?: AbortSignal): Promise<ModelSpec[]>;
}
