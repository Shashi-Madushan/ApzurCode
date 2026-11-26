import type { ModelSpec, ProviderConfig } from "./types.ts";

function buildEndpoint(host: string, path: string, secure = true): string {
  const proto = secure ? "https" : "http";
  return `${proto}://${host}${path}`;
}

export const BUILTIN_PROVIDER_PRESETS: ProviderConfig[] = [
  {
    id: "gemini",
    name: "Google Gemini (AI Studio)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("generativelanguage.googleapis.com", "/v1beta/openai/"),
    apiKeyEnv: "GEMINI_API_KEY",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    quirks: { maxTokensField: "max_tokens", strictAlternation: true, includeStreamUsage: true },
  },
  {
    id: "groq",
    name: "Groq (Free LPU)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("api.groq.com", "/openai/v1"),
    apiKeyEnv: "GROQ_API_KEY",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    rateLimits: { rpm: 30, tpm: 8000, rpd: 1000 },
    quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    type: "openai-compatible",
    baseUrl: buildEndpoint("openrouter.ai", "/api/v1"),
    apiKeyEnv: "OPENROUTER_API_KEY",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    extraHeaders: { "X-Title": "Forge CLI" },
    rateLimits: { rpm: 20, rpd: 50 },
    quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
  },
  {
    id: "nvidia-nim",
    name: "NVIDIA NIM",
    type: "openai-compatible",
    baseUrl: buildEndpoint("integrate.api.nvidia.com", "/v1"),
    apiKeyEnv: "NVIDIA_API_KEY",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
  },
  {
    id: "cohere",
    name: "Cohere (OpenAI Compat)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("api.cohere.ai", "/compatibility/v1"),
    apiKeyEnv: "COHERE_API_KEY",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    rateLimits: { rpm: 20 },
    quirks: { maxTokensField: "max_tokens" },
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("localhost:11434", "/v1", false),
    apiKeyRequired: false,
    freeTier: true,
    local: true,
    enabled: true,
    quirks: { maxTokensField: "max_tokens" },
  },
  {
    id: "lmstudio",
    name: "LM Studio (Local)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("localhost:1234", "/v1", false),
    apiKeyRequired: false,
    freeTier: true,
    local: true,
    enabled: true,
    quirks: { maxTokensField: "max_tokens" },
  },
  {
    id: "vllm",
    name: "vLLM (Local / Self-Hosted)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("localhost:8000", "/v1", false),
    apiKeyRequired: false,
    freeTier: true,
    local: true,
    enabled: false,
    quirks: { maxTokensField: "max_tokens" },
  },
];

/**
 * Additional one-click OpenAI-compatible templates available in the TUI "Add Provider" wizard.
 */
export const EXTRA_PROVIDER_TEMPLATES: ProviderConfig[] = [
  {
    id: "cerebras",
    name: "Cerebras (Ultra-Fast Free Tier)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("api.cerebras.ai", "/v1"),
    apiKeyEnv: "CEREBRAS_API_KEY",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    rateLimits: { rpm: 30, tpm: 60000 },
    quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
  },
  {
    id: "mistral",
    name: "Mistral AI (Free Experiment Tier)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("api.mistral.ai", "/v1"),
    apiKeyEnv: "MISTRAL_API_KEY",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    rateLimits: { rpm: 15 },
    quirks: { maxTokensField: "max_tokens" },
  },
  {
    id: "github-models",
    name: "GitHub Models (Free Tier)",
    type: "openai-compatible",
    baseUrl: buildEndpoint("models.inference.ai.azure.com", ""),
    apiKeyEnv: "GITHUB_TOKEN",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    quirks: { maxTokensField: "max_tokens" },
  },
  {
    id: "together",
    name: "Together AI",
    type: "openai-compatible",
    baseUrl: buildEndpoint("api.together.xyz", "/v1"),
    apiKeyEnv: "TOGETHER_API_KEY",
    apiKeyRequired: true,
    freeTier: false,
    enabled: true,
    quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
  },
  {
    id: "deepseek",
    name: "DeepSeek API",
    type: "openai-compatible",
    baseUrl: buildEndpoint("api.deepseek.com", "/v1"),
    apiKeyEnv: "DEEPSEEK_API_KEY",
    apiKeyRequired: true,
    freeTier: false,
    enabled: true,
    quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
  },
  {
    id: "cloudflare",
    name: "Cloudflare Workers AI (replace {account_id})",
    type: "openai-compatible",
    baseUrl: buildEndpoint("api.cloudflare.com", "/client/v4/accounts/{account_id}/ai/v1"),
    apiKeyEnv: "CLOUDFLARE_API_TOKEN",
    apiKeyRequired: true,
    freeTier: true,
    enabled: true,
    quirks: { maxTokensField: "max_tokens" },
  },
];

export const BUILTIN_MODEL_CATALOG: ModelSpec[] = [
  {
    id: "gemini-2.5-flash",
    providerId: "gemini",
    displayName: "Gemini 2.5 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsReasoning: true,
    supportsVision: true,
    isFreeTier: true,
  },
  {
    id: "gemini-2.5-flash-lite",
    providerId: "gemini",
    displayName: "Gemini 2.5 Flash-Lite",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsReasoning: false,
    supportsVision: true,
    isFreeTier: true,
  },
  {
    id: "openai/gpt-oss-120b",
    providerId: "groq",
    displayName: "GPT-OSS 120B (Groq)",
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsReasoning: true,
    supportsVision: false,
    isFreeTier: true,
  },
  {
    id: "qwen/qwen3.8-27b",
    providerId: "groq",
    displayName: "Qwen 3.8 27B (Groq)",
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsReasoning: true,
    supportsVision: true,
    isFreeTier: true,
  },
  {
    id: "llama-3.3-70b-versatile",
    providerId: "groq",
    displayName: "Llama 3.3 70B Versatile (Groq)",
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsReasoning: false,
    supportsVision: false,
    isFreeTier: true,
  },
  {
    id: "openrouter/free",
    providerId: "openrouter",
    displayName: "OpenRouter Free Auto-Router",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsReasoning: false,
    supportsVision: false,
    isFreeTier: true,
  },
  {
    id: "google/gemma-4-31b-it:free",
    providerId: "openrouter",
    displayName: "Gemma 4 31B (Free)",
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsReasoning: false,
    supportsVision: true,
    isFreeTier: true,
  },
  {
    id: "nvidia/nemotron-3-ultra-550b-a55b",
    providerId: "nvidia-nim",
    displayName: "Nemotron 3 Ultra 550B (NIM)",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsReasoning: true,
    supportsVision: false,
    isFreeTier: true,
  },
  {
    id: "qwen2.5-coder:14b",
    providerId: "ollama",
    displayName: "Qwen 2.5 Coder 14B (Local)",
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsReasoning: false,
    supportsVision: false,
    isFreeTier: true,
    isLocal: true,
  },
];

export function inferModelSpec(providerId: string, modelId: string, provider?: ProviderConfig): ModelSpec {
  const known = BUILTIN_MODEL_CATALOG.find(
    (m) => m.id === modelId && (m.providerId === providerId || m.id.toLowerCase() === modelId.toLowerCase())
  );
  if (known) {
    return { ...known, providerId };
  }
  const lower = modelId.toLowerCase();
  const isFree = Boolean(provider?.freeTier || provider?.local || lower.endsWith(":free"));
  const isReasoning = /(reason|r1|think|o1|o3|o4|qwq|glm-4\.7|deepseek-r)/i.test(lower);
  const contextWindow = lower.includes("gemini")
    ? 1_000_000
    : lower.includes("qwen3") || lower.includes("gemma-4")
      ? 262_144
      : 128_000;

  return {
    id: modelId,
    providerId,
    displayName: modelId,
    contextWindow,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsReasoning: isReasoning,
    supportsVision: /(vision|vl|gemini|gpt-4o|claude-3|gemma-4)/i.test(lower),
    isFreeTier: isFree,
    isLocal: provider?.local,
  };
}
