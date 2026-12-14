import type { ChatMessage, ProviderModelRef, TokenUsage } from "../core/types.ts";

export interface ProviderQuirks {
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  strictAlternation?: boolean;
  includeStreamUsage?: boolean;
  nullContentAsEmpty?: boolean;
  noStream?: boolean;
  minMaxTokens?: number;
  defaultMaxTokens?: number;
}

export interface RateLimitConfig {
  rpm?: number;
  tpm?: number;
  rpd?: number;
  tpd?: number;
}

export type ModelTier = "frontier" | "large" | "medium" | "small";
export type ToolMode = "native" | "prompt";
export type SchemaDialect = "openai" | "gemini" | "minimal";

export interface ProviderConfig {
  id: string;
  name: string;
  type: "openai-compatible" | "puter";
  baseUrl: string;
  apiKeyEnv?: string;
  apiKeyRequired?: boolean;
  freeTier?: boolean;
  local?: boolean;
  enabled?: boolean;
  extraHeaders?: Record<string, string>;
  rateLimits?: RateLimitConfig;
  rateLimitsCustom?: boolean;
  quirks?: ProviderQuirks;
  signupUrl?: string;
  tosNote?: string;
  maxConcurrentPerKey?: number;
  schemaDialect?: SchemaDialect;
  anonymousKey?: string;
  keyFormat?: "account_token";
  timeoutMs?: number;
  community?: boolean;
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
  family?: string;
  tier?: ModelTier;
  fast?: boolean;
  limits?: RateLimitConfig;
  tools?: "native" | "prompt" | "none";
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
  toolMode?: ToolMode;
  schemaDialect?: SchemaDialect;
  keyIndex?: number;
  cacheKey?: string;
  onHeaders?: (headers: Headers) => void;
}

export type StreamEvent =
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: "usage"; usage: TokenUsage }
  | { type: "route_reset" }
  | { type: "done"; finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "error" | "incomplete" };

export interface ProvidersFile {
  defaultPrimary: ProviderModelRef;
  defaultCompaction?: ProviderModelRef;
  fallbackChain: ProviderModelRef[];
  favorites: string[]; // "providerId/modelId"
  pools?: Record<string, ProviderModelRef[]>;
  knownBuiltins?: string[];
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
