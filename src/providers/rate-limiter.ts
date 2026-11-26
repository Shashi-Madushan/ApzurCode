import type { RateLimitConfig } from "./types.ts";

interface ProviderUsageWindow {
  requestTimestamps: number[];
  tokenEvents: Array<{ ts: number; tokens: number }>;
  cooldownUntil: number;
}

export class RateLimiter {
  private windows = new Map<string, ProviderUsageWindow>();

  private getWindow(providerId: string): ProviderUsageWindow {
    let win = this.windows.get(providerId);
    if (!win) {
      win = { requestTimestamps: [], tokenEvents: [], cooldownUntil: 0 };
      this.windows.set(providerId, win);
    }
    return win;
  }

  private prune(win: ProviderUsageWindow, now: number): void {
    const cutoff = now - 60_000;
    win.requestTimestamps = win.requestTimestamps.filter((ts) => ts > cutoff);
    win.tokenEvents = win.tokenEvents.filter((ev) => ev.ts > cutoff);
  }

  recordRequest(providerId: string, tokens = 0): void {
    const now = Date.now();
    const win = this.getWindow(providerId);
    this.prune(win, now);
    win.requestTimestamps.push(now);
    if (tokens > 0) {
      win.tokenEvents.push({ ts: now, tokens });
    }
  }

  recordTokens(providerId: string, tokens: number): void {
    if (tokens <= 0) return;
    const now = Date.now();
    const win = this.getWindow(providerId);
    this.prune(win, now);
    win.tokenEvents.push({ ts: now, tokens });
  }

  markCooldown(providerId: string, durationMs: number): void {
    const win = this.getWindow(providerId);
    win.cooldownUntil = Math.max(win.cooldownUntil, Date.now() + durationMs);
  }

  getCooldownRemainingMs(providerId: string): number {
    const win = this.windows.get(providerId);
    if (!win) return 0;
    return Math.max(0, win.cooldownUntil - Date.now());
  }

  isRateLimited(providerId: string, limits?: RateLimitConfig): { limited: boolean; waitMs: number } {
    const now = Date.now();
    const win = this.getWindow(providerId);
    this.prune(win, now);

    if (win.cooldownUntil > now) {
      return { limited: true, waitMs: win.cooldownUntil - now };
    }

    if (limits?.rpm && win.requestTimestamps.length >= limits.rpm) {
      const oldest = win.requestTimestamps[0] ?? now;
      return { limited: true, waitMs: Math.max(500, oldest + 60_000 - now) };
    }

    if (limits?.tpm) {
      const usedTokens = win.tokenEvents.reduce((sum, ev) => sum + ev.tokens, 0);
      if (usedTokens >= limits.tpm) {
        const oldest = win.tokenEvents[0]?.ts ?? now;
        return { limited: true, waitMs: Math.max(500, oldest + 60_000 - now) };
      }
    }

    return { limited: false, waitMs: 0 };
  }
}
