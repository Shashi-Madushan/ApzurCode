import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runAidlc } from "../../src/aidlc/driver.ts";
import { STAGES } from "../../src/aidlc/stages.ts";
import { aidlcScript } from "./aidlc-script.ts";
import { createWorld, type World } from "./harness.ts";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

describe("AI-DLC over the real agent loop", () => {
  test("a scripted model walks inception and construction, writing docs and real code", async () => {
    world = createWorld({
      script: aidlcScript(),
      configure: (c) => (c.permissionMode = "accept-edits"),
    });
    const asked: string[] = [];
    const said: string[] = [];
    const res = await runAidlc(
      {
        root: world.workspace,
        runStage: (prompt) => world!.agent.runTurn(prompt),
        setWriteScope: (scope, bashReadOnly) => world!.agent.setWriteScope(scope, bashReadOnly),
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

  test("a shell write attempt in a documentation stage is refused and creates nothing", async () => {
    world = createWorld({
      script: aidlcScript(false, (cur) => (cur.stage.id === "workspace-detection" ? { name: "bash", args: { command: "echo leak > leak.txt" } } : null)),
      configure: (c) => (c.permissionMode = "accept-edits"),
    });
    const res = await runAidlc(
      {
        root: world.workspace,
        runStage: (prompt) => world!.agent.runTurn(prompt),
        setWriteScope: (scope, bashReadOnly) => world!.agent.setWriteScope(scope, bashReadOnly),
        ask: async () => "approve",
        say: () => undefined,
      },
      "add a health endpoint"
    );
    expect(res.completed).toBe(true);
    expect(existsSync(join(world.workspace, "leak.txt"))).toBe(false);
    const refusal = world.provider.requests
      .flatMap((r) => r.messages)
      .find((m) => m.role === "tool" && String(m.content).includes("read-only shell commands"));
    expect(refusal).toBeDefined();
  });
});
