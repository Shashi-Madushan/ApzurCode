import { reportProblem } from "./problems.ts";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { getUsageLogPath } from "../config/paths.ts";
import { ensureDir } from "../config/paths.ts";

export interface UsageRecord {
  ts: number;
  sessionId: string;
  agent: string;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
}

export function recordUsage(rec: UsageRecord, path: string = getUsageLogPath()): void {
  try {
    ensureDir(dirname(path));
    appendFileSync(path, `${JSON.stringify(rec)}\n`, "utf8");
  } catch (err) {
    reportProblem("usage", `Token usage could not be written to ${path}`, err);
  }
}

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  calls: number;
}

export function summarizeUsage(
  filter: { sessionId?: string; since?: number } = {},
  path: string = getUsageLogPath()
): { total: UsageTotals; byModel: Record<string, UsageTotals> } {
  const total: UsageTotals = { promptTokens: 0, completionTokens: 0, calls: 0 };
  const byModel: Record<string, UsageTotals> = {};
  if (!existsSync(path)) return { total, byModel };
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    let rec: UsageRecord;
    try {
      rec = JSON.parse(line) as UsageRecord;
    } catch {
      continue;
    }
    if (filter.sessionId && rec.sessionId !== filter.sessionId) continue;
    if (filter.since && rec.ts < filter.since) continue;
    const key = `${rec.provider}/${rec.model}`;
    const bucket = (byModel[key] ??= { promptTokens: 0, completionTokens: 0, calls: 0 });
    for (const t of [total, bucket]) {
      t.promptTokens += rec.promptTokens;
      t.completionTokens += rec.completionTokens;
      t.calls++;
    }
  }
  return { total, byModel };
}
