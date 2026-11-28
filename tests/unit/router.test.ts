import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LIMITS } from "../../src/config/limits.ts";
import { EventBus, type AgentEvent } from "../../src/core/events.ts";
import { streamModelResponse } from "../../src/core/model-stream.ts";
import { classifyError } from "../../src/providers/health.ts";
import { Ledger, type RouteTarget } from "../../src/providers/ledger.ts";
import { sanitizeSchema } from "../../src/providers/normalize/schema.ts";
import { rescueToolCalls } from "../../src/providers/normalize/tool-rescue.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { BUILTIN_PROVIDER_PRESETS, BUILTIN_MODEL_CATALOG } from "../../src/providers/presets.ts";
import { ModelRouter } from "../../src/providers/router.ts";
import { ProviderHttpError } from "../../src/providers/types.ts";

const T = (providerId: string, modelId: string, keyIndex = 0): RouteTarget => ({ providerId, modelId, keyIndex });
const AUTO = { providerId: "auto", modelId: "auto" };

function sse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const textChunks = (text: string) => [
  `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}},"finish_reason":"stop"}]}\n\n`,
  `data: {"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n`,
  `data: [DONE]\n\n`,
];

function err(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

interface Call {
  host: string;
  path: string;
  auth: string;
  body: Record<string, unknown>;
}

describe("ledger", () => {
  test("enforces daily request limits and resets at the UTC day boundary", () => {
    let now = Date.UTC(2026, 0, 1, 23, 0, 0);
    const ledger = new Ledger({ persist: false, now: () => now });
    const t = T("p", "m");
    for (let i = 0; i < 3; i++) ledger.release(ledger.acquire(t, 10), 10);
    const blocked = ledger.check(t, { model: { rpd: 3 } }, 10);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.kind).toBe("day");
      expect(blocked.waitMs).toBe(3_600_000);
    }
    now = Date.UTC(2026, 0, 2, 0, 0, 1);
    expect(ledger.check(t, { model: { rpd: 3 } }, 10).ok).toBe(true);
  });

  test("tokens do not double-count requests per minute; in-flight leases count", () => {
    const ledger = new Ledger({ persist: false });
    const t = T("p", "m");
    ledger.release(ledger.acquire(t, 0), 500);
    expect(ledger.check(t, { model: { rpm: 2 } }, 0).ok).toBe(true);
    const lease = ledger.acquire(t, 0);
    expect(ledger.check(t, { model: { rpm: 2 } }, 0).ok).toBe(false);
    ledger.release(lease);
  });

  test("per-key concurrency cap blocks parallel callers", () => {
    const ledger = new Ledger({ persist: false });
    const t = T("p", "m");
    const lease = ledger.acquire(t, 0);
    const res = ledger.check(t, { maxConcurrent: 1 }, 0);
    expect(res.ok).toBe(false);
    ledger.release(lease);
    expect(ledger.check(t, { maxConcurrent: 1 }, 0).ok).toBe(true);
  });

  test("cooldown ladder escalates and auth failures bench the whole key", () => {
    const now = 1_000_000;
    const ledger = new Ledger({ persist: false, now: () => now });
    const a = T("p", "m1");
    const first = ledger.penalize(a, "rate", { knownLimits: true });
    const second = ledger.penalize(a, "rate", { knownLimits: true });
    expect(second.until - now).toBeGreaterThan(first.until - now);
    ledger.penalize(T("p", "m2"), "auth");
    expect(ledger.check(T("p", "m3"), {}, 0).ok).toBe(false);
    expect(ledger.check(T("p", "m3", 1), {}, 0).ok).toBe(true);
  });

  test("learned limits only tighten", () => {
    const ledger = new Ledger({ persist: false });
    const t = T("p", "m");
    ledger.learnLimit(t, "tpm", 30_000);
    ledger.learnLimit(t, "tpm", 50_000);
    expect(ledger.effectiveLimits(t, { tpm: 100_000 })?.tpm).toBe(30_000);
    ledger.learnLimit(t, "tpm", 8_000);
    expect(ledger.effectiveLimits(t, undefined)?.tpm).toBe(8_000);
  });

  test("daily counters, cooldowns and tool modes persist across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-ledger-"));
    try {
      const path = join(dir, "state.json");
      const a = new Ledger({ path });
      const t = T("p", "m");
      a.release(a.acquire(t, 0), 123);
      a.penalize(t, "daily");
      a.setToolMode("p", "m", "prompt");
      a.flush();
      const b = new Ledger({ path });
      expect(b.getUsage(t).dayReq).toBe(1);
      expect(b.getUsage(t).dayTok).toBe(123);
      expect(b.check(t, {}, 0).ok).toBe(false);
      expect(b.getToolMode("p", "m")).toBe("prompt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("provider header reporting zero requests remaining blocks until reset", () => {
    const ledger = new Ledger({ persist: false });
    const t = T("p", "m");
    ledger.applyHeaders(t, new Headers({ "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "2m0s" }));
    const res = ledger.check(t, {}, 0);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.waitMs).toBeGreaterThan(100_000);
  });
});

describe("error classification", () => {
  const http = (status: number, body: string, retryAfterMs?: number) =>
    new ProviderHttpError(`HTTP ${status}`, status, body, retryAfterMs);

  test("maps provider errors to routing actions", () => {
    expect(classifyError(http(401, "bad key")).kind).toBe("auth");
    expect(classifyError(http(402, "")).kind).toBe("credit");
    expect(classifyError(http(404, "model not found")).kind).toBe("tier");
    expect(classifyError(http(429, "Rate limit exceeded: free-models-per-day")).kind).toBe("daily");
    expect(classifyError(http(429, "requests per minute exceeded", 2000)).kind).toBe("minute");
    expect(classifyError(http(429, "slow down", 3_600_000)).kind).toBe("daily");
    expect(classifyError(http(500, "oops")).kind).toBe("transient");
    expect(classifyError(http(400, "Invalid schema for function 'x'")).kind).toBe("schema");
    expect(classifyError(new Error("fetch failed")).kind).toBe("transient");
  });

  test("learns the real limit quoted in Groq-style errors", () => {
    const c = classifyError(http(413, "Request too large ... on tokens per minute (TPM): Limit 30000, Requested 33476"));
    expect(c.kind).toBe("too_large");
    expect(c.limit).toEqual({ kind: "tpm", value: 30000, requested: 33476 });
    expect(classifyError(http(429, "Rate limit reached on tokens per minute (TPM): Limit 8000, Requested 9000")).kind).toBe("too_large");
  });
});

describe("tool normalization", () => {
  test("rescues text tool calls only when they match declared tools", () => {
    const names = ["read_file", "bash"];
    const hermes = rescueToolCalls('Sure.\n<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>', names);
    expect(hermes?.calls[0]?.name).toBe("read_file");
    expect(JSON.parse(hermes!.calls[0]!.arguments)).toEqual({ path: "a.ts" });
    expect(hermes?.text).toBe("Sure.");
    expect(rescueToolCalls('```json\n{"name":"bash","arguments":{"command":"ls"}}\n```', names)?.calls).toHaveLength(1);
    expect(rescueToolCalls('<function=bash>{"command":"ls"}</function>', names)?.calls[0]?.name).toBe("bash");
    expect(rescueToolCalls('<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>', names)).toBeNull();
    expect(rescueToolCalls("just prose with {braces}", names)).toBeNull();
  });

  test("sanitizes schemas per dialect", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      properties: { a: { anyOf: [{ type: "string", pattern: "x" }, { type: "null" }], default: "z" } },
      required: ["a"],
    };
    const gemini = sanitizeSchema(schema, "gemini") as Record<string, unknown>;
    expect(gemini.additionalProperties).toBeUndefined();
    const minimal = JSON.stringify(sanitizeSchema(schema, "minimal"));
    expect(minimal).not.toContain("anyOf");
    expect(minimal).not.toContain("pattern");
    expect(sanitizeSchema(schema, "openai")).toBe(schema);
  });
});

describe("router", () => {
  const originalFetch = globalThis.fetch;
  const originalRetries = DEFAULT_LIMITS.router.maxRetryAttempts;
  let home: string;
  const envKeys = ["GROQ_API_KEY", "CEREBRAS_API_KEY", "GEMINI_API_KEY"];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "forge-router-"));
    process.env.FORGE_HOME = home;
    for (const k of envKeys) delete process.env[k];
    DEFAULT_LIMITS.router.maxRetryAttempts = 1;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    DEFAULT_LIMITS.router.maxRetryAttempts = originalRetries;
    for (const k of envKeys) delete process.env[k];
    rmSync(home, { recursive: true, force: true });
  });

  function setup(handler: (call: Call) => Response) {
    const calls: Call[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const call: Call = {
        host: url.host,
        path: url.pathname,
        auth: headers.get("authorization") ?? "",
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      };
      calls.push(call);
      return handler(call);
    }) as unknown as typeof fetch;
    const events = new EventBus();
    const seen: AgentEvent[] = [];
    events.subscribe((e) => seen.push(e));
    const registry = new ProviderRegistry();
    const ledger = new Ledger({ persist: false });
    const router = new ModelRouter(registry, events, ledger);
    return { calls, events, seen, registry, ledger, router };
  }

  const ask = (router: ModelRouter, events: EventBus, pinKey = "s:main", tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>, content = "hi") =>
    streamModelResponse(
      router,
      events,
      AUTO,
      { messages: [{ role: "user", content }], tools },
      new AbortController().signal,
      { pinKey }
    );

  test("fails over on a daily quota and stays on the new route (no bounce back)", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const { calls, events, seen, router } = setup((c) =>
      c.host.includes("groq") ? err(429, "Rate limit: requests per day (RPD)") : sse(textChunks("from cerebras"))
    );
    const first = await ask(router, events);
    expect(first.assistantText).toBe("from cerebras");
    expect(seen.some((e) => e.type === "failover")).toBe(true);
    const groqCalls = calls.filter((c) => c.host.includes("groq")).length;
    expect(groqCalls).toBeGreaterThanOrEqual(1);

    for (let i = 0; i < 3; i++) await ask(router, events);
    expect(calls.filter((c) => c.host.includes("groq")).length).toBe(groqCalls);
    expect(calls.filter((c) => c.host.includes("cerebras")).length).toBe(4);
    expect(router.getPinned("s:main")?.providerId).toBe("cerebras");
  });

  test("a stream that goes silent after its first chunk fails over instead of hanging", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const saved = DEFAULT_LIMITS.router.streamIdleTimeoutMs;
    DEFAULT_LIMITS.router.streamIdleTimeoutMs = 150;
    try {
      const { events, seen, router } = setup((c) => (c.host.includes("cerebras") ? sse(textChunks("from cerebras")) : sse([])));
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).includes("groq")) return inner(input, init);
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"partial "}}]}\n\n`));
            init?.signal?.addEventListener("abort", () => c.error(new DOMException("Aborted", "AbortError")));
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }) as unknown as typeof fetch;
      const out = await ask(router, events);
      expect(out.assistantText).toBe("from cerebras");
      expect(seen.some((e) => e.type === "stream_reset")).toBe(true);
      expect(router.getTrace().some((t) => t.outcome === "failed" && /stalled/.test(t.reason ?? ""))).toBe(true);
    } finally {
      DEFAULT_LIMITS.router.streamIdleTimeoutMs = saved;
    }
  });

  test("keeps one route while healthy (cache stability) and pins per session", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const { calls, events, router } = setup(() => sse(textChunks("ok")));
    for (let i = 0; i < 5; i++) await ask(router, events, "sessA:main");
    expect(new Set(calls.map((c) => c.host)).size).toBe(1);
    expect(router.getPinned("sessA:main")?.providerId).toBeDefined();
  });

  test("does not call a route whose daily limit is already spent", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const { calls, events, ledger, router } = setup(() => sse(textChunks("ok")));
    const groq = T("groq", "openai/gpt-oss-120b");
    for (let i = 0; i < 1000; i++) ledger.release(ledger.acquire(groq, 0));
    await ask(router, events);
    expect(calls.some((c) => c.body.model === "openai/gpt-oss-120b" && c.host.includes("groq"))).toBe(false);
  });

  test("skips routes whose token limits cannot fit the prompt", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const { calls, events, router } = setup(() => sse(textChunks("ok")));
    await ask(router, events, "s:main", undefined, "word ".repeat(30_000));
    expect(calls.some((c) => c.host.includes("groq"))).toBe(false);
    expect(calls.length).toBe(1);
  });

  test("rotates to another key of the same model when one key is rejected", async () => {
    process.env.GROQ_API_KEY = "bad,good";
    const { calls, events, router } = setup((c) => (c.auth.endsWith("bad") ? err(401, "invalid key") : sse(textChunks("ok"))));
    const res = await ask(router, events);
    expect(res.assistantText).toBe("ok");
    expect(calls.map((c) => c.auth)).toEqual(["Bearer bad", "Bearer good"]);
    await ask(router, events);
    expect(calls.filter((c) => c.auth.endsWith("bad")).length).toBe(1);
  });

  test("discards partial output when a stream dies mid-answer", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const { events, seen, router } = setup((c) => {
      if (!c.host.includes("groq")) return sse(textChunks("clean answer"));
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (pulls++ === 0) ctrl.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"partial garb"}}]}\n\n`));
          else ctrl.error(new Error("connection reset"));
        },
      });
      return new Response(body, { status: 200 });
    });
    const res = await ask(router, events);
    expect(res.assistantText).toBe("clean answer");
    expect(seen.some((e) => e.type === "stream_reset")).toBe(true);
  });

  test("fails over on an empty completion", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const { events, router } = setup((c) => (c.host.includes("groq") ? sse([`data: [DONE]\n\n`]) : sse(textChunks("real"))));
    expect((await ask(router, events)).assistantText).toBe("real");
  });

  test("rescues plain-text tool calls into structured calls", async () => {
    process.env.GROQ_API_KEY = "g1";
    const { events, router } = setup(() =>
      sse(textChunks('<tool_call>{"name":"read_file","arguments":{"path":"a.txt"}}</tool_call>'))
    );
    const res = await ask(router, events, "s:main", [
      { name: "read_file", description: "read", parameters: { type: "object", properties: { path: { type: "string" } } } },
    ]);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.name).toBe("read_file");
    expect(res.assistantText).toBe("");
  });

  test("uses the text tool protocol for models without native tools", async () => {
    process.env.GROQ_API_KEY = "g1";
    const { calls, events, ledger, router } = setup(() => sse(textChunks("done")));
    ledger.setToolMode("groq", "openai/gpt-oss-120b", "prompt");
    ledger.setToolMode("groq", "llama-3.3-70b-versatile", "prompt");
    ledger.setToolMode("groq", "qwen/qwen3.8-27b", "prompt");
    await streamModelResponse(
      router,
      events,
      AUTO,
      {
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        tools: [{ name: "bash", description: "run", parameters: { type: "object", properties: {} } }],
      },
      new AbortController().signal,
      { pinKey: "s:main" }
    );
    const body = calls[0]!.body as { tools?: unknown; messages: Array<{ content: string }> };
    expect(body.tools).toBeUndefined();
    expect(body.messages[0]!.content).toContain("<tool_call>");
  });

  test("retries with a simplified schema when the provider rejects tool schemas", async () => {
    process.env.GROQ_API_KEY = "g1";
    let n = 0;
    const { calls, events, router } = setup(() => (n++ === 0 ? err(400, "Invalid schema for function 'x'") : sse(textChunks("ok"))));
    const res = await ask(router, events, "s:main", [
      { name: "x", description: "d", parameters: { type: "object", additionalProperties: false, properties: { a: { type: "string", pattern: "z" } } } },
    ]);
    expect(res.assistantText).toBe("ok");
    const second = JSON.stringify(calls[1]!.body);
    expect(second).not.toContain("additionalProperties");
    expect(second).not.toContain("pattern");
  });

  test("explains exhaustion with per-route reasons and recovery time", async () => {
    process.env.GROQ_API_KEY = "g1";
    const { events, router } = setup(() => err(429, "requests per day exceeded"));
    let message = "";
    try {
      await ask(router, events);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message.length).toBeGreaterThan(0);
    await expect(ask(router, events)).rejects.toThrow(/unavailable|Earliest recovery/);
  });

  test("reports a clear error when no provider is configured", async () => {
    const { events, router } = setup(() => sse(textChunks("x")));
    await expect(ask(router, events)).rejects.toThrow(/No usable providers/);
  });

  test("rebalances to a better route at a cache break but not mid-run", async () => {
    process.env.GROQ_API_KEY = "g1";
    process.env.CEREBRAS_API_KEY = "c1";
    const { calls, events, ledger, router } = setup(() => sse(textChunks("ok")));
    ledger.penalize(T("groq", "openai/gpt-oss-120b"), "minute", { retryAfterMs: 1000 });
    ledger.penalize(T("groq", "llama-3.3-70b-versatile"), "minute", { retryAfterMs: 1000 });
    await ask(router, events, "s:main");
    const first = calls[0]!.host;
    ledger.clearCooldowns();
    await ask(router, events, "s:main");
    expect(calls[1]!.host).toBe(first);
    router.markCacheBreak("s:main", "full");
    await ask(router, events, "s:main");
    expect(router.status().length).toBeGreaterThan(0);
  });

  test("status lists routes with state and serving marker", async () => {
    process.env.GROQ_API_KEY = "g1";
    const { events, router } = setup(() => sse(textChunks("ok")));
    await ask(router, events);
    const rows = router.status();
    expect(rows.some((r) => r.provider === "groq" && r.pinnedBy.length > 0)).toBe(true);
  });

  test("catalog is consistent: unique ids, valid models, relays disabled and flagged", () => {
    const ids = BUILTIN_PROVIDER_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of BUILTIN_MODEL_CATALOG) expect(ids).toContain(m.providerId);
    const relays = BUILTIN_PROVIDER_PRESETS.filter((p) => p.community);
    expect(relays.length).toBe(28);
    for (const r of relays) {
      expect(r.enabled).toBe(false);
      expect(r.tosNote).toBeTruthy();
      expect(r.baseUrl.startsWith("https://")).toBe(true);
    }
    const envs = BUILTIN_PROVIDER_PRESETS.map((p) => p.apiKeyEnv).filter(Boolean);
    expect(new Set(envs).size).toBe(envs.length);
  });

  test("enabling a relay does not put its unvetted models into auto", async () => {
    process.env.KILO_API_KEY = "k";
    const { events, registry, router } = setup(() => sse(textChunks("x")));
    registry.setProviderEnabled("kilo", true);
    await expect(ask(router, events)).rejects.toThrow(/No usable providers/);
    delete process.env.KILO_API_KEY;
  });

  test("new relays merge into an existing providers.json as disabled entries", () => {
    const registry = new ProviderRegistry();
    registry.removeProvider("kilo");
    registry.save();
    const reloaded = new ProviderRegistry();
    expect(reloaded.getProviderConfig("kilo")).toBeUndefined();
    expect(reloaded.getProviderConfig("llm7")?.enabled).toBe(false);
  });

  test("Cloudflare: splits account_id:token, builds the account URL, flattens null content", async () => {
    process.env.CLOUDFLARE_API_KEY = "acct123:tok456";
    const { calls, events, router } = setup(() => sse(textChunks("cf ok")));
    const res = await streamModelResponse(
      router,
      events,
      { providerId: "cloudflare", modelId: "@cf/openai/gpt-oss-120b" },
      {
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "x", arguments: "{}" }] },
          { role: "tool", content: "r", toolCallId: "t1", toolName: "x" },
        ],
      },
      new AbortController().signal,
      { pinKey: "s:cf" }
    );
    delete process.env.CLOUDFLARE_API_KEY;
    expect(res.assistantText).toBe("cf ok");
    expect(calls[0]!.path).toBe("/client/v4/accounts/acct123/ai/v1/chat/completions");
    expect(calls[0]!.auth).toBe("Bearer tok456");
    const assistant = (calls[0]!.body.messages as Array<{ role: string; content: unknown }>).find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("");
  });

  test("AI Horde: anonymous key, non-streaming JSON, max_tokens floor, text tool protocol", async () => {
    const { calls, events, registry, ledger, router } = setup(() =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>' }, finish_reason: "stop" }],
          usage: { kudos: 3 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    registry.setProviderEnabled("aihorde", true);
    ledger.setToolMode("aihorde", "koboldcpp/test-model", "prompt");
    const res = await streamModelResponse(
      router,
      events,
      { providerId: "aihorde", modelId: "koboldcpp/test-model" },
      {
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "list files" },
        ],
        tools: [{ name: "bash", description: "run", parameters: { type: "object", properties: {} } }],
        maxTokens: 4,
      },
      new AbortController().signal,
      { pinKey: "s:horde" }
    );
    expect(calls[0]!.auth).toBe("Bearer 0000000000");
    expect(calls[0]!.body.stream).toBe(false);
    expect(calls[0]!.body.max_tokens).toBe(16);
    expect(calls[0]!.body.tools).toBeUndefined();
    expect(res.toolCalls[0]?.name).toBe("bash");
    expect(res.usage?.promptTokens).toBeGreaterThan(0);
  });

  test("Puter: native NDJSON protocol, wire model mapping, text tool protocol", async () => {
    process.env.PUTER_AUTH_TOKEN = "ptok";
    const lines = [
      { type: "reasoning", text: "hmm" },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
      { type: "usage", usage: { prompt_tokens: 20, completion_tokens: 2 } },
    ];
    const { calls, events, registry, router } = setup(
      () => sse(lines.map((l) => JSON.stringify(l) + "\n"))
    );
    registry.setProviderEnabled("puter", true);
    const res = await streamModelResponse(
      router,
      events,
      { providerId: "puter", modelId: "gpt-4.1-mini" },
      {
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        tools: [{ name: "bash", description: "run", parameters: { type: "object", properties: {} } }],
      },
      new AbortController().signal,
      { pinKey: "s:puter" }
    );
    delete process.env.PUTER_AUTH_TOKEN;
    expect(res.assistantText).toBe("Hello");
    expect(res.thinkingText).toBe("hmm");
    expect(res.usage?.promptTokens).toBe(20);
    expect(calls[0]!.host).toBe("api.puter.com");
    expect(calls[0]!.path).toBe("/drivers/call");
    const args = (calls[0]!.body as { args: { model: string; messages: Array<{ content: string }> } }).args;
    expect(args.model).toBe("openai:openai/gpt-4.1-mini");
    expect(args.messages[0]!.content).toContain("<tool_call>");
  });

  test("Puter rejects models outside its wire map without a request", async () => {
    process.env.PUTER_AUTH_TOKEN = "ptok";
    const { calls, events, registry, router } = setup(() => sse([]));
    registry.setProviderEnabled("puter", true);
    await expect(
      streamModelResponse(router, events, { providerId: "puter", modelId: "not-a-model" }, { messages: [{ role: "user", content: "x" }] }, new AbortController().signal, { pinKey: "s:p2" })
    ).rejects.toThrow();
    delete process.env.PUTER_AUTH_TOKEN;
    expect(calls.length).toBe(0);
  });
});
