import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordUsage, summarizeUsage } from "../../src/core/usage-ledger.ts";

describe("usage ledger", () => {
  test("totals per model and filters by session", () => {
    const path = join(mkdtempSync(join(tmpdir(), "apzur-usage-")), "u.jsonl");
    const base = { ts: 1, agent: "main", provider: "groq", model: "m" };
    recordUsage({ ...base, sessionId: "a", promptTokens: 10, completionTokens: 5 }, path);
    recordUsage({ ...base, sessionId: "b", promptTokens: 1, completionTokens: 1 }, path);
    const all = summarizeUsage({}, path);
    expect(all.total.calls).toBe(2);
    expect(all.byModel["groq/m"]!.promptTokens).toBe(11);
    expect(summarizeUsage({ sessionId: "a" }, path).total.completionTokens).toBe(5);
  });
});
