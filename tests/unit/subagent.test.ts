import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { Agent } from "../../src/core/agent.ts";
import { EventBus, type AgentEvent } from "../../src/core/events.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { ModelRouter } from "../../src/providers/router.ts";
import { SessionStore } from "../../src/session/store.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

function sse(chunks: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("SubAgent", () => {
  test("task tool spawns an isolated, read-only child and returns only its report", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-sub-"));
    process.env.FORGE_HOME = join(tmp, ".forge-home");
    const originalFetch = globalThis.fetch;
    const childToolNames: string[][] = [];

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
        tools?: Array<{ function: { name: string } }>;
      };
      const isChild = body.messages[0]?.content.includes("exploration subagent");
      if (isChild) {
        childToolNames.push((body.tools ?? []).map((t) => t.function.name));
        return sse([
          `data: {"choices":[{"delta":{"content":"CHILD REPORT"},"finish_reason":"stop"}]}\n\n`,
          `data: {"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n`,
          `data: [DONE]\n\n`,
        ]);
      }
      const hasToolResult = body.messages.some((m) => m.role === "tool");
      return hasToolResult
        ? sse([
            `data: {"choices":[{"delta":{"content":"parent done"},"finish_reason":"stop"}]}\n\n`,
            `data: [DONE]\n\n`,
          ])
        : sse([
            `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"t1","function":{"name":"task","arguments":"{\\"description\\":\\"look\\",\\"prompt\\":\\"inspect\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n`,
            `data: [DONE]\n\n`,
          ]);
    }) as typeof fetch;

    try {
      const config = createDefaultConfig(tmp);
      const events = new EventBus();
      const seen: AgentEvent[] = [];
      events.subscribe((e) => seen.push(e));

      const registry = new ProviderRegistry();
      registry.addOrUpdateProvider({
        id: "mock",
        name: "Mock",
        type: "openai-compatible",
        baseUrl: "http://mock.local/ok",
        apiKeyRequired: false,
        enabled: true,
      });
      registry.setFallbackChain([{ providerId: "mock", modelId: "m1" }]);

      const store = new SessionStore(tmp);
      const loop = new Agent(
        {
          config,
          events,
          registry,
          router: new ModelRouter(registry, events),
          tools: new ToolRegistry(),
          permissions: new PermissionEngine(config),
          store,
          checkpoints: new CheckpointManager(store.sessionId),
        },
        { providerId: "mock", modelId: "m1" }
      );

      const res = await loop.runTurn("delegate it");
      expect(res.finalText).toBe("parent done");

      // Child ran with a read-only toolset and cannot spawn further children
      expect(childToolNames).toHaveLength(1);
      expect(childToolNames[0]).toEqual(expect.arrayContaining(["read_file", "glob", "grep"]));
      expect(childToolNames[0]).not.toContain("write_file");
      expect(childToolNames[0]).not.toContain("bash");
      expect(childToolNames[0]).not.toContain("task");

      // Parent only sees the child's final report, plus lifecycle events (not child deltas)
      const toolResult = store.getAllEntries().find((e) => e.type === "tool_result");
      expect((toolResult?.payload as { content: string }).content).toContain("CHILD REPORT");
      expect(seen.map((e) => e.type)).toEqual(expect.arrayContaining(["subagent_start", "subagent_end"]));
      expect(seen.filter((e) => e.type === "turn_start")).toHaveLength(1);

      // Child session is in-memory only: only the parent's session file exists
      expect(SessionStore.listSessions(tmp)).toHaveLength(1);

      // Direct instance API + nesting guard
      const direct = loop.spawn("explore", { description: "x" });
      expect(direct.depth).toBe(1);
      expect(direct.status).toBe("idle");
      const out = await direct.run("y");
      expect(out.ok).toBe(true);
      expect(out.finalText).toBe("CHILD REPORT");
      await expect(direct.run("y")).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("a queued or running subagent can be stopped alone, and aborting the main agent stops the rest", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "azcode-stop-"));
    process.env.APZUR_HOME = join(tmp, ".home");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
        },
      });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    try {
      const config = createDefaultConfig(tmp);
      config.limits.agent.maxParallelSubAgents = 1;
      const events = new EventBus();
      const seen: AgentEvent[] = [];
      events.subscribe((e) => seen.push(e));
      const registry = new ProviderRegistry();
      registry.addOrUpdateProvider({ id: "mock", name: "Mock", type: "openai-compatible", baseUrl: "http://mock.local/ok", apiKeyRequired: false, enabled: true });
      registry.setFallbackChain([{ providerId: "mock", modelId: "m1" }]);
      const store = new SessionStore(tmp);
      const main = new Agent(
        { config, events, registry, router: new ModelRouter(registry, events), tools: new ToolRegistry(), permissions: new PermissionEngine(config), store, checkpoints: new CheckpointManager(store.sessionId) },
        { providerId: "mock", modelId: "m1" }
      );

      const first = main.spawn("explore", { description: "first" });
      const second = main.spawn("explore", { description: "second" });
      const firstRun = first.run("a");
      const secondRun = second.run("b");
      for (let i = 0; i < 50 && first.status !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
      expect(first.status).toBe("running");

      expect(main.stopSubagent(second.id)).toBe(true);
      const secondRes = await secondRun;
      expect(secondRes.aborted).toBe(true);
      expect(seen.find((e) => e.type === "subagent_end" && e.id === second.id)).toMatchObject({ aborted: true });
      expect(first.status).toBe("running");

      main.abort();
      expect((await firstRun).aborted).toBe(true);
      expect(main.stopSubagent(first.id)).toBe(false);
      expect(main.stopSubagent("agent_unknown")).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      delete process.env.APZUR_HOME;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
