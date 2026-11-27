import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { Agent } from "../../src/core/agent.ts";
import { EventBus } from "../../src/core/events.ts";
import { SharedMemory } from "../../src/memory/shared-memory.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { ModelRouter } from "../../src/providers/router.ts";
import { SessionStore } from "../../src/session/store.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { sharedMemoryTool } from "../../src/tools/shared-memory.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

function toolCtx(shared?: SharedMemory, agentName?: string) {
  return {
    workspaceRoot: "/tmp",
    cwd: "/tmp",
    setCwd: () => undefined,
    config: createDefaultConfig("/tmp"),
    checkpoints: new CheckpointManager("sm"),
    sessionNodeId: "n",
    signal: new AbortController().signal,
    sharedMemory: shared,
    agentName,
  } as Parameters<typeof sharedMemoryTool.execute>[1];
}

describe("SharedMemory", () => {
  test("set, get, list and delete with caps", () => {
    const shared = new SharedMemory(undefined, {
      ...createDefaultConfig("/tmp").limits.memory,
      maxSharedEntries: 3,
      maxSharedValueChars: 20,
    });
    shared.set("long", "x".repeat(40), "main");
    expect(shared.get("long")!.value.endsWith("[truncated]")).toBe(true);

    shared.set("a", "1", "main");
    shared.set("b", "2", "main");
    shared.set("c", "3", "main");
    shared.set("d", "4", "main"); // maxSharedEntries=3 evicts "long" then "a"
    expect(shared.get("long")).toBeUndefined();
    expect(shared.list().map((e) => e.key)).toEqual(["b", "c", "d"]);

    expect(shared.delete("b", "main")).toBe(true);
    expect(shared.delete("b", "main")).toBe(false);
  });

  test("changesSince skips own writes and collapses keys to their latest version", () => {
    const shared = new SharedMemory();
    shared.set("finding", "v1", "main");
    shared.set("finding", "v2", "main");
    shared.set("other", "x", "explore-1");
    const toChild = shared.changesSince("explore-1", 0);
    expect(toChild.map((e) => `${e.key}=${e.value}`)).toEqual(["finding=v2"]);
    const toParent = shared.changesSince("main", 0);
    expect(toParent.map((e) => e.key)).toEqual(["other"]);
    // after catching up, nothing new
    expect(shared.changesSince("main", shared.currentVersion())).toEqual([]);
  });

  test("the board is journaled in the session tree and rebuilt on resume, fork and rewind", () => {
    const root = mkdtempSync(join(tmpdir(), "forge-sm-"));
    process.env.FORGE_HOME = join(root, "home");
    try {
      const store = new SessionStore(root);
      const shared = new SharedMemory(store);
      shared.set("auth", "uses oauth device flow", "main");
      shared.set("blocker", "tests red on main", "explore-1");
      shared.delete("blocker", "explore-1");

      const resumed = new SharedMemory(store);
      expect(resumed.list().map((e) => e.key)).toEqual(["auth"]);
      expect(resumed.get("auth")!.agent).toBe("main");

      const forkedStore = store.forkToNewSession(root);
      expect(new SharedMemory(forkedStore).get("auth")).toBeDefined();

      // Rewinding HEAD to before the writes empties the board.
      const firstNode = store.getAllEntries()[0]!.id;
      store.setLeafId(firstNode);
      const rewound = new SharedMemory(store);
      expect(rewound.list()).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("shared_memory tool", () => {
  test("routes each action and fails cleanly without a board", async () => {
    const shared = new SharedMemory();
    const set = await sharedMemoryTool.execute({ action: "set", key: "api", value: "v2 endpoint" }, toolCtx(shared, "explore-2"));
    expect(set.ok).toBe(true);
    const list = await sharedMemoryTool.execute({ action: "list" }, toolCtx(shared, "main"));
    expect(list.output).toContain("- api (by explore-2): v2 endpoint");
    const get = await sharedMemoryTool.execute({ action: "get", key: "api" }, toolCtx(shared));
    expect(get.output).toContain("v2 endpoint");
    const missing = await sharedMemoryTool.execute({ action: "get", key: "nope" }, toolCtx(shared));
    expect(missing.ok).toBe(false);
    const noBoard = await sharedMemoryTool.execute({ action: "list" }, toolCtx(undefined));
    expect(noBoard.ok).toBe(false);
    const empty = await sharedMemoryTool.execute({ action: "set", key: "", value: "x" }, toolCtx(shared));
    expect(empty.ok).toBe(false);
  });
});

const encoder = new TextEncoder();
const sse = (chunks: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(encoder.encode(chunk));
        c.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
const text = (t: string) => sse([`data: {"choices":[{"delta":{"content":${JSON.stringify(t)}},"finish_reason":"stop"}]}\n\n`, "data: [DONE]\n\n"]);
const toolCall = (calls: Array<{ id: string; name: string; args: unknown }>) =>
  sse([
    `data: {"choices":[{"delta":{"tool_calls":[${calls
      .map((c, i) => `{"index":${i},"id":"${c.id}","function":{"name":"${c.name}","arguments":${JSON.stringify(JSON.stringify(c.args))}}}`)
      .join(",")}]},"finish_reason":"tool_calls"}]}\n\n`,
    "data: [DONE]\n\n",
  ]);

interface Body {
  messages: Array<{ role: string; content: string }>;
}

function isChild(body: Body): boolean {
  const sys = body.messages[0]?.content ?? "";
  return sys.includes("subagent");
}

describe("shared task memory across the agent tree", () => {
  test("a child sees the parent's board at its first step and the parent sees the child's posts", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-sm-agent-"));
    process.env.FORGE_HOME = join(root, "home");
    const originalFetch = globalThis.fetch;
    const parentBodies: Body[] = [];
    const childBodies: Body[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Body;
      const child = isChild(body);
      (child ? childBodies : parentBodies).push(body);
      const hasToolResult = body.messages.some((m) => m.role === "tool");
      if (child) {
        return hasToolResult
          ? text("child report done")
          : toolCall([{ id: "p1", name: "shared_memory", args: { action: "set", key: "api-shape", value: "v2 pagination" } }]);
      }
      if (parentBodies.length === 1) {
        return toolCall([{ id: "t1", name: "task", args: { description: "research", prompt: "look at the api", subagent_type: "explore" } }]);
      }
      return text("parent done");
    }) as typeof fetch;

    try {
      const config = createDefaultConfig(root);
      const events = new EventBus();
      const registry = new ProviderRegistry();
      registry.addOrUpdateProvider({ id: "mock", name: "Mock", type: "openai-compatible", baseUrl: "http://mock.local/v1", apiKeyRequired: false, enabled: true });
      registry.setFallbackChain([{ providerId: "mock", modelId: "m1" }]);
      const store = new SessionStore(root);
      const agent = new Agent(
        { config, events, registry, router: new ModelRouter(registry, events), tools: new ToolRegistry(), permissions: new PermissionEngine(config), store, checkpoints: new CheckpointManager(store.sessionId) },
        { providerId: "mock", modelId: "m1" }
      );

      const res = await agent.runTurn("research the api");
      expect(res.finalText).toBe("parent done");

      // The child's first request carries the parent's earlier posts (none yet, but the board is wired),
      // and the parent's next step receives the child's post.
      const parentSecond = parentBodies[1]!;
      const injected = parentSecond.messages[parentSecond.messages.length - 1]!.content;
      expect(injected).toContain("Shared task memory");
      expect(injected).toContain("api-shape");
      expect(injected).toContain("v2 pagination");
      expect(injected).toMatch(/\(by explore-\d+\)/);

      // The board is journaled in the parent's session and survives resume.
      const resumed = new SharedMemory(new SessionStore(root, store.sessionId));
      expect(resumed.get("api-shape")!.value).toBe("v2 pagination");
      expect(resumed.get("api-shape")!.agent).toMatch(/^explore-\d+$/);
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a child's first step includes what the parent posted before spawning it", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-sm-agent2-"));
    process.env.FORGE_HOME = join(root, "home");
    const originalFetch = globalThis.fetch;
    const childBodies: Body[] = [];
    let parentStep = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Body;
      if (isChild(body)) {
        childBodies.push(body);
        return text("done");
      }
      parentStep++;
      if (parentStep === 1) {
        return toolCall([{ id: "s1", name: "shared_memory", args: { key: "env", value: "node 22 required" } }]);
      }
      if (parentStep === 2) {
        return toolCall([{ id: "t1", name: "task", args: { description: "check", prompt: "check env", subagent_type: "explore" } }]);
      }
      return text("parent done");
    }) as typeof fetch;

    try {
      const config = createDefaultConfig(root);
      const events = new EventBus();
      const registry = new ProviderRegistry();
      registry.addOrUpdateProvider({ id: "mock", name: "Mock", type: "openai-compatible", baseUrl: "http://mock.local/v1", apiKeyRequired: false, enabled: true });
      registry.setFallbackChain([{ providerId: "mock", modelId: "m1" }]);
      const store = new SessionStore(root);
      const agent = new Agent(
        { config, events, registry, router: new ModelRouter(registry, events), tools: new ToolRegistry(), permissions: new PermissionEngine(config), store, checkpoints: new CheckpointManager(store.sessionId) },
        { providerId: "mock", modelId: "m1" }
      );
      const res = await agent.runTurn("check the env");
      expect(res.finalText).toBe("parent done");

      const childFirst = childBodies[0]!;
      const note = childFirst.messages[childFirst.messages.length - 1]!.content;
      expect(note).toContain("Shared task memory");
      expect(note).toContain("env");
      expect(note).toContain("node 22 required");
      expect(note).toContain("(by main)");
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
