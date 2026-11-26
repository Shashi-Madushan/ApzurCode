import { DEFAULT_LIMITS } from "../config/limits.ts";
import type { EventBus } from "../core/events.ts";
import type { ProviderModelRef } from "../core/types.ts";
import { RateLimiter } from "./rate-limiter.ts";
import type { ProviderRegistry } from "./registry.ts";
import { ProviderHttpError, type ChatRequest, type StreamEvent } from "./types.ts";

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class ModelRouter {
  private registry: ProviderRegistry;
  private rateLimiter: RateLimiter;
  private events: EventBus;

  constructor(registry: ProviderRegistry, events: EventBus, rateLimiter = new RateLimiter()) {
    this.registry = registry;
    this.events = events;
    this.rateLimiter = rateLimiter;
  }

  getRateLimiter(): RateLimiter {
    return this.rateLimiter;
  }

  private buildCandidateChain(primary: ProviderModelRef, allowFallback: boolean): ProviderModelRef[] {
    const chain: ProviderModelRef[] = [primary];
    if (!allowFallback) return chain;

    for (const ref of this.registry.getFallbackChain()) {
      if (ref.providerId === primary.providerId && ref.modelId === primary.modelId) continue;
      const cfg = this.registry.getProviderConfig(ref.providerId);
      if (!cfg || cfg.enabled === false || !this.registry.isConfigured(cfg)) continue;
      chain.push(ref);
    }
    return chain;
  }

  async *streamWithFailover(
    primary: ProviderModelRef,
    request: Omit<ChatRequest, "model">,
    signal: AbortSignal,
    allowFallback = true
  ): AsyncGenerator<{ ref: ProviderModelRef; event: StreamEvent }> {
    const candidates = this.buildCandidateChain(primary, allowFallback);
    let lastError: unknown;

    for (let i = 0; i < candidates.length; i++) {
      const ref = candidates[i]!;
      const cfg = this.registry.getProviderConfig(ref.providerId);
      if (!cfg) continue;

      const limitStatus = this.rateLimiter.isRateLimited(ref.providerId, cfg.rateLimits);
      if (limitStatus.limited) {
        if (limitStatus.waitMs <= DEFAULT_LIMITS.router.localRateLimitInlineWaitMs) {
          await sleep(limitStatus.waitMs, signal);
        } else if (i < candidates.length - 1) {
          const next = candidates[i + 1]!;
          this.events.emit({
            type: "failover",
            from: `${ref.providerId}/${ref.modelId}`,
            to: `${next.providerId}/${next.modelId}`,
            reason: `local rate-limit cooldown (${Math.ceil(limitStatus.waitMs / 1000)}s)`,
          });
          continue;
        }
      }

      const client = this.registry.createClient(ref.providerId);
      let attempt = 0;
      const maxAttempts = DEFAULT_LIMITS.router.maxRetryAttempts;

      while (attempt < maxAttempts) {
        attempt++;
        try {
          this.rateLimiter.recordRequest(ref.providerId);
          for await (const event of client.streamChat({ ...request, model: ref.modelId }, signal)) {
            if (event.type === "usage") {
              this.rateLimiter.recordRequest(
                ref.providerId,
                event.usage.promptTokens + event.usage.completionTokens
              );
            }
            yield { ref, event };
          }
          return;
        } catch (err) {
          if (signal.aborted) throw err;
          lastError = err;

          if (err instanceof ProviderHttpError) {
            if (err.isContextOverflow) {
              throw err; // Let agent loop trigger emergency compaction
            }
            if (err.status === 429 || err.status === 503) {
              const maxInline = DEFAULT_LIMITS.router.maxInlineRetryWaitMs;
              const waitMs = err.retryAfterMs ?? Math.min(maxInline, 1000 * 2 ** attempt + Math.random() * 250);
              if (waitMs <= maxInline && attempt < maxAttempts) {
                this.events.emit({
                  type: "warning",
                  message: `${ref.providerId} returned HTTP ${err.status}; retrying in ${(waitMs / 1000).toFixed(1)}s...`,
                });
                await sleep(waitMs, signal);
                continue;
              }
              this.rateLimiter.markCooldown(ref.providerId, Math.max(waitMs, DEFAULT_LIMITS.router.defaultCooldownMs));
              if (i < candidates.length - 1) {
                const next = candidates[i + 1]!;
                this.events.emit({
                  type: "failover",
                  from: `${ref.providerId}/${ref.modelId}`,
                  to: `${next.providerId}/${next.modelId}`,
                  reason: `HTTP ${err.status}`,
                });
                break; // Try next candidate in fallbackChain
              }
            }
            if (err.status === 401 || err.status === 403) {
              if (i < candidates.length - 1) {
                const next = candidates[i + 1]!;
                this.events.emit({
                  type: "failover",
                  from: `${ref.providerId}/${ref.modelId}`,
                  to: `${next.providerId}/${next.modelId}`,
                  reason: `HTTP ${err.status} auth error`,
                });
                break;
              }
              throw err;
            }
          }

          if (i < candidates.length - 1) {
            const next = candidates[i + 1]!;
            this.events.emit({
              type: "failover",
              from: `${ref.providerId}/${ref.modelId}`,
              to: `${next.providerId}/${next.modelId}`,
              reason: (err as Error).message,
            });
            break;
          }
          throw err;
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error("All configured LLM providers failed.");
  }
}
