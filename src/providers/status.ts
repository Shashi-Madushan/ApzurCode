import { formatTokenCount } from "../context/token-counter.ts";
import type { RouteStatusRow } from "./router.ts";

function pad(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

export function formatRouterStatus(rows: RouteStatusRow[]): string {
  if (rows.length === 0) {
    return "No routes available. Add an API key (comma-separate several per provider) or run /providers.";
  }
  const lines = [`${pad("ROUTE", 46)} ${pad("TIER", 9)} ${pad("STATE", 9)} ${pad("LEFT", 5)} ${pad("CACHE", 5)} ${pad("TODAY", 14)} ${pad("TOOLS", 6)} NOTES`];
  for (const r of rows) {
    const left = r.headroom === null ? "?" : `${Math.round(r.headroom * 100)}%`;
    const cache = r.cacheHit === null ? "-" : `${Math.round(r.cacheHit * 100)}%`;
    const today = `${r.dayRequests} req/${formatTokenCount(r.dayTokens)}`;
    const notes = [r.pinnedBy.length ? "◀ serving" : "", r.detail].filter(Boolean).join(" ");
    lines.push(
      `${pad(r.id, 46)} ${pad(r.tier, 9)} ${pad(r.state, 9)} ${pad(left, 5)} ${pad(cache, 5)} ${pad(today, 14)} ${pad(r.toolMode === "native" ? "native" : "text", 6)} ${notes}`
    );
  }
  return lines.join("\n");
}
