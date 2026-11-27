import type { EventBus } from "../core/events.ts";
import type { AgentConfig, ChatMessage, CompactionPayload, ProviderModelRef, TokenUsage } from "../core/types.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ModelRouter } from "../providers/router.ts";
import type { SessionStore } from "../session/store.ts";
import { reconstructActiveMessages } from "../session/tree.ts";
import type { CheckpointManager } from "../tools/checkpoints.ts";
import { ContextCompactor } from "./compactor.ts";
import { pruneMessagesDeterministically } from "./pruner.ts";
import { computeEffectiveWindow, estimateConversationTokens } from "./token-counter.ts";

export interface ContextStats {
  tokens: number;
  contextWindow: number;
  effectiveWindow: number;
  ratio: number;
  totalTokens: number;
}

export interface PrepareParams {
  systemPrompt: string;
  toolTokens: number;
  modelRef: ProviderModelRef;
  signal: AbortSignal;
  pinKey?: string;
}

export interface ContextManagerDeps {
  config: AgentConfig;
  events: EventBus;
  registry: ProviderRegistry;
  router: ModelRouter;
  store: SessionStore;
  checkpoints: CheckpointManager;
  /** Promotes durable notes extracted at compaction into project memory; returns a skip reason or null. */
  consolidator?: (notes: string[], signal: AbortSignal) => Promise<string | null>;
}

export class ContextManager {
  private deps: ContextManagerDeps;
  private compactor: ContextCompactor;
  private calibration = 1;
  private lastPromptTokens = 0;

  constructor(deps: ContextManagerDeps) {
    this.deps = deps;
    this.compactor = new ContextCompactor(deps.router, deps.events);
  }

  resetMetrics(): void {
    this.lastPromptTokens = 0;
    this.calibration = 1;
  }

  resetThrashingCounter(): void {
    this.compactor.resetThrashingCounter();
  }

  rawEstimate(systemPrompt: string, messages: ChatMessage[], toolTokens: number): number {
    return estimateConversationTokens(systemPrompt, messages, toolTokens);
  }

  private calibrated(raw: number): number {
    return Math.ceil(raw * this.calibration);
  }

  recordUsage(usage: TokenUsage, rawEstimateAtSend: number): void {
    this.lastPromptTokens = usage.promptTokens;
    if (rawEstimateAtSend > 0 && usage.promptTokens > 0) {
      this.calibration = Math.min(3, Math.max(0.5, usage.promptTokens / rawEstimateAtSend));
    }
  }

  getStats(systemPrompt: string, toolTokens: number, modelRef: ProviderModelRef, totalTokens: number, pinKey?: string): ContextStats {
    const spec = this.deps.router.specFor(modelRef, pinKey);
    const messages = reconstructActiveMessages(this.deps.store);
    const estimated = this.calibrated(this.rawEstimate(systemPrompt, messages, toolTokens));
    const tokens = Math.max(estimated, this.lastPromptTokens);
    const effectiveWindow = computeEffectiveWindow(spec.contextWindow, spec.maxOutputTokens);
    return { tokens, contextWindow: spec.contextWindow, effectiveWindow, ratio: Math.min(1, tokens / effectiveWindow), totalTokens };
  }

  async compact(
    params: PrepareParams & { reason: "auto" | "manual" | "overflow"; focus?: string; messages?: ChatMessage[] }
  ) {
    const { registry, store, config, checkpoints } = this.deps;
    const spec = this.deps.router.specFor(params.modelRef, params.pinKey);
    const defaultCompactionRef = registry.getCompactionRef();
    const hasAutoProvider = registry
      .getProviders()
      .some((p) => p.enabled !== false && !p.local && p.apiKeyRequired !== false && registry.isConfigured(p));
    const compactionRef =
      defaultCompactionRef.providerId === "auto" && params.modelRef.providerId !== "auto" && !hasAutoProvider
        ? params.modelRef
        : defaultCompactionRef;
    const compactionSpec = this.deps.router.specFor(compactionRef);
    const result = await this.compactor.compact({
      store,
      messages: params.messages ?? reconstructActiveMessages(store),
      systemPrompt: params.systemPrompt,
      toolTokens: params.toolTokens,
      compactionModelRef: compactionRef,
      compactionContextWindow: compactionSpec.contextWindow,
      contextWindow: spec.contextWindow,
      maxOutputTokens: spec.maxOutputTokens,
      config,
      checkpoints,
      reason: params.reason,
      focus: params.focus,
      signal: params.signal,
      consolidate: this.deps.consolidator ? (notes) => this.deps.consolidator!(notes, params.signal) : undefined,
    });
    if (result.payload) this.lastPromptTokens = result.payload.postTokens;
    if (result.compacted && params.pinKey) this.deps.router.markCacheBreak(params.pinKey, "full");
    return result;
  }

  async prepare(params: PrepareParams): Promise<{ messages: ChatMessage[]; compacted: boolean; error?: string }> {
    const { registry, store, config } = this.deps;
    const spec = this.deps.router.specFor(params.modelRef, params.pinKey);
    const effectiveWindow = computeEffectiveWindow(spec.contextWindow, spec.maxOutputTokens);

    let messages = reconstructActiveMessages(store);
    let estimated = this.calibrated(this.rawEstimate(params.systemPrompt, messages, params.toolTokens));

    if (estimated >= effectiveWindow * config.compaction.pruneThresholdRatio) {
      const c = config.limits.compaction;
      messages = pruneMessagesDeterministically(
        messages,
        c.prunerRecentProtectCount,
        c.prunerAgedOutputMaxChars,
        c.prunerAgedOutputKeepChars
      ).messages;
      estimated = this.calibrated(this.rawEstimate(params.systemPrompt, messages, params.toolTokens));
    }

    if (config.compaction.autoCompact && estimated >= effectiveWindow * config.compaction.compactThresholdRatio) {
      const res = await this.compact({ ...params, reason: "auto", messages });
      if (res.thrashingError) return { messages, compacted: false, error: res.thrashingError };
      if (res.compacted) return { messages: reconstructActiveMessages(store), compacted: true };
    }
    return { messages, compacted: false };
  }
}

export type { CompactionPayload };
