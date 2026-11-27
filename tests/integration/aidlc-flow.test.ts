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

function currentTask(req: RecordedRequest) {
  const last = [...req.messages].reverse().find((m) => m.role === "user" && String(m.content).includes("# AI-DLC stage:"));
  if (!last) return null;
  const text = String(last.content);
  const stage = STAGES.find((s) => text.includes(`# AI-DLC stage: ${s.title} (`))!;
  const unit = /, unit: ([a-z0-9-]+)/.exec(text)?.[1];
  const results = req.messages.slice(req.messages.indexOf(last)).filter((m) => m.role === "tool").length;
  return { stage, unit, results, plan: text.includes("part 1: planning") };
}

function writesFor(cur: NonNullable<ReturnType<typeof currentTask>>): Array<{ path: string; content: string }> {
  const at = (p: string) => (cur.unit ? p.replaceAll("{unit}", cur.unit) : p);
  if (cur.plan) return [{ path: at(cur.stage.plan!.output), content: "- [x] write the endpoint\n" }];
  const doc = { path: at(cur.stage.output), content: `# ${cur.stage.title}\n${ROUTING[cur.stage.id] ?? ""}` };
  return cur.stage.id === "code-generation" ? [{ path: "src/health.ts", content: "export const health = () => ({ ok: true });\n" }, doc] : [doc];
}

describe("AI-DLC over the real agent loop", () => {
  test("a scripted model walks inception and construction, writing docs and real code", async () => {
    world = createWorld({
      script: (req) => {
        const cur = currentTask(req)!;
        const writes = writesFor(cur);
        if (cur.results >= writes.length) return { text: `${cur.stage.title} written.`, usage: { prompt: 40, completion: 5 } };
        return { toolCalls: [{ name: "write_file", args: writes[cur.results]! }] };
      },
      configure: (c) => (c.permissionMode = "accept-edits"),
    });
    const asked: string[] = [];
    const said: string[] = [];
    const res = await runAidlc(
      {
        root: world.workspace,
        runStage: (prompt) => world!.agent.runTurn(prompt),
        setWriteScope: (scope) => world!.agent.setWriteScope(scope),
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
    for (const rel of [
      "aidlc-docs/inception/workspace-detection.md",
      "aidlc-docs/inception/requirements.md",
      "aidlc-docs/inception/plans/story-generation-plan.md",
      "aidlc-docs/inception/user-stories/stories.md",
      "aidlc-docs/inception/workflow-plan.md",
      "aidlc-docs/construction/plans/main-code-generation-plan.md",
      "aidlc-docs/construction/main/code/code-summary.md",
      "aidlc-docs/construction/build-and-test/build-and-test-summary.md",
      "src/health.ts",
    ]) {
      expect(existsSync(join(ws, rel))).toBe(true);
    }
    expect(existsSync(join(ws, "aidlc-docs/src"))).toBe(false);
    expect(existsSync(join(ws, "aidlc-docs/inception/application-design/application-design.md"))).toBe(false);
    expect(asked).toHaveLength(7);
    expect(said.join("\n")).toContain("Application Design skipped — no new components");
    expect(said.join("\n")).toContain("Construction, units in build order: main");

    const state = readFileSync(join(ws, "aidlc-docs/aidlc-state.md"), "utf8");
    expect(state).toContain("**Current stage**: complete");
    expect(state).toContain("- [x] code-generation@main — done");
    expect(state).toContain("- [x] build-and-test — done");
    const firstRequest = world.provider.requests[0]!;
    expect(firstRequest.system).toContain("Apzur Code");
    expect(String(firstRequest.messages.at(-1)!.content)).toContain("Original request: add a health endpoint");
  });
});
