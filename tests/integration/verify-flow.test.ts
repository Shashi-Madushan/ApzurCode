import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorld, type World } from "./harness.ts";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const userText = (req: { messages: Array<{ role: string; content?: unknown }> }) =>
  req.messages.filter((m) => m.role === "user").map((m) => String(m.content)).join("\n");

describe("verify after edits", () => {
  test("a failing check goes back to the model, which fixes it before finishing", async () => {
    world = createWorld({
      script: (req, i) => {
        if (i === 0) return { toolCalls: [{ name: "write_file", args: { path: "app.ts", content: "x\n" } }] };
        if (i === 1) return { text: "done" };
        if (i === 2) {
          expect(userText(req)).toContain("[verify]");
          return { toolCalls: [{ name: "write_file", args: { path: "ok.txt", content: "ok\n" } }] };
        }
        return { text: "fixed" };
      },
      configure: (c) => (c.verify = ["test -f ok.txt"]),
    });
    const res = await world.agent.runTurn("make app");
    expect(res.finalText).toBe("fixed");
    expect(world.provider.requests).toHaveLength(4);
  });

  test("gives up after two rounds instead of looping", async () => {
    world = createWorld({
      script: (_req, i) => (i === 0 ? { toolCalls: [{ name: "write_file", args: { path: "a.txt", content: "a\n" } }] } : { text: `try ${i}` }),
      configure: (c) => (c.verify = ["exit 1"]),
    });
    const res = await world.agent.runTurn("edit");
    expect(res.steps).toBe(4);
    expect(world.provider.requests).toHaveLength(4);
  });

  test("a turn that edits nothing runs no checks", async () => {
    world = createWorld({
      script: () => ({ text: "just talking" }),
      configure: (c) => (c.verify = ["exit 1"]),
    });
    const res = await world.agent.runTurn("hello");
    expect(res.steps).toBe(1);
  });

  test("verify false disables the checks", async () => {
    world = createWorld({
      script: (_req, i) => (i === 0 ? { toolCalls: [{ name: "write_file", args: { path: "a.txt", content: "a\n" } }] } : { text: "done" }),
      configure: (c) => (c.verify = false),
    });
    const res = await world.agent.runTurn("edit");
    expect(res.steps).toBe(2);
  });

  test("a file attached with @ counts as read, so it can be edited at once", async () => {
    world = createWorld({
      script: (_req, i) =>
        i === 0
          ? { toolCalls: [{ name: "edit_file", args: { path: "m.ts", old_string: "one", new_string: "two" } }] }
          : { text: "edited" },
      configure: (c) => (c.verify = false),
    });
    const file = join(world.workspace, "m.ts");
    writeFileSync(file, "one\n");
    world.agent.noteRead(file, "one\n");
    await world.agent.runTurn("change it");
    expect(readFileSync(file, "utf8")).toBe("two\n");
  });

  test("the reviewer subagent can read the diff but cannot write or run other commands", async () => {
    world = createWorld({ script: () => ({ text: "x" }), configure: (c) => (c.verify = false) });
    const reviewer = world.agent.spawn("reviewer");
    expect(reviewer.getWriteScope()).toEqual([]);
    expect(reviewer.getBashReadOnly()).toBe(true);
  });
});
