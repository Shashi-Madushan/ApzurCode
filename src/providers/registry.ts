import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  deleteCredential,
  getCredentialSource,
  hasApiKey,
  saveCredential,
  type CredentialSource,
} from "../config/credentials.ts";
import { DEFAULT_LIMITS } from "../config/limits.ts";
import { ensureDir, getProvidersConfigPath } from "../config/paths.ts";
import type { ProviderModelRef } from "../core/types.ts";
import { OpenAICompatibleProvider } from "./openai-compat.ts";
import { BUILTIN_MODEL_CATALOG, BUILTIN_PROVIDER_PRESETS, inferModelSpec } from "./presets.ts";
import type { LLMProvider, ModelSpec, ProviderConfig, ProvidersFile } from "./types.ts";

export interface ProviderTestResult {
  ok: boolean;
  modelCount: number;
  latencyMs: number;
  error?: string;
}

function createDefaultProvidersFile(): ProvidersFile {
  return {
    defaultPrimary: { providerId: "gemini", modelId: "gemini-2.5-flash" },
    defaultCompaction: { providerId: "groq", modelId: "qwen/qwen3.8-27b" },
    fallbackChain: [
      { providerId: "gemini", modelId: "gemini-2.5-flash" },
      { providerId: "groq", modelId: "openai/gpt-oss-120b" },
      { providerId: "openrouter", modelId: "openrouter/free" },
      { providerId: "ollama", modelId: "qwen2.5-coder:14b" },
    ],
    favorites: ["gemini/gemini-2.5-flash", "groq/openai/gpt-oss-120b"],
    providers: BUILTIN_PROVIDER_PRESETS,
    cachedModels: {},
  };
}

export class ProviderRegistry {
  private data: ProvidersFile;

  constructor() {
    this.data = this.load();
  }

  private load(): ProvidersFile {
    const filePath = getProvidersConfigPath();
    if (!existsSync(filePath)) {
      return createDefaultProvidersFile();
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ProvidersFile>;
      const defaults = createDefaultProvidersFile();
      return {
        defaultPrimary: parsed.defaultPrimary ?? defaults.defaultPrimary,
        defaultCompaction: parsed.defaultCompaction ?? defaults.defaultCompaction,
        fallbackChain: parsed.fallbackChain ?? defaults.fallbackChain,
        favorites: parsed.favorites ?? defaults.favorites,
        providers: parsed.providers && parsed.providers.length > 0 ? parsed.providers : defaults.providers,
        cachedModels: parsed.cachedModels ?? {},
      };
    } catch {
      return createDefaultProvidersFile();
    }
  }

  save(): void {
    const filePath = getProvidersConfigPath();
    ensureDir(dirname(filePath));
    writeFileSync(filePath, JSON.stringify(this.data, null, 2) + "\n", "utf8");
  }

  getProviders(): ProviderConfig[] {
    return this.data.providers;
  }

  getProviderConfig(id: string): ProviderConfig | undefined {
    return this.data.providers.find((p) => p.id === id);
  }

  isBuiltinProvider(id: string): boolean {
    return BUILTIN_PROVIDER_PRESETS.some((p) => p.id === id);
  }

  createClient(providerId: string): LLMProvider {
    const cfg = this.getProviderConfig(providerId);
    if (!cfg) {
      throw new Error(`Unknown provider "${providerId}". Run /providers to manage configured providers.`);
    }
    return new OpenAICompatibleProvider(cfg);
  }

  addOrUpdateProvider(config: ProviderConfig, apiKey?: string): void {
    const idx = this.data.providers.findIndex((p) => p.id === config.id);
    if (idx >= 0) {
      this.data.providers[idx] = config;
    } else {
      this.data.providers.push(config);
    }
    if (apiKey) {
      saveCredential(config.id, apiKey);
    }
    this.save();
  }

  setProviderApiKey(providerId: string, apiKey: string): void {
    saveCredential(providerId, apiKey);
  }

  clearProviderCredential(providerId: string): void {
    deleteCredential(providerId);
  }

  getProviderCredentialSource(provider: ProviderConfig): CredentialSource {
    return getCredentialSource(provider.id, provider.apiKeyEnv);
  }

  setProviderEnabled(providerId: string, enabled: boolean): boolean {
    const cfg = this.getProviderConfig(providerId);
    if (!cfg) return false;
    cfg.enabled = enabled;
    this.save();
    return true;
  }

  removeProvider(providerId: string): boolean {
    const before = this.data.providers.length;
    this.data.providers = this.data.providers.filter((p) => p.id !== providerId);
    if (this.data.providers.length !== before) {
      deleteCredential(providerId);
      if (this.data.cachedModels) {
        delete this.data.cachedModels[providerId];
      }
      this.data.fallbackChain = this.data.fallbackChain.filter((r) => r.providerId !== providerId);
      this.save();
      return true;
    }
    return false;
  }

  getPrimaryRef(): ProviderModelRef {
    return this.data.defaultPrimary;
  }

  setPrimaryRef(ref: ProviderModelRef): void {
    this.data.defaultPrimary = ref;
    this.save();
  }

  getCompactionRef(): ProviderModelRef {
    return this.data.defaultCompaction ?? this.data.defaultPrimary;
  }

  setCompactionRef(ref: ProviderModelRef): void {
    this.data.defaultCompaction = ref;
    this.save();
  }

  getFallbackChain(): ProviderModelRef[] {
    return this.data.fallbackChain;
  }

  setFallbackChain(chain: ProviderModelRef[]): void {
    this.data.fallbackChain = chain;
    this.save();
  }

  addToFallbackChain(ref: ProviderModelRef): boolean {
    const exists = this.data.fallbackChain.some(
      (item) => item.providerId === ref.providerId && item.modelId === ref.modelId
    );
    if (exists) return false;
    this.data.fallbackChain.push(ref);
    this.save();
    return true;
  }

  removeFromFallbackChain(index: number): boolean {
    if (index < 0 || index >= this.data.fallbackChain.length) return false;
    this.data.fallbackChain.splice(index, 1);
    this.save();
    return true;
  }

  moveFallbackItem(index: number, delta: -1 | 1): number {
    const nextIdx = index + delta;
    if (index < 0 || index >= this.data.fallbackChain.length) return index;
    if (nextIdx < 0 || nextIdx >= this.data.fallbackChain.length) return index;
    const [item] = this.data.fallbackChain.splice(index, 1);
    this.data.fallbackChain.splice(nextIdx, 0, item!);
    this.save();
    return nextIdx;
  }

  toggleFavorite(providerId: string, modelId: string): boolean {
    const key = `${providerId}/${modelId}`;
    const idx = this.data.favorites.indexOf(key);
    if (idx >= 0) {
      this.data.favorites.splice(idx, 1);
      this.save();
      return false;
    }
    this.data.favorites.push(key);
    this.save();
    return true;
  }

  isConfigured(provider: ProviderConfig): boolean {
    if (!provider.apiKeyRequired) return true;
    return hasApiKey(provider.id, provider.apiKeyEnv);
  }

  getCachedModelCount(providerId: string): number {
    const discovered = this.data.cachedModels?.[providerId]?.length ?? 0;
    if (discovered > 0) return discovered;
    return BUILTIN_MODEL_CATALOG.filter((m) => m.providerId === providerId).length;
  }

  getModelSpec(providerId: string, modelId: string): ModelSpec {
    const cached = this.data.cachedModels?.[providerId]?.find((m) => m.id === modelId);
    if (cached) {
      return { ...cached, isFavorite: this.data.favorites.includes(`${providerId}/${modelId}`) };
    }
    const provider = this.getProviderConfig(providerId);
    const inferred = inferModelSpec(providerId, modelId, provider);
    inferred.isFavorite = this.data.favorites.includes(`${providerId}/${modelId}`);
    return inferred;
  }

  listAllModels(): ModelSpec[] {
    const seen = new Set<string>();
    const models: ModelSpec[] = [];

    for (const provider of this.data.providers) {
      if (provider.enabled === false) continue;

      const discovered = this.data.cachedModels?.[provider.id] ?? [];
      for (const m of discovered) {
        const key = `${provider.id}/${m.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          models.push({ ...m, isFavorite: this.data.favorites.includes(key) });
        }
      }

      for (const builtIn of BUILTIN_MODEL_CATALOG) {
        if (builtIn.providerId !== provider.id) continue;
        const key = `${provider.id}/${builtIn.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          models.push({ ...builtIn, isFavorite: this.data.favorites.includes(key) });
        }
      }
    }

    return models.sort((a, b) => {
      if (Boolean(a.isFavorite) !== Boolean(b.isFavorite)) return a.isFavorite ? -1 : 1;
      const aConf = this.isConfigured(this.getProviderConfig(a.providerId)!);
      const bConf = this.isConfigured(this.getProviderConfig(b.providerId)!);
      if (aConf !== bConf) return aConf ? -1 : 1;
      return `${a.providerId}/${a.id}`.localeCompare(`${b.providerId}/${b.id}`);
    });
  }

  async testProvider(providerId: string): Promise<ProviderTestResult> {
    const provider = this.getProviderConfig(providerId);
    if (!provider) {
      return { ok: false, modelCount: 0, latencyMs: 0, error: `Unknown provider "${providerId}".` };
    }
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_LIMITS.router.modelDiscoveryTimeoutMs);
    try {
      const client = new OpenAICompatibleProvider(provider);
      const models = await client.listModels(controller.signal);
      if (!this.data.cachedModels) this.data.cachedModels = {};
      this.data.cachedModels[provider.id] = models;
      this.save();
      return { ok: true, modelCount: models.length, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        modelCount: 0,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async refreshModels(providerId?: string): Promise<{ updated: number; errors: string[] }> {
    const targets = providerId
      ? this.data.providers.filter((p) => p.id === providerId)
      : this.data.providers.filter((p) => p.enabled !== false && this.isConfigured(p));

    let updated = 0;
    const errors: string[] = [];

    await Promise.all(
      targets.map(async (provider) => {
        const res = await this.testProvider(provider.id);
        if (res.ok) updated += res.modelCount;
        else if (res.error) errors.push(`${provider.id}: ${res.error}`);
      })
    );

    return { updated, errors };
  }
}
