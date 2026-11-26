import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { pruneMessagesDeterministically } from "../../src/context/pruner.ts";
import { Agent } from "../../src/core/agent.ts";
import { EventBus } from "../../src/core/events.ts";
import type { ChatMessage } from "../../src/core/types.ts";
import { RateLimiter } from "../../src/providers/rate-limiter.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { ModelRouter } from "../../src/providers/router.ts";
import { parseOpenAISSEStream, ThinkTagSplitter } from "../../src/providers/sse-parser.ts";
import { SessionStore } from "../../src/session/store.ts";
import { reconstructActiveMessages, renderSessionTree } from "../../src/session/tree.ts";
import { bashTool } from "../../src/tools/bash.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { globTool } from "../../src/tools/glob.ts";
import { grepTool } from "../../src/tools/grep.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { readFileTool } from "../../src/tools/read-file.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";

describe("SSE Parser & ThinkTagSplitter", () => {
  test("splits inline <think> tags across chunk boundaries", () => {
    const splitter = new ThinkTagSplitter();
    const events = [
      ...splitter.push("Hello <thi"),
      ...splitter.push("nk>secret reasoning</thi"),
      ...splitter.push("nk> world!"),
      ...splitter.flush(),
    ];
    const thinking = events.filter((e) => e.type === "thinking_delta").map((e) => e.text).join("");
    const text = events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
    expect(thinking).toBe("secret reasoning");
    expect(text).toBe("Hello  world!");
  });

  test("reassembles fragmented tool_calls SSE chunks", async () => {
    const sse = [
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n`,
      `data: [DONE]\n\n`,
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sse) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const events = [];
    for await (const ev of parseOpenAISSEStream(stream)) events.push(ev);
    const deltas = events.filter((e) => e.type === "tool_call_delta");
    expect(deltas.length).toBe(2);
    expect(deltas.map((d) => d.argumentsDelta).join("")).toBe('{"path":"a.ts"}');
  });
});

describe("Core File, Search & Bash Tools + Checkpoints", () => {
  test("write_file, edit_file, read_file, glob, grep, bash, and /rewind work end-to-end", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-test-"));
    process.env.FORGE_HOME = join(tmp, ".forge-home");
    try {
      const config = createDefaultConfig(tmp);
      const checkpoints = new CheckpointManager("sess-tool-test");
      let cwd = tmp;
      const ctx = {
        workspaceRoot: tmp,
        get cwd() {
          return cwd;
        },
        setCwd: (next: string) => {
          cwd = next;
        },
        config,
        checkpoints,
        sessionNodeId: "node-1",
        signal: new AbortController().signal,
      };

      const wRes = await writeFileTool.execute({ path: "src/app.ts", content: "const x = 1;\nconst y = 2;\n" }, ctx);
      expect(wRes.ok).toBe(true);

      const eRes = await editFileTool.execute(
        { path: "src/app.ts", old_string: "const x = 1;", new_string: "const x = 42;" },
        { ...ctx, sessionNodeId: "node-2" }
      );
      expect(eRes.ok).toBe(true);
      expect(eRes.diff).toContain("+const x = 42;");

      const rRes = await readFileTool.execute({ path: "src/app.ts" }, ctx);
      expect(rRes.ok).toBe(true);
      expect(rRes.output).toContain("1 | const x = 42;");

      const globRes = await globTool.execute({ pattern: "src/**/*.ts" }, ctx);
      expect(globRes.output).toContain("src/app.ts");

      const grepRes = await grepTool.execute({ pattern: "42" }, ctx);
      expect(grepRes.output).toContain("src/app.ts:1:const x = 42;");

      const bashRes = await bashTool.execute({ command: "cd src && pwd" }, ctx);
      expect(bashRes.ok).toBe(true);
      expect(cwd.endsWith("/src")).toBe(true);

      const rewound = checkpoints.rewindNode("node-2");
      expect(rewound.restored.length).toBe(1);
      expect(readFileSync(join(tmp, "src/app.ts"), "utf8")).toContain("const x = 1;");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Tier 1 Pruner & Session Tree", () => {
  test("deduplicates older read_file results and collapses resolved errors", () => {
    const msgs: ChatMessage[] = [
      { role: "tool", toolName: "read_file", content: "old content", metadata: { args: { path: "a.ts" } } },
      { role: "tool", toolName: "bash", content: "Error: failed\nstack", isError: true },
      { role: "tool", toolName: "read_file", content: "new content", metadata: { args: { path: "a.ts" } } },
      { role: "tool", toolName: "bash", content: "all tests passed", isError: false },
      { role: "user", content: "m1" },
      { role: "assistant", content: "m2" },
    ];
    const report = pruneMessagesDeterministically(msgs, 2);
    expect(report.dedupedReads).toBe(1);
    expect(report.purgedErrors).toBe(1);
    expect(report.messages[0]?.content).toContain("deduplicated");
    expect(report.messages[1]?.content).toContain("resolved error collapsed");
  });

  test("session store recovers from truncated JSONL line and reconstructs from compaction", () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-sess-"));
    process.env.FORGE_HOME = join(tmp, ".forge-home");
    try {
      const store = new SessionStore(tmp);
      store.append("user_message", { content: "first" });
      store.append("assistant_message", { content: "reply 1" });
      store.append("compaction", {
        summary: "## Session Intent\nBuild CLI",
        compactedUpToId: "x",
        preTokens: 1000,
        postTokens: 100,
      });
      store.append("user_message", { content: "second" });

      writeFileSync(store.filePath, readFileSync(store.filePath, "utf8") + '{"id":"broken', "utf8");

      const reloaded = new SessionStore(tmp, store.sessionId);
      const active = reconstructActiveMessages(reloaded);
      expect(active.length).toBe(2);
      expect(active[0]?.content).toContain("Build CLI");
      expect(active[1]?.content).toBe("second");

      const treeLines = renderSessionTree(reloaded);
      expect(treeLines.length).toBeGreaterThanOrEqual(4);

      // Test multi-session deletion
      const store2 = new SessionStore(tmp);
      store2.append("user_message", { content: "another session" });
      expect(SessionStore.listSessions(tmp).length).toBe(2);
      const del = SessionStore.deleteSessions(tmp, [store.sessionId, store2.sessionId]);
      expect(del.deleted.length).toBe(2);
      expect(SessionStore.listSessions(tmp).length).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("loads agent.md / AGENTS.md and MEMORY.md into the agent system prompt", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-mem-"));
    process.env.FORGE_HOME = join(tmp, ".forge-home");
    try {
      writeFileSync(join(tmp, "agent.md"), "Always use strict TypeScript.\n", "utf8");
      const config = createDefaultConfig(tmp);
      config.permissionMode = "auto";
      const events = new EventBus();
      const registry = new ProviderRegistry();
      const router = new ModelRouter(registry, events);
      const tools = new ToolRegistry();
      const store = new SessionStore(tmp);
      const checkpoints = new CheckpointManager(store.sessionId);
      const permissions = new PermissionEngine(config);

      // Write durable memory via memory_write tool
      const memRes = await tools.execute(
        "memory_write",
        JSON.stringify({ section: "Architecture", content: "- Zero-dependency ANSI TUI" }),
        {
          workspaceRoot: tmp,
          cwd: tmp,
          setCwd: () => {},
          config,
          checkpoints,
          sessionNodeId: "n1",
          signal: new AbortController().signal,
        },
        permissions
      );
      expect(memRes.ok).toBe(true);

      const loop = new Agent({ config, events, registry, router, tools, permissions, store, checkpoints });
      const sys = loop.getSystemPrompt();
      expect(sys).toContain("Always use strict TypeScript.");
      expect(sys).toContain("Zero-dependency ANSI TUI");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("End-to-End Agent + 429 Failover Integration", () => {
  test("fails over on HTTP 429 and executes tool call loop against mock OpenAI-compatible fetch", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-e2e-"));
    process.env.FORGE_HOME = join(tmp, ".forge-home");
    writeFileSync(join(tmp, "hello.txt"), "Hello from mock test!\n", "utf8");

    let callCount = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      callCount++;
      const url = String(input);
      if (url.includes("/fail/chat/completions")) {
        return new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "60" },
        });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ role: string }> };
      const hasToolResult = body.messages.some((m) => m.role === "tool");

      const chunks = !hasToolResult
        ? [
            `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"read_file","arguments":"{\\"path\\":\\"hello.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n`,
            `data: [DONE]\n\n`,
          ]
        : [
            `data: {"choices":[{"delta":{"content":"Read succeeded: Hello from mock test!"},"finish_reason":"stop"}]}\n\n`,
            `data: {"usage":{"prompt_tokens":120,"completion_tokens":15}}\n\n`,
            `data: [DONE]\n\n`,
          ];

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    const scheme = "http";
    try {
      const config = createDefaultConfig(tmp);
      const events = new EventBus();
      const failovers: string[] = [];
      events.subscribe((e) => {
        if (e.type === "failover") failovers.push(`${e.from}->${e.to}`);
      });

      const registry = new ProviderRegistry();
      registry.addOrUpdateProvider({
        id: "mock-fail",
        name: "Mock Rate-Limited",
        type: "openai-compatible",
        baseUrl: `${scheme}://mock.local/fail`,
        apiKeyRequired: false,
        enabled: true,
      });
      registry.addOrUpdateProvider({
        id: "mock-ok",
        name: "Mock Healthy",
        type: "openai-compatible",
        baseUrl: `${scheme}://mock.local/ok`,
        apiKeyRequired: false,
        enabled: true,
      });
      registry.setFallbackChain([
        { providerId: "mock-fail", modelId: "m1" },
        { providerId: "mock-ok", modelId: "m2" },
      ]);

      const router = new ModelRouter(registry, events);
      const tools = new ToolRegistry();
      const store = new SessionStore(tmp);
      const checkpoints = new CheckpointManager(store.sessionId);
      const permissions = new PermissionEngine(config);

      const loop = new Agent(
        { config, events, registry, router, tools, permissions, store, checkpoints },
        { providerId: "mock-fail", modelId: "m1" }
      );

      const res = await loop.runTurn("Read hello.txt");
      expect(failovers.length).toBeGreaterThanOrEqual(1);
      expect(res.finalText).toContain("Hello from mock test!");
      expect(res.steps).toBe(2);
      expect(callCount).toBeGreaterThanOrEqual(3);

      // Verify TUI provider manager registry helpers (keys, enable/disable, fallback reordering)
      registry.setProviderApiKey("mock-ok", "test-secret-123");
      expect(registry.getProviderCredentialSource(registry.getProviderConfig("mock-ok")!)).toBe("saved");
      registry.setProviderEnabled("mock-fail", false);
      expect(registry.getProviderConfig("mock-fail")?.enabled).toBe(false);

      expect(registry.addToFallbackChain({ providerId: "mock-ok", modelId: "m3" })).toBe(true);
      expect(registry.addToFallbackChain({ providerId: "mock-ok", modelId: "m3" })).toBe(false);
      const movedIdx = registry.moveFallbackItem(2, -1);
      expect(movedIdx).toBe(1);
      expect(registry.getFallbackChain()[1]?.modelId).toBe("m3");
      expect(registry.removeFromFallbackChain(1)).toBe(true);

      registry.clearProviderCredential("mock-ok");
      expect(registry.getProviderCredentialSource(registry.getProviderConfig("mock-ok")!)).toBe("none");
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Permission Engine, Abort & RateLimiter Audit", () => {
  test("auto mode allows simple read-only bash but prompts on chained/redirected commands", () => {
    const config = createDefaultConfig(tmpdir());
    config.permissionMode = "auto";
    const perms = new PermissionEngine(config);

    expect(
      perms.evaluate(
        { toolName: "bash", mutating: true, summary: "bash(git status)", ruleKey: "bash(git status)" },
        "git status"
      )
    ).toBe("allow");
    expect(
      perms.evaluate(
        { toolName: "bash", mutating: true, summary: "bash(ls && touch x)", ruleKey: "bash(ls && touch x)" },
        "ls && touch x"
      )
    ).toBe("prompt");
    expect(
      perms.evaluate(
        { toolName: "bash", mutating: true, summary: "bash(echo hi > a.txt)", ruleKey: "bash(echo hi > a.txt)" },
        "echo hi > a.txt"
      )
    ).toBe("prompt");
  });

  test("permission prompt unblocks immediately when AbortSignal fires", async () => {
    const config = createDefaultConfig(tmpdir());
    config.permissionMode = "manual";
    const perms = new PermissionEngine(config, () => new Promise(() => {}));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);

    const res = await perms.check(
      { toolName: "bash", mutating: true, summary: "bash(node deploy.js)", ruleKey: "bash(node deploy.js)" },
      "node deploy.js",
      ac.signal
    );
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("Cancelled by user");
  });

  test("RateLimiter.recordTokens does not double-count RPM", () => {
    const rl = new RateLimiter();
    rl.recordRequest("prov");
    rl.recordTokens("prov", 500);
    expect(rl.isRateLimited("prov", { rpm: 2 }).limited).toBe(false);
    rl.recordRequest("prov");
    expect(rl.isRateLimited("prov", { rpm: 2 }).limited).toBe(true);
  });
});
