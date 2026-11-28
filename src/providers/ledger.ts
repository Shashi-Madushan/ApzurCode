import { readJsonOr, writeJsonAtomic } from "../config/json-store.ts";
import { reportCorruptFile, reportProblem } from "../core/problems.ts";
import { withFileLockSync } from "../memory/file-lock.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { getRouterStatePath } from "../config/paths.ts";
import type { RateLimitConfig } from "./types.ts";

export interface RouteTarget {
  providerId: string;
  modelId: string;
  keyIndex: number;
}

export const targetId = (t: RouteTarget): string => `${t.providerId}/${t.modelId}#${t.keyIndex}`;
const modelScope = (t: RouteTarget) => `m:${t.providerId}/${t.modelId}#${t.keyIndex}`;
const accountScope = (t: RouteTarget) => `a:${t.providerId}#${t.keyIndex}`;
const keyScope = (t: RouteTarget) => `k:${t.providerId}#${t.keyIndex}`;

export type PenaltyKind = "minute" | "daily" | "rate" | "auth" | "credit" | "tier" | "transient" | "empty";
export type CooldownSource = "heuristic" | "authoritative" | "credit" | "tier";

export interface Cooldown {
  until: number;
  source: CooldownSource;
  reason: string;
}

export type Availability =
  | { ok: true }
  | { ok: false; waitMs: number; reason: string; kind: "cooldown" | "minute" | "day" | "concurrency" | "header" };

export interface LimitSet {
  model?: RateLimitConfig;
  account?: RateLimitConfig;
  maxConcurrent?: number;
}

export interface Lease {
  target: RouteTarget;
  estTokens: number;
  released: boolean;
}

interface Window {
  minReq: number[];
  minTok: Array<{ ts: number; n: number }>;
  day: { date: string; req: number; tok: number };
}

interface HeaderInfo {
  at: number;
  remainingRequests?: number;
  remainingTokens?: number;
  resetRequestsMs?: number;
  resetTokensMs?: number;
}

interface PersistedState {
  version: 1;
  day: Record<string, { date: string; req: number; tok: number }>;
  cooldowns: Record<string, Cooldown>;
  hits: Record<string, number[]>;
  learned: Record<string, RateLimitConfig>;
  toolModes: Record<string, "native" | "prompt" | "none">;
}

export function mergeLedgerStates(disk: Partial<PersistedState> | null, mine: PersistedState, now: number): PersistedState {
  const out: PersistedState = {
    version: 1,
    day: { ...(disk?.day ?? {}) },
    cooldowns: { ...(disk?.cooldowns ?? {}) },
    hits: {},
    learned: { ...(disk?.learned ?? {}), ...mine.learned },
    toolModes: { ...(disk?.toolModes ?? {}), ...mine.toolModes },
  };
  for (const [id, d] of Object.entries(mine.day)) {
    const other = out.day[id];
    if (!other || other.date < d.date) out.day[id] = d;
    else if (other.date === d.date) out.day[id] = { date: d.date, req: Math.max(other.req, d.req), tok: Math.max(other.tok, d.tok) };
  }
  for (const [id, c] of Object.entries(mine.cooldowns)) {
    const other = out.cooldowns[id];
    if (!other || other.until < c.until) out.cooldowns[id] = c;
  }
  for (const id of new Set([...Object.keys(disk?.hits ?? {}), ...Object.keys(mine.hits)])) {
    const all = [...(disk?.hits?.[id] ?? []), ...(mine.hits[id] ?? [])].filter((ts) => ts > now - DAY);
    const unique = [...new Set(all)].sort((a, b) => a - b);
    if (unique.length) out.hits[id] = unique;
  }
  return out;
}

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const LADDER = [2 * MIN, 10 * MIN, HOUR, DAY];
const RATE_LADDER = [30_000, 2 * MIN, 10 * MIN, 10 * MIN];
const AUTH_LADDER = [5 * MIN, 30 * MIN, 6 * HOUR];
const TRANSIENT_LADDER = [15_000, 45_000, 3 * MIN, 10 * MIN];

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function nextUtcMidnight(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function parseDurationMs(value: string | null): number | undefined {
  if (!value) return undefined;
  let total = 0;
  let matched = false;
  for (const m of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    matched = true;
    const n = Number(m[1]);
    total += m[2] === "ms" ? n : m[2] === "s" ? n * 1000 : m[2] === "m" ? n * MIN : n * HOUR;
  }
  if (matched) return Math.ceil(total);
  const secs = Number(value);
  return Number.isFinite(secs) ? Math.ceil(secs * 1000) : undefined;
}

export interface LedgerOptions {
  path?: string;
  persist?: boolean;
  now?: () => number;
}

export class Ledger {
  private windows = new Map<string, Window>();
  private inflight = new Map<string, { n: number; tok: number }>();
  private cooldowns = new Map<string, Cooldown>();
  private hits = new Map<string, number[]>();
  private learned = new Map<string, RateLimitConfig>();
  private toolModes = new Map<string, "native" | "prompt" | "none">();
  private headers = new Map<string, HeaderInfo>();
  private now: () => number;
  private path: string;
  private persist: boolean;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: LedgerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.persist = opts.persist !== false;
    this.path = opts.path ?? getRouterStatePath();
    if (this.persist) this.load();
  }

  private win(id: string): Window {
    let w = this.windows.get(id);
    const now = this.now();
    if (!w) {
      w = { minReq: [], minTok: [], day: { date: utcDate(now), req: 0, tok: 0 } };
      this.windows.set(id, w);
    }
    const cutoff = now - MIN;
    if (w.minReq.length && w.minReq[0]! <= cutoff) w.minReq = w.minReq.filter((t) => t > cutoff);
    if (w.minTok.length && w.minTok[0]!.ts <= cutoff) w.minTok = w.minTok.filter((e) => e.ts > cutoff);
    const today = utcDate(now);
    if (w.day.date !== today) w.day = { date: today, req: 0, tok: 0 };
    return w;
  }

  private inf(id: string): { n: number; tok: number } {
    let v = this.inflight.get(id);
    if (!v) {
      v = { n: 0, tok: 0 };
      this.inflight.set(id, v);
    }
    return v;
  }

  effectiveLimits(t: RouteTarget, base?: RateLimitConfig): RateLimitConfig | undefined {
    const learned = this.learned.get(`${t.providerId}/${t.modelId}`);
    if (!learned) return base;
    const out: RateLimitConfig = { ...(base ?? {}) };
    for (const k of ["rpm", "tpm", "rpd", "tpd"] as const) {
      const l = learned[k];
      if (l !== undefined) out[k] = out[k] === undefined ? l : Math.min(out[k]!, l);
    }
    return out;
  }

  private checkScope(
    id: string,
    limits: RateLimitConfig | undefined,
    estTokens: number
  ): Extract<Availability, { ok: false }> | null {
    if (!limits) return null;
    const now = this.now();
    const w = this.win(id);
    const f = this.inf(id);
    if (limits.rpm !== undefined && w.minReq.length + f.n >= limits.rpm) {
      const oldest = w.minReq[0] ?? now;
      return { ok: false, kind: "minute", reason: `${limits.rpm} requests/min reached`, waitMs: Math.max(500, oldest + MIN - now) };
    }
    if (limits.tpm !== undefined) {
      const used = w.minTok.reduce((s, e) => s + e.n, 0) + f.tok;
      if (used + estTokens > limits.tpm && used > 0) {
        const oldest = w.minTok[0]?.ts ?? now;
        return { ok: false, kind: "minute", reason: `${limits.tpm} tokens/min reached`, waitMs: Math.max(500, oldest + MIN - now) };
      }
    }
    if (limits.rpd !== undefined && w.day.req + f.n >= limits.rpd) {
      return { ok: false, kind: "day", reason: `${limits.rpd} requests/day reached`, waitMs: nextUtcMidnight(now) - now };
    }
    if (limits.tpd !== undefined && w.day.tok + f.tok + estTokens > limits.tpd) {
      return { ok: false, kind: "day", reason: `${limits.tpd} tokens/day reached`, waitMs: nextUtcMidnight(now) - now };
    }
    return null;
  }

  getCooldown(t: RouteTarget): Cooldown | undefined {
    const now = this.now();
    let best: Cooldown | undefined;
    for (const id of [keyScope(t), modelScope(t)]) {
      const c = this.cooldowns.get(id);
      if (!c) continue;
      if (c.until <= now) {
        this.cooldowns.delete(id);
        continue;
      }
      if (!best || c.until > best.until) best = c;
    }
    return best;
  }

  check(t: RouteTarget, limits: LimitSet, estTokens: number): Availability {
    const now = this.now();
    const cd = this.getCooldown(t);
    if (cd) return { ok: false, kind: "cooldown", reason: cd.reason, waitMs: cd.until - now };

    const hdr = this.headers.get(modelScope(t));
    if (hdr) {
      if (hdr.remainingRequests === 0 && hdr.resetRequestsMs !== undefined && hdr.at + hdr.resetRequestsMs > now) {
        return { ok: false, kind: "header", reason: "provider reports 0 requests remaining", waitMs: hdr.at + hdr.resetRequestsMs - now };
      }
      if (
        hdr.remainingTokens !== undefined &&
        hdr.remainingTokens < estTokens &&
        hdr.resetTokensMs !== undefined &&
        hdr.at + hdr.resetTokensMs > now
      ) {
        return { ok: false, kind: "header", reason: "provider reports too few tokens remaining", waitMs: hdr.at + hdr.resetTokensMs - now };
      }
    }

    const m = this.checkScope(modelScope(t), this.effectiveLimits(t, limits.model), estTokens);
    if (m) return m;
    const a = this.checkScope(accountScope(t), limits.account, estTokens);
    if (a) return a;

    if (limits.maxConcurrent !== undefined) {
      const open = this.inf(accountScope(t)).n;
      if (open >= limits.maxConcurrent) {
        return { ok: false, kind: "concurrency", reason: `${limits.maxConcurrent} concurrent requests per key`, waitMs: 750 };
      }
    }
    return { ok: true };
  }

  headroom(t: RouteTarget, limits: LimitSet): number | null {
    const fractions: number[] = [];
    const collect = (id: string, lim: RateLimitConfig | undefined) => {
      if (!lim) return;
      const w = this.win(id);
      const f = this.inf(id);
      if (lim.rpm) fractions.push((w.minReq.length + f.n) / lim.rpm);
      if (lim.tpm) fractions.push((w.minTok.reduce((s, e) => s + e.n, 0) + f.tok) / lim.tpm);
      if (lim.rpd) fractions.push((w.day.req + f.n) / lim.rpd);
      if (lim.tpd) fractions.push((w.day.tok + f.tok) / lim.tpd);
    };
    collect(modelScope(t), this.effectiveLimits(t, limits.model));
    collect(accountScope(t), limits.account);
    if (fractions.length === 0) return null;
    return Math.max(0, 1 - Math.max(...fractions));
  }

  acquire(t: RouteTarget, estTokens: number): Lease {
    const now = this.now();
    for (const id of [modelScope(t), accountScope(t)]) {
      const w = this.win(id);
      w.minReq.push(now);
      w.day.req++;
      const f = this.inf(id);
      f.n++;
      f.tok += estTokens;
    }
    this.scheduleSave();
    return { target: t, estTokens, released: false };
  }

  release(lease: Lease, actualTokens?: number): void {
    if (lease.released) return;
    lease.released = true;
    const now = this.now();
    const tokens = actualTokens ?? 0;
    for (const id of [modelScope(lease.target), accountScope(lease.target)]) {
      const f = this.inf(id);
      f.n = Math.max(0, f.n - 1);
      f.tok = Math.max(0, f.tok - lease.estTokens);
      if (tokens > 0) {
        const w = this.win(id);
        w.minTok.push({ ts: now, n: tokens });
        w.day.tok += tokens;
      }
    }
    this.scheduleSave();
  }

  applyHeaders(t: RouteTarget, headers: Headers): void {
    const num = (name: string) => {
      const v = headers.get(name);
      if (v === null) return undefined;
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const info: HeaderInfo = {
      at: this.now(),
      remainingRequests: num("x-ratelimit-remaining-requests"),
      remainingTokens: num("x-ratelimit-remaining-tokens"),
      resetRequestsMs: parseDurationMs(headers.get("x-ratelimit-reset-requests")),
      resetTokensMs: parseDurationMs(headers.get("x-ratelimit-reset-tokens")),
    };
    if (info.remainingRequests === undefined && info.remainingTokens === undefined) return;
    this.headers.set(modelScope(t), info);
  }

  private ladderStep(id: string, ladder: number[], windowMs: number): number {
    const now = this.now();
    const list = (this.hits.get(id) ?? []).filter((ts) => ts > now - windowMs);
    list.push(now);
    this.hits.set(id, list);
    return ladder[Math.min(list.length, ladder.length) - 1]!;
  }

  penalize(
    t: RouteTarget,
    kind: PenaltyKind,
    opts: { retryAfterMs?: number; local?: boolean; reason?: string; knownLimits?: boolean; accountWide?: boolean } = {}
  ): Cooldown {
    const now = this.now();
    const retry = opts.retryAfterMs && opts.retryAfterMs > 0 ? Math.min(opts.retryAfterMs, DAY) : undefined;
    let scope = opts.accountWide && ["minute", "daily", "rate"].includes(kind) ? keyScope(t) : modelScope(t);
    let duration: number;
    let source: CooldownSource = "heuristic";

    switch (kind) {
      case "minute":
        duration = retry ?? 60_000;
        if (retry) source = "authoritative";
        break;
      case "daily":
        duration = retry && retry > 10 * MIN ? retry : nextUtcMidnight(now) - now + 5000;
        source = "authoritative";
        break;
      case "rate": {
        const step = this.ladderStep(scope, opts.knownLimits ? LADDER : RATE_LADDER, HOUR);
        duration = retry ? Math.max(retry, step) : step;
        if (retry && retry >= step) source = "authoritative";
        break;
      }
      case "auth":
        scope = keyScope(t);
        duration = this.ladderStep(scope, AUTH_LADDER, DAY);
        break;
      case "credit":
        scope = keyScope(t);
        duration = DAY;
        source = "credit";
        break;
      case "tier":
        duration = DAY;
        source = "tier";
        break;
      case "empty":
        duration = 30_000;
        break;
      default:
        duration = this.ladderStep(scope, TRANSIENT_LADDER, 10 * MIN);
    }
    if (opts.local) duration = Math.min(duration, 5000);

    const cd: Cooldown = { until: now + duration, source, reason: opts.reason ?? kind };
    const existing = this.cooldowns.get(scope);
    if (!existing || existing.until < cd.until) this.cooldowns.set(scope, cd);
    this.scheduleSave();
    return cd;
  }

  clearCooldowns(): void {
    this.cooldowns.clear();
    this.hits.clear();
    this.scheduleSave();
  }

  learnLimit(t: RouteTarget, kind: keyof RateLimitConfig, limit: number): void {
    if (!(limit > 0)) return;
    const key = `${t.providerId}/${t.modelId}`;
    const cur = this.learned.get(key) ?? {};
    if (cur[kind] === undefined || limit < cur[kind]!) cur[kind] = limit;
    this.learned.set(key, cur);
    this.scheduleSave();
  }

  getLearned(t: RouteTarget): RateLimitConfig | undefined {
    return this.learned.get(`${t.providerId}/${t.modelId}`);
  }

  setToolMode(providerId: string, modelId: string, mode: "native" | "prompt" | "none"): void {
    this.toolModes.set(`${providerId}/${modelId}`, mode);
    this.scheduleSave();
  }

  getToolMode(providerId: string, modelId: string): "native" | "prompt" | "none" | undefined {
    return this.toolModes.get(`${providerId}/${modelId}`);
  }

  getUsage(t: RouteTarget): { minReq: number; minTok: number; dayReq: number; dayTok: number; inflight: number } {
    const w = this.win(modelScope(t));
    return {
      minReq: w.minReq.length,
      minTok: w.minTok.reduce((s, e) => s + e.n, 0),
      dayReq: w.day.req,
      dayTok: w.day.tok,
      inflight: this.inf(modelScope(t)).n,
    };
  }

  private scheduleSave(): void {
    if (!this.persist || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1500);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (!this.persist) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      if (!existsSync(dirname(this.path))) return;
      const now = this.now();
      const state: PersistedState = { version: 1, day: {}, cooldowns: {}, hits: {}, learned: {}, toolModes: {} };
      for (const [id, w] of this.windows) {
        if (w.day.req > 0 || w.day.tok > 0) state.day[id] = w.day;
      }
      for (const [id, c] of this.cooldowns) if (c.until > now) state.cooldowns[id] = c;
      for (const [id, h] of this.hits) {
        const fresh = h.filter((ts) => ts > now - DAY);
        if (fresh.length) state.hits[id] = fresh;
      }
      for (const [k, v] of this.learned) state.learned[k] = v;
      for (const [k, v] of this.toolModes) state.toolModes[k] = v;
      withFileLockSync(this.path, () => {
        const onDisk = existsSync(this.path) ? readJsonOr<Partial<PersistedState> | null>(this.path, null, "quota-ledger", "Quota history starts fresh.") : null;
        writeJsonAtomic(this.path, mergeLedgerStates(onDisk, state, now));
      });
    } catch (err) {
      reportProblem("quota-ledger", `Quota usage could not be saved to ${this.path}; limits are tracked only for this run`, err);
    }
  }

  private load(): void {
    try {
      if (!existsSync(this.path)) return;
      const state = JSON.parse(readFileSync(this.path, "utf8")) as Partial<PersistedState>;
      const now = this.now();
      const today = utcDate(now);
      for (const [id, d] of Object.entries(state.day ?? {})) {
        if (d.date !== today) continue;
        this.windows.set(id, { minReq: [], minTok: [], day: d });
      }
      for (const [id, c] of Object.entries(state.cooldowns ?? {})) if (c.until > now) this.cooldowns.set(id, c);
      for (const [id, h] of Object.entries(state.hits ?? {})) this.hits.set(id, h.filter((ts) => ts > now - DAY));
      for (const [k, v] of Object.entries(state.learned ?? {})) this.learned.set(k, v);
      for (const [k, v] of Object.entries(state.toolModes ?? {})) this.toolModes.set(k, v);
    } catch (err) {
      reportCorruptFile("quota-ledger", this.path, err, "Quota history starts fresh.");
    }
  }
}
