import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { getProjectMemoryPath, getSubagentLogsDir } from "../../src/config/paths.ts";
import { Agent } from "../../src/core/agent.ts";
import { EventBus } from "../../src/core/events.ts";
import { parseProfileFile } from "../../src/core/profiles.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { ModelRouter } from "../../src/providers/router.ts";
import { SessionStore } from "../../src/session/store.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

interface Body {
  messages: Array<{ role: string; content: string }>;
  tools?: Array<{ function: { name: string } }>;
}

const encoder = new TextEncoder();

function sse(chunks: string[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const text = (t: string) => sse([`data: {"choices":[{"delta":{"content":${JSON.stringify(t)}},"finish_reason":"stop"}]}\n\n`, "data: [DONE]\n\n"]);

const textWithUsage = (t: string, prompt: number, completion: number) =>
  sse([
    `data: {"choices":[{"delta":{"content":${JSON.stringify(t)}},"finish_reason":"stop"}]}\n\n`,
    `data: {"usage":{"prompt_tokens":${prompt},"completion_tokens":${completion}}}\n\n`,
    "data: [DONE]\n\n",
  ]);

const toolCall = (calls: Array<{ id: string; name: string; args: unknown }>, finish = "tool_calls") =>
  sse([
    `data: {"choices":[{"delta":{"tool_calls":[${calls
      .map((c, i) => `{"index":${i},"id":"${c.id}","function":{"name":"${c.name}","arguments":${JSON.stringify(JSON.stringify(c.args))}}}`)
      .join(",")}]},"finish_reason":"${finish}"}]}\n\n`,
    "data: [DONE]\n\n",
  ]);

async function harness(
  handler: (body: Body, isChild: boolean) => Response | Promise<Response>,
  setup?: (root: string, config: ReturnType<typeof createDefaultConfig>) => void
) {
  const root = mkdtempSync(join(tmpdir(), "forge-agent-"));
  process.env.FORGE_HOME = join(root, ".forge-home");
  const config = createDefaultConfig(root);
  setup?.(root, config);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_i: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Body;
    const sys = body.messages[0]?.content ?? "";
    return handler(body, !sys.startsWith("You are Apzur Code"));
  }) as typeof fetch;

  const events = new EventBus();
  const registry = new ProviderRegistry();
  registry.addOrUpdateProvider({
    id: "mock",
    name: "Mock",
    type: "openai-compatible",
    baseUrl: "http://mock.local/v1",
    apiKeyRequired: false,
    enabled: true,
  });
  registry.setFallbackChain([{ providerId: "mock", modelId: "m1" }]);
  const store = new SessionStore(root);
  const checkpoints = new CheckpointManager(store.sessionId);
  const agent = new Agent(
    { config, events, registry, router: new ModelRouter(registry, events), tools: new ToolRegistry(), permissions: new PermissionEngine(config), store, checkpoints },
    { providerId: "mock", modelId: "m1" }
  );
  return {
    root,
    agent,
    store,
    checkpoints,
    events,
    cleanup: () => {
      globalThis.fetch = originalFetch;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("profile parsing", () => {
  test("parses frontmatter into a profile", () => {
    const p = parseProfileFile(
      "---\nname: reviewer\ndescription: Reviews diffs\ntools: read_file, grep\nmodel: groq/llama-3\nmaxSteps: 7\n---\nYou review code.",
      "fallback"
    )!;
    expect(p.name).toBe("reviewer");
    expect(p.tools).toEqual(["read_file", "grep"]);
    expect(p.model).toEqual({ providerId: "groq", modelId: "llama-3" });
    expect(p.maxSteps).toBe(7);
    expect(p.systemPrompt).toBe("You review code.");
    expect(parseProfileFile("---\nname: x\n---\n", "x")).toBeNull();
  });
});

describe("one Agent class, many profiles", () => {
  test("a custom profile maps to its own system prompt, tools and user task", async () => {
    const seen: Body[] = [];
    const h = await harness(
      (body, isChild) => {
        if (isChild) seen.push(body);
        return text(isChild ? "reviewed" : "done");
      },
      (root) => {
        mkdirSync(join(root, ".forge", "agents"), { recursive: true });
        writeFileSync(join(root, ".forge", "agents", "reviewer.md"), "---\ndescription: Reviews\ntools: read_file\n---\nYou are the reviewer persona.\n");
      }
    );
    try {
      const child = h.agent.spawn("reviewer");
      expect(child.profile.name).toBe("reviewer");
      expect(child.depth).toBe(1);
      const res = await child.run("Review src/a.ts");
      expect(res.ok).toBe(true);
      expect(res.finalText).toBe("reviewed");

      const body = seen[0]!;
      expect(body.messages[0]!.role).toBe("system");
      expect(body.messages[0]!.content).toContain("You are the reviewer persona.");
      expect(body.messages[0]!.content).not.toContain("You are Apzur Code");
      expect(body.messages[1]!.role).toBe("user");
      expect(body.messages[1]!.content).toContain("Review src/a.ts");
      expect(body.tools!.map((t) => t.function.name)).toEqual(["read_file"]);
    } finally {
      h.cleanup();
    }
  });

  test("unknown profile fails the task tool cleanly", async () => {
    const h = await harness((body) =>
      body.messages.some((m) => m.role === "tool")
        ? text("handled")
        : toolCall([{ id: "t1", name: "task", args: { description: "x", prompt: "y", subagent_type: "ghost" } }])
    );
    try {
      await h.agent.runTurn("go");
      const result = h.store.getAllEntries().find((e) => e.type === "tool_result");
      expect((result!.payload as { content: string }).content).toContain('Unknown agent profile "ghost"');
    } finally {
      h.cleanup();
    }
  });

  test("children cannot spawn at the default depth and lose ask_user", async () => {
    const h = await harness(() => text("ok"));
    try {
      const names = (h.agent.spawn("general") as unknown as { deps: { tools: ToolRegistry } }).deps.tools.listSchemas().map((t) => t.name);
      expect(names).not.toContain("task");
      expect(names).not.toContain("ask_user");
      expect(names).toContain("write_file");
    } finally {
      h.cleanup();
    }
  });

  test("max parallel subagents is enforced across the tree", async () => {
    let inFlight = 0;
    let peak = 0;
    const h = await harness(
      async (body, isChild) => {
        if (isChild) {
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 40));
          inFlight--;
          return text("child done");
        }
        return body.messages.some((m) => m.role === "tool")
          ? text("all done")
          : toolCall([
              { id: "a", name: "task", args: { description: "a", prompt: "a" } },
              { id: "b", name: "task", args: { description: "b", prompt: "b" } },
              { id: "c", name: "task", args: { description: "c", prompt: "c" } },
            ]);
      },
      (_root, config) => {
        config.limits.agent.maxParallelSubAgents = 1;
      }
    );
    try {
      const res = await h.agent.runTurn("fan out");
      expect(res.finalText).toBe("all done");
      expect(peak).toBe(1);
      expect(h.store.getAllEntries().filter((e) => e.type === "tool_result")).toHaveLength(3);
    } finally {
      h.cleanup();
    }
  });

  test("subagent file edits are attributed to the parent turn so /rewind undoes them", async () => {
    const h = await harness((body, isChild) => {
      const hasResult = body.messages.some((m) => m.role === "tool");
      if (isChild) {
        return hasResult ? text("wrote it") : toolCall([{ id: "w", name: "write_file", args: { path: "made.txt", content: "hi" } }]);
      }
      return hasResult ? text("done") : toolCall([{ id: "t", name: "task", args: { description: "write", prompt: "write", subagent_type: "general" } }]);
    });
    try {
      await h.agent.runTurn("delegate a write");
      const file = join(h.root, "made.txt");
      expect(existsSync(file)).toBe(true);
      const parentNode = h.store.getAllEntries().find((e) => e.type === "assistant_message")!;
      h.checkpoints.rewindNode(parentNode.id);
      expect(existsSync(file)).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe("loop robustness", () => {
  test("tool calls cut off by the token limit are discarded, not executed", async () => {
    let calls = 0;
    const h = await harness(() => {
      calls++;
      return calls === 1
        ? toolCall([{ id: "w", name: "write_file", args: { path: "partial.txt", content: "x" } }], "length")
        : text("recovered");
    });
    try {
      const res = await h.agent.runTurn("write a big file");
      expect(res.finalText).toBe("recovered");
      expect(existsSync(join(h.root, "partial.txt"))).toBe(false);
      expect(h.store.getAllEntries().some((e) => e.type === "tool_result")).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("the last step is forced to produce a final report without tools", async () => {
    const toolsSeen: Array<number | undefined> = [];
    const h = await harness(
      (body) => {
        toolsSeen.push(body.tools?.length);
        return body.tools?.length ? toolCall([{ id: `c${toolsSeen.length}`, name: "list_dir", args: {} }]) : text("final report");
      },
      (_root, config) => {
        config.limits.agent.maxStepsPerTurn = 3;
      }
    );
    try {
      const res = await h.agent.runTurn("loop forever");
      expect(res.finalText).toBe("final report");
      expect(toolsSeen[toolsSeen.length - 1]).toBeUndefined();
      const stored = h.store.getAllEntries().map((e) => JSON.stringify(e.payload));
      expect(stored.some((p) => p.includes("Step budget"))).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe("subagent accounting and safety", () => {
  test("caps the child report and credits child tokens to the parent", async () => {
    const h = await harness(
      () => textWithUsage("r".repeat(500), 10, 5),
      (_root, config) => {
        config.limits.agent.subAgentReportMaxChars = 50;
      }
    );
    try {
      const res = await h.agent.spawn("explore").run("go");
      expect(res.finalText.length).toBeLessThan(200);
      expect(res.finalText).toContain("report truncated");
      expect(h.agent.getTotalTokens()).toBe(15);
    } finally {
      h.cleanup();
    }
  });

  test("a failed child leaves a transcript on disk", async () => {
    const h = await harness(() => text(""));
    try {
      const res = await h.agent.spawn("explore").run("go");
      expect(res.ok).toBe(false);
      const logPath = /transcript: (.+)\)/.exec(res.error ?? "")?.[1];
      expect(logPath).toBeTruthy();
      expect(existsSync(logPath!)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("a child's session approval does not leak to the main agent or siblings", async () => {
    const config = createDefaultConfig("/work");
    config.permissionMode = "manual";
    let prompts = 0;
    const engine = new PermissionEngine(config, async () => {
      prompts++;
      return "session";
    });
    const req = (agentName?: string) => ({ toolName: "write_file", mutating: true, summary: "w", ruleKey: "write_file(a.ts)", agentName });
    const signal = new AbortController().signal;

    await engine.check(req("explore-1"), undefined, signal);
    await engine.check(req("explore-1"), undefined, signal);
    expect(prompts).toBe(1);
    await engine.check(req(), undefined, signal);
    await engine.check(req("explore-2"), undefined, signal);
    expect(prompts).toBe(3);
  });

  test("runTurn refuses to run re-entrantly", async () => {
    const h = await harness(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return text("slow");
    });
    try {
      const first = h.agent.runTurn("one");
      await expect(h.agent.runTurn("two")).rejects.toThrow("already running");
      await first;
    } finally {
      h.cleanup();
    }
  });

  test("a memory_write lands in the system prompt at the next turn, not mid-turn", async () => {
    const systems: string[] = [];
    const h = await harness(
      (body) => {
        systems.push(body.messages[0]!.content);
        const hasToolResult = body.messages.some((m) => m.role === "tool");
        if (systems.length <= 2 && !hasToolResult) {
          return toolCall([{ id: "m", name: "memory_write", args: { section: "Conv", content: "- prefer bun" } }]);
        }
        return text("saved");
      },
      (_root, config) => {
        config.permissionMode = "auto";
      }
    );
    try {
      await h.agent.runTurn("remember this");
      // The prefix stays stable within the turn so the provider cache survives the step loop.
      expect(systems[0]).not.toContain("prefer bun");
      expect(systems[1]).not.toContain("prefer bun");
      // The next turn's first request carries the updated memory (one cache break per write).
      await h.agent.runTurn("continue");
      expect(systems[2]).toContain("prefer bun");
    } finally {
      h.cleanup();
    }
  });

  test("every subagent keeps its transcript under the session's log directory", async () => {
    const h = await harness(() => textWithUsage("child ok", 10, 5));
    try {
      const res = await h.agent.spawn("explore").run("go");
      expect(res.ok).toBe(true);
      const dir = getSubagentLogsDir(h.store.sessionId);
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^explore-\d+-\d+\.jsonl$/);
      expect(readFileSync(join(dir, files[0]!), "utf8")).toContain("session_meta");
    } finally {
      h.cleanup();
    }
  });

  test("the todo list survives compaction", async () => {
    const bodies: string[][] = [];
    const h = await harness(
      (body) => {
        bodies.push(body.messages.map((m) => m.content));
        if (bodies.length <= 2) {
          const hasToolResult = body.messages.some((m) => m.role === "tool");
          return hasToolResult
            ? text("turn done")
            : toolCall([{ id: "t1", name: "todo_write", args: { todos: [{ content: "step one", status: "in_progress" }, { content: "step two", status: "pending" }] } }]);
        }
        return text("turn done");
      }
    );
    try {
      h.store.append("user_message", { content: "filler ".repeat(600) });
      h.store.append("assistant_message", { content: "filler ".repeat(600) });
      await h.agent.runTurn("start");
      const msg = await h.agent.manualCompact();
      expect(msg).toContain("Compacted context");
      await h.agent.runTurn("continue");
      const note = bodies[bodies.length - 1]![bodies[bodies.length - 1]!.length - 1]!;
      expect(note).toContain("Todo list carried across compaction");
      expect(note).toContain("step one");
      expect(note).toContain("[~] step one");
    } finally {
      h.cleanup();
    }
  });
});

describe("memory consolidation at compaction", () => {
  const summaryText =
    "## Session Intent\nwork\n\n## Durable Project Memory\n- Router pins only clear at cache breaks\n\n## Current State & Exact Next Step\nnone";

  function bigHistory(h: Awaited<ReturnType<typeof harness>>): void {
    h.store.append("user_message", { content: "filler ".repeat(600) });
    h.store.append("assistant_message", { content: "filler ".repeat(600) });
  }

  test("auto mode promotes the durable notes into project memory and strips the section", async () => {
    const h = await harness(
      (body) => {
        const sys = body.messages[0]!.content;
        return sys.startsWith("You are a precision technical context compactor") ? text(summaryText) : text("ok");
      },
      (_root, config) => {
        config.permissionMode = "auto";
      }
    );
    try {
      bigHistory(h);
      expect(await h.agent.manualCompact()).toContain("Compacted context");
      const mem = readFileSync(getProjectMemoryPath(h.root), "utf8");
      expect(mem).toContain("## Consolidated");
      expect(mem).toContain("- Router pins only clear at cache breaks");
      const payload = h.store.getAllEntries().find((e) => e.type === "compaction")!.payload as { summary: string };
      expect(payload.summary).not.toContain("Durable Project Memory");
    } finally {
      h.cleanup();
    }
  });

  test("outside auto mode the promotion waits for permission and is skipped without a prompt fn", async () => {
    const h = await harness(() => text(summaryText));
    try {
      bigHistory(h);
      expect(await h.agent.manualCompact()).toContain("Compacted context");
      expect(existsSync(getProjectMemoryPath(h.root))).toBe(false);
      const payload = h.store.getAllEntries().find((e) => e.type === "compaction")!.payload as { summary: string };
      expect(payload.summary).toContain("Durable Project Memory");
    } finally {
      h.cleanup();
    }
  });

  test("compaction.consolidateMemory = false disables promotion entirely", async () => {
    const h = await harness(
      () => text(summaryText),
      (_root, config) => {
        config.permissionMode = "auto";
        config.compaction.consolidateMemory = false;
      }
    );
    try {
      bigHistory(h);
      expect(await h.agent.manualCompact()).toContain("Compacted context");
      expect(existsSync(getProjectMemoryPath(h.root))).toBe(false);
      const payload = h.store.getAllEntries().find((e) => e.type === "compaction")!.payload as { summary: string };
      expect(payload.summary).toContain("Durable Project Memory");
    } finally {
      h.cleanup();
    }
  });
});
