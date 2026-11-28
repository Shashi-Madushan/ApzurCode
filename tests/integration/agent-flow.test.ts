import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorld, lastToolResult, type World } from "./harness.ts";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

describe("agent over a real HTTP provider", () => {
  test("reads, edits and verifies a file across steps", async () => {
    world = createWorld({
      script: (req, i) => {
        if (i === 0) return { toolCalls: [{ name: "read_file", args: { path: "app.ts" } }] };
        if (i === 1) {
          expect(lastToolResult(req)).toContain("const v = 1");
          return { toolCalls: [{ name: "edit_file", args: { path: "app.ts", old_string: "const v = 1", new_string: "const v = 2" } }] };
        }
        if (i === 2) return { toolCalls: [{ name: "bash", args: { command: "cat app.ts" } }] };
        return { text: "Updated v to 2.", usage: { prompt: 50, completion: 5 } };
      },
      configure: (c) => c.permissions.allow.push("bash(cat*)"),
    });
    writeFileSync(join(world.workspace, "app.ts"), "const v = 1\n");

    const res = await world.agent.runTurn("bump v");

    expect(res.finalText).toBe("Updated v to 2.");
    expect(res.steps).toBe(4);
    expect(readFileSync(join(world.workspace, "app.ts"), "utf8")).toBe("const v = 2\n");
    const second = world.provider.requests[1]!;
    expect(second.messages[0]!.role).toBe("system");
    expect(second.messages.filter((m) => m.role === "tool")).toHaveLength(1);
    expect(world.provider.requests[0]!.tools.map((t) => t.function.name)).toContain("edit_file");
  });

  test("a mutating call in plan mode is refused and the model sees the reason", async () => {
    world = createWorld({
      script: (req, i) =>
        i === 0
          ? { toolCalls: [{ name: "write_file", args: { path: "x.txt", content: "nope" } }] }
          : { text: `saw: ${lastToolResult(req).slice(0, 60)}` },
      configure: (c) => (c.permissionMode = "plan"),
    });
    const res = await world.agent.runTurn("write x");
    expect(existsSync(join(world.workspace, "x.txt"))).toBe(false);
    expect(res.finalText.toLowerCase()).toContain("plan");
  });

  test("a tool call cut off by max_tokens is discarded, never executed", async () => {
    world = createWorld({
      script: (_req, i) =>
        i === 0
          ? { toolCalls: [{ name: "write_file", args: '{"path":"cut.txt","content":"par' }], finish: "length" }
          : { text: "recovered" },
    });
    const res = await world.agent.runTurn("write cut");
    expect(existsSync(join(world.workspace, "cut.txt"))).toBe(false);
    expect(res.finalText).toBe("recovered");
  });

  test("fails over from a rate-limited provider and stays on the new one", async () => {
    world = createWorld({
      script: () => ({ status: 429, body: { error: "rate_limited" } }),
      extraProviders: [{ id: "backup", script: (_r, i) => ({ text: `ok ${i}` }) }],
    });
    const first = await world.agent.runTurn("one");
    const second = await world.agent.runTurn("two");
    expect(first.finalText).toBe("ok 0");
    expect(second.finalText).toBe("ok 1");
    expect(world.eventLog).toContain("failover");
    expect(world.provider.requests.length).toBeLessThanOrEqual(2);
  });

  test("a repeated identical call earns a guard note on the next request", async () => {
    let sawGuard = false;
    world = createWorld({
      script: (req, i) => {
        if (JSON.stringify(req.messages).includes("identical arguments")) sawGuard = true;
        return i < 5 ? { toolCalls: [{ name: "list_dir", args: { path: "." } }] } : { text: "done" };
      },
    });
    await world.agent.runTurn("loop");
    expect(sawGuard).toBe(true);
  });
});

describe("subagents over HTTP", () => {
  test("task delegates to a child with its own context and returns the report", async () => {
    world = createWorld({
      script: (req, i) => {
        const isChild = req.system.includes("subagent") || !JSON.stringify(req.tools).includes('"task"');
        if (isChild) return { text: "CHILD REPORT: found 3 files" };
        if (i === 0) return { toolCalls: [{ name: "task", args: { description: "scan", prompt: "count files", subagent_type: "explore" } }] };
        return { text: `parent got: ${lastToolResult(req).slice(0, 40)}` };
      },
    });
    const res = await world.agent.runTurn("delegate");
    expect(res.finalText).toContain("CHILD REPORT");
    const childReq = world.provider.requests.find((r) => !JSON.stringify(r.tools).includes('"task"'));
    expect(childReq).toBeDefined();
    expect(JSON.stringify(childReq!.messages)).not.toContain("delegate");
  });
});

describe("turn token budget", () => {
  test("stops the turn once model and subagent tokens reach the budget", async () => {
    world = createWorld({
      script: () => ({ toolCalls: [{ name: "list_dir", args: { path: "." } }], usage: { prompt: 900, completion: 100 } }),
      configure: (c) => (c.limits.agent.maxTokensPerTurn = 2500),
    });
    const res = await world.agent.runTurn("spin");
    expect(res.steps).toBe(3);
    expect(world.provider.requests).toHaveLength(3);
    expect(world.eventLog).toContain("warning");
  });
});

describe("turn length", () => {
  test("a long task is not cut off by a step limit by default", async () => {
    world = createWorld({
      script: (req) => {
        const done = req.messages.filter((m) => m.role === "tool").length;
        return done < 60 ? { toolCalls: [{ name: "glob", args: { pattern: `step-${done}-*` } }] } : { text: "all 60 steps done" };
      },
    });
    const res = await world.agent.runTurn("long task");
    expect(res.finalText).toBe("all 60 steps done");
    expect(res.steps).toBe(61);
  });

  test("a model stuck repeating itself is stopped without a step limit", async () => {
    world = createWorld({ script: () => ({ toolCalls: [{ name: "read_file", args: { path: "missing.txt" } }] }) });
    const warnings: string[] = [];
    world.events.subscribe((e) => {
      if (e.type === "warning") warnings.push(e.message);
    });
    const res = await world.agent.runTurn("loop");
    expect(res.steps).toBeLessThan(20);
    expect(warnings.some((m) => m.includes("make no progress"))).toBe(true);
  });
});

describe("repeat guard and real progress", () => {
  test("an edit-then-test loop that keeps editing is not stopped", async () => {
    world = createWorld({
      script: (req) => {
        const done = req.messages.filter((m) => m.role === "tool").length;
        if (done >= 25) return { text: "tests pass now" };
        const block = Math.floor(done / 5);
        if (done % 5 !== 0) return { toolCalls: [{ name: "bash", args: { command: ["ls", "pwd", "ls -a", "pwd -P", "ls -l"][block]! } }] };
        return { toolCalls: [{ name: "write_file", args: { path: `f${done}.txt`, content: String(done) } }] };
      },
      configure: (c) => (c.permissionMode = "auto"),
    });
    const res = await world.agent.runTurn("tdd");
    expect(res.finalText).toBe("tests pass now");
  });
});
