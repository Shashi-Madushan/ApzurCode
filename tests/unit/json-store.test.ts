import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addCredential, deleteCredential, resolveApiKeys, saveCredential } from "../../src/config/credentials.ts";
import { mergeThreeWay, saveMergedJson } from "../../src/config/json-store.ts";
import { getCredentialsPath, getProvidersConfigPath } from "../../src/config/paths.ts";
import { LockTimeoutError, withFileLockSync } from "../../src/memory/file-lock.ts";
import { mergeLedgerStates } from "../../src/providers/ledger.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import type { ProviderConfig } from "../../src/providers/types.ts";

let home: string;
let saved: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "apzur-json-"));
  saved = process.env.APZUR_HOME;
  process.env.APZUR_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("three-way merge", () => {
  test("keeps changes either side made on its own", () => {
    const base = { a: 1, b: 1, c: { x: 1, y: 1 } };
    const mine = { a: 2, b: 1, c: { x: 1, y: 1 } };
    const theirs = { a: 1, b: 3, c: { x: 1, y: 9 } };
    expect(mergeThreeWay(base, mine, theirs)).toEqual({ a: 2, b: 3, c: { x: 1, y: 9 } });
  });

  test("lists of items with an id merge per item, including adds and removes", () => {
    const base = { list: [{ id: "a", v: 1 }, { id: "b", v: 1 }] };
    const mine = { list: [{ id: "a", v: 2 }, { id: "b", v: 1 }, { id: "mine", v: 1 }] };
    const theirs = { list: [{ id: "a", v: 1 }, { id: "theirs", v: 1 }] };
    const merged = mergeThreeWay(base, mine, theirs) as { list: Array<{ id: string; v: number }> };
    expect(merged.list.map((x) => `${x.id}:${x.v}`).sort()).toEqual(["a:2", "mine:1", "theirs:1"]);
  });

  test("a value only the other side changed is not reverted by my stale copy", () => {
    const base = { favorites: ["x"] };
    expect(mergeThreeWay(base, { favorites: ["x"] }, { favorites: ["x", "y"] })).toEqual({ favorites: ["x", "y"] });
  });

  test("when both changed the same value, mine wins", () => {
    expect(mergeThreeWay({ k: 1 }, { k: 2 }, { k: 3 })).toEqual({ k: 2 });
  });
});

describe("credentials never overwrite each other", () => {
  test("keys added by someone else between my read and write survive", () => {
    saveCredential("groq", "g1");
    writeFileSync(getCredentialsPath(), JSON.stringify({ groq: "g1", other: "o1" }));
    addCredential("gemini", "m1");
    expect(JSON.parse(readFileSync(getCredentialsPath(), "utf8"))).toEqual({ groq: "g1", other: "o1", gemini: ["m1"] });
    deleteCredential("groq");
    expect(resolveApiKeys("other")).toEqual(["o1"]);
    expect(resolveApiKeys("groq")).toEqual([]);
  });

  test("the file stays private, no temp or lock files are left behind", () => {
    saveCredential("groq", "g1");
    expect(statSync(getCredentialsPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home).filter((f) => f.includes(".tmp-") || f.endsWith(".lock"))).toEqual([]);
  });

  test("four processes writing at once lose nothing", async () => {
    const script = join(import.meta.dirname, "helpers", "cred-writer.ts");
    const procs = ["a", "b", "c", "d"].map((tag) =>
      Bun.spawn(["bun", script, tag, "12"], { env: { ...process.env, APZUR_HOME: home }, stdout: "ignore", stderr: "pipe" })
    );
    for (const p of procs) expect(await p.exited).toBe(0);
    const stored = JSON.parse(readFileSync(getCredentialsPath(), "utf8")) as Record<string, unknown>;
    expect(Object.keys(stored)).toHaveLength(48);
  });
});

describe("file lock", () => {
  test("a lock left by a dead process is broken, a live one times out", () => {
    const target = join(home, "data.json");
    writeFileSync(`${target}.lock`, "999999 1");
    expect(withFileLockSync(target, () => "ok", { timeoutMs: 500 })).toBe("ok");

    writeFileSync(`${target}.lock`, `${process.ppid} ${Date.now()}`);
    expect(() => withFileLockSync(target, () => "no", { timeoutMs: 100 })).toThrow(LockTimeoutError);
    rmSync(`${target}.lock`);
  });
});

describe("providers file keeps other sessions' changes", () => {
  const custom = (id: string): ProviderConfig => ({
    id,
    name: id,
    type: "openai-compatible",
    baseUrl: `http://localhost/${id}`,
    apiKeyRequired: false,
    enabled: true,
  }) as ProviderConfig;

  test("two sessions making different changes both end up in the file", () => {
    const first = new ProviderRegistry();
    first.save();
    const second = new ProviderRegistry();

    first.addOrUpdateProvider(custom("mine-a"));
    second.addOrUpdateProvider(custom("mine-b"));
    second.toggleFavorite("mine-b", "m");

    const onDisk = JSON.parse(readFileSync(getProvidersConfigPath(), "utf8")) as { providers: Array<{ id: string }>; favorites: string[] };
    const ids = onDisk.providers.map((p) => p.id);
    expect(ids).toContain("mine-a");
    expect(ids).toContain("mine-b");
    expect(onDisk.favorites).toContain("mine-b/m");
    expect(second.getProviderConfig("mine-a")).toBeDefined();
  });

  test("a corrupt file is moved aside and my data is written fresh", () => {
    writeFileSync(getProvidersConfigPath(), "][");
    const merged = saveMergedJson(getProvidersConfigPath(), { base: { a: 1 }, mine: { a: 2 }, scope: "t", effect: "x" });
    expect(merged).toEqual({ a: 2 });
    expect(existsSync(getProvidersConfigPath())).toBe(true);
    expect(readdirSync(home).some((f) => f.includes(".corrupt-"))).toBe(true);
  });
});

describe("quota ledger merge", () => {
  test("counters take the larger value, cooldowns the later one, hit lists are unioned", () => {
    const now = 1_000_000_000;
    const day = (req: number, tok: number) => ({ date: "2026-11-28", req, tok });
    const merged = mergeLedgerStates(
      { day: { a: day(10, 100), b: day(1, 1) }, cooldowns: { a: { until: now + 5 } as never }, hits: { a: [now - 10, now - 5] }, learned: { x: { rpm: 1 } as never } },
      { version: 1, day: { a: day(7, 900) }, cooldowns: { a: { until: now + 50 } as never }, hits: { a: [now - 5, now - 1] }, learned: { y: { rpm: 2 } as never }, toolModes: {} },
      now
    );
    expect(merged.day.a).toEqual(day(10, 900));
    expect(merged.day.b).toEqual(day(1, 1));
    expect(merged.cooldowns.a!.until).toBe(now + 50);
    expect(merged.hits.a).toEqual([now - 10, now - 5, now - 1]);
    expect(Object.keys(merged.learned).sort()).toEqual(["x", "y"]);
  });
});
