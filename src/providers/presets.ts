import { CATALOG_MODELS, CATALOG_PROVIDERS, TEMPLATE_PROVIDERS } from "./catalog.ts";
import type { ModelSpec, ProviderConfig } from "./types.ts";

export const BUILTIN_PROVIDER_PRESETS: ProviderConfig[] = CATALOG_PROVIDERS;

export const EXTRA_PROVIDER_TEMPLATES: ProviderConfig[] = TEMPLATE_PROVIDERS;

export const BUILTIN_MODEL_CATALOG: ModelSpec[] = CATALOG_MODELS;

export function inferModelSpec(providerId: string, modelId: string, provider?: ProviderConfig): ModelSpec {
  const exact = BUILTIN_MODEL_CATALOG.find((m) => m.id === modelId && m.providerId === providerId);
  if (exact) return { ...exact };
  const sameId = BUILTIN_MODEL_CATALOG.find((m) => m.id.toLowerCase() === modelId.toLowerCase());
  if (sameId) return { ...sameId, providerId, limits: undefined };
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
    tier: provider?.local ? "small" : "medium",
    tools: "native",
  };
}
