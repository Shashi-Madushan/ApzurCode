import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorld, type RecordedRequest, type World } from "./harness.ts";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const isCompaction = (req: RecordedRequest) => req.system.includes("context compactor");
const FACTS = ["tests/billing.test.ts", "use SQLite", "never touch prod.env"];

describe("compaction probes", () => {
  test("planted facts reach the summarizer and survive in later requests", async () => {
    let compactionInput = "";
    world = createWorld({
      contextWindow: 20_000,
      script: (req) => {
        if (isCompaction(req)) {
          compactionInput = JSON.stringify(req.messages);
          return { text: `## Summary\nFailing test: ${FACTS[0]}. Decision: ${FACTS[1]}. Constraint: ${FACTS[2]}.`, usage: { prompt: 500, completion: 60 } };
        }
        const last = req.messages[req.messages.length - 1]!;
        if (last.role === "user" && String(last.content).includes("read the big files")) {
          return { toolCalls: [{ name: "read_file", args: { path: "big1.txt" } }, { name: "read_file", args: { path: "big2.txt" } }] };
        }
        return { text: "ack", usage: { prompt: 16_000, completion: 10 } };
      },
    });
    const filler = Array.from({ length: 900 }, (_, i) => `line ${i}: lorem ipsum dolor sit amet consectetur`).join("\n");
    writeFileSync(join(world.workspace, "big1.txt"), filler);
    writeFileSync(join(world.workspace, "big2.txt"), filler);

    await world.agent.runTurn(`Context: failing test is ${FACTS[0]}; decision: ${FACTS[1]}; constraint: ${FACTS[2]}.`);
    await world.agent.runTurn("read the big files");
    await world.agent.runTurn("what do we know?");
    await world.agent.runTurn("anything else?");

    const compactions = world.provider.requests.filter(isCompaction);
    expect(compactions.length).toBeGreaterThanOrEqual(1);
    for (const f of FACTS) expect(compactionInput).toContain(f);

    const after = world.provider.requests[world.provider.requests.length - 1]!;
    expect(after.messages.some((m) => String(m.content).includes("[Session Compaction Summary"))).toBe(true);
    for (const f of FACTS) expect(JSON.stringify(after.messages)).toContain(f);
    expect(JSON.stringify(after.messages)).not.toContain("line 899");
  });

  test("a provider context-overflow error triggers one emergency compaction and the turn completes", async () => {
    let overflowed = false;
    world = createWorld({
      contextWindow: 20_000,
      script: (req) => {
        if (isCompaction(req)) return { text: "## Summary\nshort", usage: { prompt: 100, completion: 10 } };
        if (!overflowed && JSON.stringify(req.messages).includes("final turn")) {
          overflowed = true;
          return { status: 400, body: { error: { message: "This model's maximum context length is exceeded", code: "context_length_exceeded" } } };
        }
        return { text: "fine" };
      },
    });
    const pad = "background detail ".repeat(400);
    for (let i = 0; i < 6; i++) await world.agent.runTurn(`turn ${i}: ${pad}`);
    const res = await world.agent.runTurn("final turn");
    expect(res.finalText).toBe("fine");
    expect(overflowed).toBe(true);
    expect(world.provider.requests.some(isCompaction)).toBe(true);
  });
});

describe("session repair", () => {
  test("an interrupted tool call is repaired so the next request has no orphan", async () => {
    world = createWorld({ script: () => ({ text: "ok" }) });
    world.store.append("user_message", { content: "start" });
    world.store.append("assistant_message", {
      content: "",
      toolCalls: [{ id: "orphan_1", name: "read_file", arguments: '{"path":"a"}' }],
    });
    await world.agent.runTurn("continue");
    const req = world.provider.requests[0]!;
    const calls = req.messages.flatMap((m) => ((m as { tool_calls?: Array<{ id: string }> }).tool_calls ?? []).map((t) => t.id));
    const results = req.messages.filter((m) => m.role === "tool").map((m) => (m as { tool_call_id?: string }).tool_call_id);
    expect(calls).toContain("orphan_1");
    expect(results).toContain("orphan_1");
  });
});
