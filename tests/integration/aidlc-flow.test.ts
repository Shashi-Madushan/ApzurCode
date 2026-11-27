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

const ROUTING: Record<string, string> = {
  "workspace-detection": "- reverse-engineering: skip — greenfield\n",
  "requirements-analysis": "- user-stories: run — new user-facing endpoint\n",
  "workflow-planning": "- application-design: skip — no new components\n- units-generation: skip — one unit\n",
};

function stageOf(req: RecordedRequest) {
  const last = [...req.messages].reverse().find((m) => m.role === "user" && String(m.content).includes("# AI-DLC stage:"));
  if (!last) return null;
  const text = String(last.content);
  const stage = STAGES.find((s) => text.includes(`# AI-DLC stage: ${s.title} (`))!;
  const answered = req.messages.slice(req.messages.indexOf(last)).some((m) => m.role === "tool");
  return { stage, answered, plan: text.includes("part 1: planning") };
}

describe("AI-DLC over the real agent loop", () => {
  test("a scripted model writes each artifact, routing skips stages, and the driver walks the gates", async () => {
    world = createWorld({
      script: (req) => {
        const cur = stageOf(req)!;
        if (cur.answered) return { text: `${cur.stage.title} written.`, usage: { prompt: 40, completion: 5 } };
        const path = cur.plan ? cur.stage.plan!.output : cur.stage.output;
        const body = cur.plan ? "- [x] write stories\n" : `# ${cur.stage.title}\n${ROUTING[cur.stage.id] ?? ""}`;
        return { toolCalls: [{ name: "write_file", args: { path, content: body } }] };
      },
      configure: (c) => (c.permissionMode = "accept-edits"),
    });
    const asked: string[] = [];
    const said: string[] = [];
    const res = await runAidlc(
      {
        root: world.workspace,
        runStage: (prompt) => world!.agent.runTurn(prompt),
        ask: async (q) => {
          asked.push(q);
          return "approve";
        },
        say: (t) => said.push(t),
      },
      "add a health endpoint"
    );

    expect(res.completed).toBe(true);
    const ws = world.workspace;
    for (const id of ["workspace-detection", "requirements-analysis", "user-stories", "workflow-planning"]) {
      expect(existsSync(join(ws, STAGES.find((s) => s.id === id)!.output))).toBe(true);
    }
    expect(existsSync(join(ws, "aidlc-docs/inception/plans/story-generation-plan.md"))).toBe(true);
    expect(existsSync(join(ws, "aidlc-docs/inception/application-design/application-design.md"))).toBe(false);
    expect(asked).toHaveLength(4);
    expect(said.join("\n")).toContain("Application Design skipped — no new components");

    const state = readFileSync(join(ws, "aidlc-docs/aidlc-state.md"), "utf8");
    expect(state).toContain("**Current stage**: complete");
    expect(state).toContain("- [x] units-generation — skipped");
    const firstRequest = world.provider.requests[0]!;
    expect(firstRequest.system).toContain("Apzur Code");
    expect(String(firstRequest.messages.at(-1)!.content)).toContain("Original request: add a health endpoint");
  });
});
