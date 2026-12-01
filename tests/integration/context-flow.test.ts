import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getMemoryPath } from "../../src/memory/memory-store.ts";
import { progressMarker } from "../../src/session/progress.ts";
import { createWorld, type World } from "./harness.ts";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const memory = (w: World) => {
  try {
    return readFileSync(getMemoryPath("project", w.workspace), "utf8");
  } catch {
    return "";
  }
};
const recentWork = (w: World) => memory(w).split("\n").filter((l) => l.startsWith("- ") && l.includes("(t:"));
const write = (path: string) => ({ toolCalls: [{ name: "write_file", args: { path, content: "x\n" } }] });

describe("project state in the prompt", () => {
  test("carries the state after the memory, and the guidance, unchanged for the whole turn", async () => {
    world = createWorld({ script: (_r, i) => (i === 0 ? write("made.txt") : { text: "Done." }) });
    await world.agent.runTurn("go");
    const [first, second] = world.provider.requests;
    expect(first!.system).toBe(second!.system);
    expect(first!.system).toContain("# Memory and project state");
    expect(first!.system).toContain("Use recall to look up earlier threads");
    expect(first!.system).not.toContain("# Project state"); // nothing to report in an empty workspace
    expect(first!.tools.some((t) => t.function.name === "recall")).toBe(true);
  });

  test("shows earlier threads of the project", async () => {
    world = createWorld({ script: () => ({ text: "Search is in." }) });
    await world.agent.runTurn("Add search");
    const { SessionStore } = await import("../../src/session/store.ts");
    // a second thread in the same project sees the first one
    const w2 = world;
    const s2 = new SessionStore(w2.workspace);
    s2.append("user_message", { content: "next" });
    const { buildProjectState } = await import("../../src/session/project-state.ts");
    const block = buildProjectState(w2.workspace, s2.sessionId, [], Date.now());
    expect(block).toContain('"Add search"');
    expect(block).toContain("finished");
  });
});

describe("progress log", () => {
  test("a turn that changes files logs one line per thread and updates it", async () => {
    world = createWorld({
      script: (_r, i) => [write("one.txt"), { text: "**Added** the first file. It has more detail." }, write("two.txt"), { text: "Added the second file." }][i]!,
      configure: (c) => (c.verify = false),
    });
    await world.agent.runTurn("make one file");
    const tag = progressMarker(world.store.sessionId);
    const today = new Date().toISOString().slice(0, 10);
    expect(recentWork(world)).toEqual([`- ${today} "make one file": Added the first file. Files: one.txt. Checks: not run. ${tag}`]);

    await world.agent.runTurn("and another");
    expect(recentWork(world)).toEqual([`- ${today} "make one file": Added the second file. Files: one.txt, two.txt. Checks: not run. ${tag}`]);
    expect(memory(world)).toContain("## Recent work\n");
  });

  test("records passed and failed checks", async () => {
    for (const [command, label] of [["exit 1", "failed"], ["true", "passed"]] as const) {
      world = createWorld({
        script: (_r, i) => (i === 0 ? write("a.txt") : { text: "Wrote it." }),
        configure: (c) => (c.verify = [command]),
      });
      await world.agent.runTurn("write a");
      const lines = recentWork(world);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`Files: a.txt. Checks: ${label}. (t:`);
      world.cleanup();
      world = undefined;
    }
  });

  test("quiet turns, the off switch and AI-DLC stage turns write nothing", async () => {
    world = createWorld({ script: () => ({ text: "Just an answer." }) });
    await world.agent.runTurn("question");
    expect(memory(world)).toBe("");
    world.cleanup();

    world = createWorld({ script: (_r, i) => (i === 0 ? write("a.txt") : { text: "Wrote." }), configure: (c) => (c.recordProgress = false) });
    await world.agent.runTurn("go");
    expect(memory(world)).toBe("");
    world.cleanup();

    world = createWorld({ script: (_r, i) => (i === 0 ? write("a.txt") : { text: "Wrote." }) });
    await world.agent.runTurn("# AI-DLC stage: Requirements analysis (requirements-analysis)");
    expect(memory(world)).toBe("");
  });

  test("completed todos count as progress", async () => {
    world = createWorld({
      script: (_r, i) => (i === 0 ? { toolCalls: [{ name: "todo_write", args: { todos: [{ content: "plan it", status: "completed" }] } }] } : { text: "Planned." }),
    });
    await world.agent.runTurn("plan");
    expect(recentWork(world)[0]).toContain(": Planned. Files: none. Checks: not run. (t:");
  });
});

describe("recall in a turn", () => {
  test("runs without a permission prompt in plan mode", async () => {
    world = createWorld({
      script: (_r, i) => (i === 0 ? { toolCalls: [{ name: "recall", args: { query: "zebra" } }] } : { text: "Found." }),
      configure: (c) => (c.permissionMode = "plan"),
    });
    await world.agent.runTurn("look");
    const tool = world.provider.requests[1]!.messages.find((m) => m.role === "tool");
    expect(String(tool?.content)).toContain('No past thread in this project mentions "zebra"');
  });
});
