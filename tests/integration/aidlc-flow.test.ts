import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runAidlc } from "../../src/aidlc/driver.ts";
import { STAGES } from "../../src/aidlc/stages.ts";
import { createWorld, type RecordedRequest, type World } from "./harness.ts";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

function stageOf(req: RecordedRequest) {
  const users = req.messages.filter((m) => m.role === "user");
  const last = [...users].reverse().find((m) => String(m.content).includes("# AI-DLC stage:"));
  if (!last) return null;
  const stage = STAGES.find((s) => String(last.content).includes(`# AI-DLC stage: ${s.title}`))!;
  const idx = req.messages.indexOf(last);
  const answered = req.messages.slice(idx).some((m) => m.role === "tool");
  return { stage, answered };
}

describe("AI-DLC over the real agent loop", () => {
  test("a scripted model writes each stage artifact and the driver walks the gates", async () => {
    world = createWorld({
      script: (req) => {
        const cur = stageOf(req)!;
        if (!cur.answered) {
          return { toolCalls: [{ name: "write_file", args: { path: cur.stage.output, content: `# ${cur.stage.title}\nDone.\n` } }] };
        }
        return { text: `${cur.stage.title} written.`, usage: { prompt: 40, completion: 5 } };
      },
      configure: (c) => (c.permissionMode = "accept-edits"),
    });
    const asked: string[] = [];
    const res = await runAidlc(
      {
        root: world.workspace,
        runStage: (prompt) => world!.agent.runTurn(prompt),
        ask: async (q) => {
          asked.push(q);
          return "approve";
        },
        say: () => undefined,
      },
      "add a health endpoint"
    );

    expect(res.completed).toBe(true);
    for (const s of STAGES) expect(existsSync(join(world.workspace, s.output))).toBe(true);
    expect(asked).toHaveLength(2);
    const state = readFileSync(join(world.workspace, "aidlc-docs/aidlc-state.md"), "utf8");
    expect(state).toContain("**Current stage**: complete");
    const firstRequest = world.provider.requests[0]!;
    expect(firstRequest.system).toContain("Apzur Code");
    expect(String(firstRequest.messages.at(-1)!.content)).toContain("Original request: add a health endpoint");
  });
});
