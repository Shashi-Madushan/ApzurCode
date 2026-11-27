import { DEFAULT_LIMITS } from "../config/limits.ts";
import type { ProviderModelRef } from "../core/types.ts";
import { BUILTIN_MODEL_CATALOG } from "./presets.ts";
import { targetId, type Ledger, type LimitSet, type RouteTarget } from "./ledger.ts";
import type { ProviderRegistry } from "./registry.ts";
import type { ModelSpec, ModelTier, ProviderConfig, ToolMode } from "./types.ts";

export const AUTO_PROVIDER = "auto";

export interface RouteNeeds {
  estTokens: number;
  maxOutput: number;
  tools: boolean;
}

export interface Candidate {
  target: RouteTarget;
  spec: ModelSpec;
  provider: ProviderConfig;
  toolMode: ToolMode;
  limits: LimitSet;
}

export interface PlanResult {
  candidates: Candidate[];
  skipped: Array<{ target: string; reason: string }>;
  pin?: RouteTarget;
}

export interface PlanOptions {
  pinKey?: string;
  allowFallback?: boolean;
  cacheBreak?: "full" | "low";
}

const TIER_RANK: Record<ModelTier, number> = { frontier: 4, large: 3, medium: 2, small: 1 };
const tierRank = (s: ModelSpec): number => TIER_RANK[s.tier ?? "medium"];

export function isAutoRef(ref: ProviderModelRef): boolean {
  return ref.providerId === AUTO_PROVIDER;
}

export function poolName(ref: ProviderModelRef): string {
  return !ref.modelId || ref.modelId === "auto" ? "auto" : ref.modelId;
}

const sameModel = (a: RouteTarget, b: RouteTarget) => a.providerId === b.providerId && a.modelId === b.modelId;

export class RoutePlanner {
  private pins = new Map<string, RouteTarget>();

  private registry: ProviderRegistry;
  private ledger: Ledger;

  constructor(registry: ProviderRegistry, ledger: Ledger) {
    this.registry = registry;
    this.ledger = ledger;
  }

  getPin(pinKey: string): RouteTarget | undefined {
    return this.pins.get(pinKey);
  }

  setPin(pinKey: string, target: RouteTarget): void {
    this.pins.set(pinKey, target);
  }

  clearPin(pinKey: string): void {
    this.pins.delete(pinKey);
  }

  private usableProvider(cfg: ProviderConfig | undefined): cfg is ProviderConfig {
    return Boolean(cfg && cfg.enabled !== false && this.registry.isConfigured(cfg));
  }

  private catalogModels(): ModelSpec[] {
    const seen = new Set<string>();
    const out: ModelSpec[] = [];
    const add = (providerId: string, modelId: string) => {
      const key = `${providerId}/${modelId}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(this.registry.getModelSpec(providerId, modelId));
    };
    for (const m of BUILTIN_MODEL_CATALOG) add(m.providerId, m.id);
    for (const fav of this.registry.getFavorites()) {
      const idx = fav.indexOf("/");
      if (idx > 0) add(fav.slice(0, idx), fav.slice(idx + 1));
    }
    return out;
  }

  private poolSpecs(name: string): ModelSpec[] {
    const custom = this.registry.getPools()[name];
    if (custom) return custom.map((r) => this.registry.getModelSpec(r.providerId, r.modelId));

    const base = this.catalogModels().filter((m) => {
      const cfg = this.registry.getProviderConfig(m.providerId);
      if (!this.usableProvider(cfg)) return false;
      return !cfg.local || this.registry.hasDiscoveredModels(cfg.id);
    });
    const byTier = (a: ModelSpec, b: ModelSpec) => tierRank(b) - tierRank(a);
    if (name === "fast") {
      const fast = base.filter((m) => m.fast).sort(byTier);
      const rest = base.filter((m) => !m.fast && tierRank(m) <= 2).sort((a, b) => tierRank(a) - tierRank(b));
      return [...fast, ...rest];
    }
    if (name === "long") return base.filter((m) => m.contextWindow >= 200_000).sort(byTier);
    return [...base].sort(byTier);
  }

  private baseModels(ref: ProviderModelRef, allowFallback: boolean): ModelSpec[] {
    if (isAutoRef(ref)) return this.poolSpecs(poolName(ref));
    const primary = this.registry.getModelSpec(ref.providerId, ref.modelId);
    const out: ModelSpec[] = [primary];
    if (!allowFallback) return out;
    if (primary.family) {
      for (const m of this.catalogModels()) {
        if (m.family === primary.family && !(m.providerId === primary.providerId && m.id === primary.id)) out.push(m);
      }
    }
    for (const r of this.registry.getFallbackChain()) out.push(this.registry.getModelSpec(r.providerId, r.modelId));
    return out;
  }

  private limitSet(cfg: ProviderConfig, spec: ModelSpec): LimitSet {
    return {
      model: spec.limits,
      account: cfg.rateLimits && Object.keys(cfg.rateLimits).length > 0 ? cfg.rateLimits : undefined,
      maxConcurrent: cfg.maxConcurrentPerKey,
    };
  }

  private expand(specs: ModelSpec[], needs: RouteNeeds, skipped: PlanResult["skipped"]): Candidate[] {
    const out: Candidate[] = [];
    const seen = new Set<string>();
    for (const spec of specs) {
      const cfg = this.registry.getProviderConfig(spec.providerId);
      if (!this.usableProvider(cfg)) continue;
      const keys = this.registry.getKeyCount(cfg);
      for (let keyIndex = 0; keyIndex < keys; keyIndex++) {
        const target: RouteTarget = { providerId: spec.providerId, modelId: spec.id, keyIndex };
        const id = targetId(target);
        if (seen.has(id)) continue;
        seen.add(id);

        if (spec.contextWindow < needs.estTokens + Math.min(needs.maxOutput, 4096)) {
          skipped.push({ target: id, reason: `context window ${spec.contextWindow} too small` });
          continue;
        }
        const limits = this.limitSet(cfg, spec);
        const eff = this.ledger.effectiveLimits(target, limits.model);
        if (eff?.tpm !== undefined && needs.estTokens > eff.tpm) {
          skipped.push({ target: id, reason: `prompt exceeds ${eff.tpm} tokens/min limit` });
          continue;
        }
        if (eff?.tpd !== undefined && needs.estTokens > eff.tpd) {
          skipped.push({ target: id, reason: `prompt exceeds ${eff.tpd} tokens/day limit` });
          continue;
        }
        const declared = this.ledger.getToolMode(spec.providerId, spec.id) ?? spec.tools ?? (spec.supportsTools ? "native" : "none");
        const toolMode: ToolMode = declared === "native" ? "native" : "prompt";
        out.push({ target, spec, provider: cfg, toolMode, limits });
      }
    }
    return out;
  }

  plan(ref: ProviderModelRef, needs: RouteNeeds, opts: PlanOptions = {}): PlanResult {
    const skipped: PlanResult["skipped"] = [];
    const specs = this.baseModels(ref, opts.allowFallback !== false);
    const all = this.expand(specs, needs, skipped);

    const free = (c: Candidate) => this.ledger.check(c.target, c.limits, needs.estTokens).ok;
    const head = (c: Candidate) => this.ledger.headroom(c.target, c.limits) ?? 1;

    let pin = opts.pinKey ? this.pins.get(opts.pinKey) : undefined;
    let pinned = pin ? all.find((c) => targetId(c.target) === targetId(pin!)) : undefined;
    if (pin && !pinned) pin = undefined;

    if (pinned && opts.cacheBreak) {
      const lowHeadroom = head(pinned) < DEFAULT_LIMITS.router.rebalanceHeadroom;
      let better = false;
      if (opts.cacheBreak === "full") {
        const top = all.find((c) => free(c) && head(c) > 0.3);
        const wantsPrimary = !isAutoRef(ref) && top && top.spec.id === ref.modelId && top.spec.providerId === ref.providerId;
        better = Boolean(top && !sameModel(top.target, pinned.target) && (wantsPrimary || tierRank(top.spec) > tierRank(pinned.spec)));
      }
      if (lowHeadroom || better) {
        pinned = undefined;
        pin = undefined;
      }
    }

    const byKeyHeadroom = (a: Candidate, b: Candidate) => head(b) - head(a);
    const ordered: Candidate[] = [];
    const used = new Set<string>();
    const take = (list: Candidate[]) => {
      for (const c of list) {
        const id = targetId(c.target);
        if (!used.has(id)) {
          used.add(id);
          ordered.push(c);
        }
      }
    };

    if (pinned) {
      take([pinned]);
      take(all.filter((c) => sameModel(c.target, pinned!.target)).sort(byKeyHeadroom));
      if (pinned.spec.family) take(all.filter((c) => c.spec.family === pinned!.spec.family));
      const rest = all.filter((c) => !used.has(targetId(c.target)));
      const pinRank = tierRank(pinned.spec);
      take(rest.filter((c) => tierRank(c.spec) >= pinRank));
      take(rest.filter((c) => tierRank(c.spec) < pinRank));
    } else {
      const seenModels = new Set<string>();
      for (const c of all) {
        const mk = `${c.target.providerId}/${c.target.modelId}`;
        if (seenModels.has(mk)) continue;
        seenModels.add(mk);
        take(all.filter((x) => sameModel(x.target, c.target)).sort(byKeyHeadroom));
      }
    }

    const usable = ordered.filter((c) => free(c));
    const blocked = ordered.filter((c) => !free(c));
    const native = (list: Candidate[]) => {
      if (!needs.tools) return list;
      const first = list[0];
      const tail = list.slice(1);
      return first ? [first, ...tail.filter((c) => c.toolMode === "native"), ...tail.filter((c) => c.toolMode !== "native")] : list;
    };
    return { candidates: [...native(usable), ...blocked], skipped, pin: pinned?.target };
  }

  describe(ref: ProviderModelRef): ModelSpec | undefined {
    const plan = this.plan(ref, { estTokens: 0, maxOutput: 0, tools: false });
    return plan.candidates[0]?.spec;
  }
}
