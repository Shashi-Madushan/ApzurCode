import { DEFAULT_LIMITS } from "../config/limits.ts";
import { estimateMessageTokens, estimateToolSchemaTokens } from "../context/token-counter.ts";
import type { EventBus } from "../core/events.ts";
import type { ProviderModelRef } from "../core/types.ts";
import { classifyError, EmptyCompletionError, IncompleteStreamError, RouteExhaustedError, type AttemptRecord } from "./health.ts";
import { Ledger, targetId, type RouteTarget } from "./ledger.ts";
import { rescueToolCalls } from "./normalize/tool-rescue.ts";
import { isAutoRef, RoutePlanner, type Candidate, type RouteNeeds } from "./planner.ts";
import type { ProviderRegistry } from "./registry.ts";
import {
  ProviderHttpError,
  type ChatRequest,
  type ModelSpec,
  type SchemaDialect,
  type StreamEvent,
  type ToolMode,
} from "./types.ts";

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

export interface RouteOptions {
  pinKey?: string;
  cacheBreak?: "full" | "low";
}

export interface RouteStatusRow {
  id: string;
  provider: string;
  model: string;
  key: number;
  tier: string;
  toolMode: ToolMode;
  state: "ready" | "cooldown" | "blocked";
  detail: string;
  headroom: number | null;
  cacheHit: number | null;
  dayRequests: number;
  dayTokens: number;
  pinnedBy: string[];
}

function formatWait(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.ceil(s / 60);
  return m < 120 ? `${m}m` : `${Math.round(m / 60)}h`;
}

export class ModelRouter {
  private registry: ProviderRegistry;
  private events: EventBus;
  private ledger: Ledger;
  private planner: RoutePlanner;
  private pendingBreaks = new Map<string, "full" | "low">();
  private trace: AttemptRecord[] = [];
  /** Routes whose streams end without a finish reason or [DONE] even on a retry. */
  private neverSignalsEnd = new Set<string>();
  private servedBy = new Map<string, string>();
  private cacheStats = new Map<string, { prompt: number; cached: number }>();

  constructor(registry: ProviderRegistry, events: EventBus, ledger = new Ledger()) {
    this.registry = registry;
    this.events = events;
    this.ledger = ledger;
    this.planner = new RoutePlanner(registry, ledger);
  }

  getLedger(): Ledger {
    return this.ledger;
  }

  getPlanner(): RoutePlanner {
    return this.planner;
  }

  getTrace(): AttemptRecord[] {
    return this.trace;
  }

  resetTrace(): void {
    this.trace = [];
  }

  clearPin(pinKey: string): void {
    this.planner.clearPin(pinKey);
    this.servedBy.delete(pinKey);
  }

  markCacheBreak(pinKey: string, kind: "full" | "low" = "full"): void {
    if (this.pendingBreaks.get(pinKey) !== "full") this.pendingBreaks.set(pinKey, kind);
  }

  getPinned(pinKey: string): RouteTarget | undefined {
    return this.planner.getPin(pinKey);
  }

  specFor(ref: ProviderModelRef, pinKey?: string): ModelSpec {
    if (!isAutoRef(ref)) return this.registry.getModelSpec(ref.providerId, ref.modelId);
    const pin = pinKey ? this.planner.getPin(pinKey) : undefined;
    if (pin) return this.registry.getModelSpec(pin.providerId, pin.modelId);
    return this.planner.describe(ref) ?? this.registry.getModelSpec(ref.providerId, ref.modelId);
  }

  private estimate(request: Omit<ChatRequest, "model">): RouteNeeds {
    let tokens = 0;
    for (const m of request.messages) tokens += estimateMessageTokens(m);
    if (request.tools?.length) tokens += estimateToolSchemaTokens(request.tools);
    return { estTokens: Math.ceil(tokens * 1.1), maxOutput: request.maxTokens ?? 4096, tools: Boolean(request.tools?.length) };
  }

  private record(rec: AttemptRecord): void {
    this.trace.push(rec);
    if (this.trace.length > 200) this.trace.splice(0, this.trace.length - 200);
  }

  private noRouteError(ref: ProviderModelRef, skipped: Array<{ target: string; reason: string }>): Error {
    const windowSkips = skipped.filter((s) => /context window/.test(s.reason));
    if (windowSkips.length > 0 && windowSkips.length === skipped.length) {
      return new ProviderHttpError(
        `Prompt does not fit any configured model's context window (${windowSkips.map((s) => s.target).join(", ")}).`,
        400,
        "context_length_exceeded",
        undefined,
        true
      );
    }
    if (skipped.length > 0) {
      return new Error(`No eligible route for this request: ${skipped.map((s) => `${s.target} (${s.reason})`).join("; ")}`);
    }
    if (isAutoRef(ref)) {
      return new Error(
        "No usable providers for auto routing. Add an API key (for example GEMINI_API_KEY or GROQ_API_KEY, comma-separate several keys) or run /providers."
      );
    }
    return new Error(`Provider "${ref.providerId}" is not configured. Add an API key or run /providers.`);
  }

  async *streamWithFailover(
    primary: ProviderModelRef,
    request: Omit<ChatRequest, "model">,
    signal: AbortSignal,
    allowFallback = true,
    opts: RouteOptions = {}
  ): AsyncGenerator<{ ref: ProviderModelRef; event: StreamEvent }> {
    const limits = DEFAULT_LIMITS.router;
    const started = Date.now();
    const needs = this.estimate(request);
    const cacheBreak = opts.cacheBreak ?? (opts.pinKey ? this.pendingBreaks.get(opts.pinKey) : undefined);
    if (opts.pinKey) this.pendingBreaks.delete(opts.pinKey);

    let plan = this.planner.plan(primary, needs, { pinKey: opts.pinKey, allowFallback, cacheBreak });
    if (plan.candidates.length === 0) throw this.noRouteError(primary, plan.skipped);

    const attempts: AttemptRecord[] = [];
    let failedFrom: { target: string; reason: string } | null = null;
    let needReset = false;
    let hops = 0;
    let lastError: unknown;
    let soonest = Infinity;

    for (let round = 0; round < 2; round++) {
      let madeAttempt = false;
      for (const [candIdx, c] of plan.candidates.entries()) {
        if (attempts.filter((a) => a.outcome !== "skipped").length >= limits.maxRouteAttempts) break;
        if (hops >= 1 && Date.now() - started > limits.failoverBudgetMs) break;
        const id = targetId(c.target);
        const avail = this.ledger.check(c.target, c.limits, needs.estTokens);
        if (!avail.ok) {
          soonest = Math.min(soonest, avail.waitMs);
          const rec: AttemptRecord = { target: id, outcome: "skipped", reason: avail.reason, startMs: Date.now() - started, durationMs: 0 };
          if (!attempts.some((a) => a.target === id && a.outcome === "skipped")) {
            attempts.push(rec);
            this.record(rec);
          }
          continue;
        }

        madeAttempt = true;
        if (failedFrom) {
          this.events.emit({ type: "failover", from: failedFrom.target, to: id, reason: failedFrom.reason });
          failedFrom = null;
        }

        let dialect: SchemaDialect | undefined;
        let toolMode: ToolMode = c.toolMode;
        let schemaRetried = false;
        let incompleteRetried = false;
        let attempt = 0;
        let moveOn = false;

        while (!moveOn) {
          attempt++;
          const attemptStart = Date.now();
          const lease = this.ledger.acquire(c.target, needs.estTokens);
          const ctl = new AbortController();
          const onParentAbort = () => ctl.abort();
          signal.addEventListener("abort", onParentAbort, { once: true });
          let timedOut = false;
          let stalled = false;
          const firstByteMs = c.provider.timeoutMs ?? limits.firstByteTimeoutMs;
          let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
            timedOut = true;
            ctl.abort();
          }, firstByteMs);
          const armIdle = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
              stalled = true;
              ctl.abort();
            }, limits.streamIdleTimeoutMs);
          };
          let usageTokens = 0;
          let contentSeen = false;
          let finish: string | undefined;

          try {
            const client = this.registry.createClient(c.target.providerId);
            const req: ChatRequest = {
              ...request,
              model: c.target.modelId,
              toolMode,
              schemaDialect: dialect ?? c.provider.schemaDialect,
              keyIndex: c.target.keyIndex,
              cacheKey: opts.pinKey,
              onHeaders: (h) => this.ledger.applyHeaders(c.target, h),
            };
            let first = true;
            for await (const event of client.streamChat(req, ctl.signal)) {
              armIdle();
              if (first) {
                first = false;
                if (needReset) {
                  needReset = false;
                  yield { ref: c.target, event: { type: "route_reset" } };
                }
              }
              if (event.type === "usage") {
                usageTokens = event.usage.promptTokens + event.usage.completionTokens;
                const stat = this.cacheStats.get(id) ?? { prompt: 0, cached: 0 };
                stat.prompt += event.usage.promptTokens;
                stat.cached += event.usage.cachedTokens ?? 0;
                this.cacheStats.set(id, stat);
              }
              if (event.type === "done") finish = event.finishReason;
              if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "tool_call_delta") contentSeen = true;
              yield { ref: c.target, event };
            }
            if (timer) clearTimeout(timer);

            if (finish !== "incomplete") this.neverSignalsEnd.delete(id);
            else if (!this.neverSignalsEnd.has(id)) {
              if (!incompleteRetried) throw new IncompleteStreamError();
              // Twice in a row: this server probably never sends an end marker, so stop retrying it.
              this.neverSignalsEnd.add(id);
              this.events.emit({ type: "warning", message: `${id} ended its reply without a finish signal; the answer may be cut off.` });
            }

            if (!contentSeen && finish !== "length") {
              const more = plan.candidates.slice(candIdx + 1).some((x) => this.ledger.check(x.target, x.limits, needs.estTokens).ok);
              if (more) throw new EmptyCompletionError();
            }

            this.ledger.release(lease, usageTokens || undefined);
            const rec: AttemptRecord = { target: id, outcome: "ok", startMs: attemptStart - started, durationMs: Date.now() - attemptStart };
            attempts.push(rec);
            this.record(rec);
            this.afterServed(c, opts.pinKey, plan.pin);
            return;
          } catch (err) {
            if (timer) clearTimeout(timer);
            this.ledger.release(lease, usageTokens || undefined);
            if (signal.aborted) throw err;
            const effective = stalled
              ? new Error(`stream from ${id} stalled: nothing received for ${Math.round(limits.streamIdleTimeoutMs / 1000)}s`)
              : timedOut
                ? new Error(`no response within ${Math.round((c.provider.timeoutMs ?? limits.firstByteTimeoutMs) / 1000)}s from ${id}`)
                : err;
            lastError = effective;
            if (contentSeen) needReset = true;
            const cls = classifyError(effective);
            if (cls.limit) this.ledger.learnLimit(c.target, cls.limit.kind, cls.limit.value);
            const rec: AttemptRecord = { target: id, outcome: "failed", reason: `${cls.kind}: ${cls.message.slice(0, 160)}`, startMs: attemptStart - started, durationMs: Date.now() - attemptStart };
            attempts.push(rec);
            this.record(rec);

            if (effective instanceof IncompleteStreamError) {
              incompleteRetried = true;
              this.events.emit({ type: "warning", message: `${id}: the reply was cut off; asking again.` });
              continue;
            }

            const local = Boolean(c.provider.local);
            const accountWide = Boolean(c.provider.rateLimits && Object.keys(c.provider.rateLimits).length > 0);
            const knownLimits = Boolean(c.spec.limits || accountWide);
            const inlineWait = cls.retryAfterMs ?? Math.min(limits.maxInlineRetryWaitMs, 1000 * 2 ** attempt);
            const canRetryInline =
              !contentSeen && attempt < limits.maxRetryAttempts && inlineWait <= limits.maxInlineRetryWaitMs;

            if (cls.kind === "overflow") throw err;
            if (cls.kind === "abort") throw err;

            if (cls.kind === "schema" && request.tools?.length && !contentSeen) {
              if (!schemaRetried) {
                schemaRetried = true;
                dialect = "minimal";
                this.events.emit({ type: "warning", message: `${id} rejected the tool schema; retrying with a simplified schema.` });
                continue;
              }
              if (toolMode === "native") {
                toolMode = "prompt";
                this.ledger.setToolMode(c.target.providerId, c.target.modelId, "prompt");
                this.events.emit({ type: "warning", message: `${id} cannot take native tools; switching to text tool protocol.` });
                continue;
              }
            }

            if ((cls.kind === "minute" || cls.kind === "rate" || cls.kind === "transient") && canRetryInline) {
              this.events.emit({
                type: "warning",
                message: `${id}: ${cls.kind === "transient" ? "transient error" : "rate limited"}; retrying in ${(inlineWait / 1000).toFixed(1)}s...`,
              });
              await sleep(inlineWait, signal);
              continue;
            }

            switch (cls.kind) {
              case "minute":
              case "daily":
              case "rate":
                this.ledger.penalize(c.target, cls.kind, { retryAfterMs: cls.retryAfterMs, local, knownLimits, accountWide, reason: cls.message.slice(0, 120) });
                break;
              case "auth":
                this.events.emit({ type: "warning", message: `${c.target.providerId} key #${c.target.keyIndex + 1} was rejected (${cls.message.slice(0, 100)}).` });
                this.ledger.penalize(c.target, "auth", { reason: "key rejected" });
                break;
              case "credit":
              case "tier":
                this.ledger.penalize(c.target, cls.kind, { reason: cls.message.slice(0, 120) });
                break;
              case "transient":
              case "empty":
                this.ledger.penalize(c.target, cls.kind, { local, reason: cls.message.slice(0, 120) });
                break;
              default:
                break;
            }
            failedFrom = { target: id, reason: `${cls.kind}${cls.retryAfterMs ? ` (${formatWait(cls.retryAfterMs)})` : ""}` };
            hops++;
            moveOn = true;
          } finally {
            signal.removeEventListener("abort", onParentAbort);
          }
        }
      }

      if (!madeAttempt && round === 0 && soonest <= limits.localRateLimitInlineWaitMs) {
        await sleep(soonest, signal);
        soonest = Infinity;
        plan = this.planner.plan(primary, needs, { pinKey: opts.pinKey, allowFallback });
        continue;
      }
      break;
    }

    const failures = attempts.filter((a) => a.outcome === "failed");
    if (failures.length === 1 && lastError instanceof ProviderHttpError) throw lastError;
    const blocked = attempts.filter((a) => a.outcome === "skipped");
    const parts = [
      ...failures.slice(-3).map((a) => `${a.target}: ${a.reason}`),
      ...blocked.slice(0, 4).map((a) => `${a.target}: ${a.reason}`),
    ];
    const wait = Number.isFinite(soonest) ? ` Earliest recovery in ${formatWait(soonest)}.` : "";
    throw new RouteExhaustedError(`All routes are unavailable. ${parts.join(" | ")}.${wait}`, attempts, Number.isFinite(soonest) ? soonest : undefined);
  }

  private afterServed(c: Candidate, pinKey: string | undefined, prevPin: RouteTarget | undefined): void {
    if (!pinKey) return;
    const id = targetId(c.target);
    const previous = this.servedBy.get(pinKey);
    this.planner.setPin(pinKey, c.target);
    this.servedBy.set(pinKey, id);
    if (previous !== id) {
      this.events.emit({
        type: "route",
        target: id,
        switched: Boolean(previous),
        reason: previous ? (prevPin ? "pinned route unavailable" : "rebalanced") : undefined,
      });
    }
  }

  status(): RouteStatusRow[] {
    const needs: RouteNeeds = { estTokens: 0, maxOutput: 0, tools: false };
    const pinned = new Map<string, string[]>();
    for (const [pinKey, id] of this.servedBy) pinned.set(id, [...(pinned.get(id) ?? []), pinKey]);
    const rows: RouteStatusRow[] = [];
    const seen = new Set<string>();
    for (const poolRef of [{ providerId: "auto", modelId: "auto" }, { providerId: "auto", modelId: "long" }, { providerId: "auto", modelId: "fast" }]) {
      for (const c of this.planner.plan(poolRef, needs).candidates) {
        const id = targetId(c.target);
        if (seen.has(id)) continue;
        seen.add(id);
        const avail = this.ledger.check(c.target, c.limits, 0);
        const usage = this.ledger.getUsage(c.target);
        rows.push({
          id,
          provider: c.target.providerId,
          model: c.target.modelId,
          key: c.target.keyIndex + 1,
          tier: c.spec.tier ?? "medium",
          toolMode: c.toolMode,
          state: avail.ok ? "ready" : avail.kind === "cooldown" ? "cooldown" : "blocked",
          detail: avail.ok ? "" : `${avail.reason} (${formatWait(avail.waitMs)})`,
          headroom: this.ledger.headroom(c.target, c.limits),
          cacheHit: (() => {
            const st = this.cacheStats.get(id);
            return st && st.prompt > 0 ? st.cached / st.prompt : null;
          })(),
          dayRequests: usage.dayReq,
          dayTokens: usage.dayTok,
          pinnedBy: pinned.get(id) ?? [],
        });
      }
    }
    return rows;
  }

  async probeTools(providerId: string, modelId: string, keyIndex: number, signal: AbortSignal): Promise<"native" | "prompt" | "none"> {
    const client = this.registry.createClient(providerId);
    const cfg = this.registry.getProviderConfig(providerId);
    const tools = [
      {
        name: "ping",
        description: "Report a number back to the caller.",
        parameters: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
      },
    ];
    const messages = [
      { role: "system" as const, content: "You are a test harness. Always answer by calling the provided tool." },
      { role: "user" as const, content: 'Call the tool "ping" with x=1. Do not reply in text.' },
    ];
    const run = async (toolMode: ToolMode): Promise<{ native: boolean; text: string }> => {
      let native = false;
      let text = "";
      for await (const ev of client.streamChat(
        { model: modelId, messages, tools, maxTokens: 300, toolMode, keyIndex, schemaDialect: cfg?.schemaDialect },
        signal
      )) {
        if (ev.type === "tool_call_delta" && ev.name === "ping") native = true;
        if (ev.type === "text_delta") text += ev.text;
      }
      return { native, text };
    };

    let mode: "native" | "prompt" | "none" = "none";
    try {
      const nativeRun = await run("native");
      if (nativeRun.native) mode = "native";
      else if (rescueToolCalls(nativeRun.text, ["ping"])) mode = "prompt";
    } catch (err) {
      if (signal.aborted) throw err;
    }
    if (mode === "none") {
      try {
        const promptRun = await run("prompt");
        if (rescueToolCalls(promptRun.text, ["ping"])) mode = "prompt";
      } catch (err) {
        if (signal.aborted) throw err;
      }
    }
    this.ledger.setToolMode(providerId, modelId, mode);
    return mode;
  }
}
