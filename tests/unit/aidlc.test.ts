import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildStagePrompt, hasUnanswered, runAidlc, type AidlcHost } from "../../src/aidlc/driver.ts";
import { loadState, newState, parseState, renderState } from "../../src/aidlc/state.ts";
import { STAGES } from "../../src/aidlc/stages.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aidlc-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(rel: string, text: string): void {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function stageIn(prompt: string) {
  return STAGES.find((s) => prompt.includes(`# AI-DLC stage: ${s.title}`))!;
}

type Stage = (typeof STAGES)[number];

function makeHost(
  opts: { runStage?: AidlcHost["runStage"]; ask?: AidlcHost["ask"]; onStage?: (prompt: string, stage: Stage) => void } = {}
) {
  const prompts: string[] = [];
  const asked: string[] = [];
  const said: string[] = [];
  const host: AidlcHost = {
    root,
    runStage:
      opts.runStage ??
      (async (prompt) => {
        prompts.push(prompt);
        const stage = stageIn(prompt);
        if (opts.onStage) opts.onStage(prompt, stage);
        else write(stage.output, `# ${stage.title}\n`);
        return { aborted: false };
      }),
    ask:
      opts.ask ??
      (async (q) => {
        asked.push(q);
        return "approve";
      }),
    say: (t) => said.push(t),
  };
  return { host, prompts, asked, said };
}

describe("aidlc state", () => {
  test("renders and parses back", () => {
    const state = newState('fix "the" bug\nnow', new Date("2026-01-01T00:00:00Z"));
    state.stages["workspace-detection"] = "done";
    expect(parseState(renderState(state))).toEqual(state);
    expect(renderState(state)).toContain("**Current stage**: requirements-analysis");
  });

  test("hasUnanswered sees empty answer tags only", () => {
    expect(hasUnanswered("## Question 1\nA) x\n\n[Answer]: \n")).toBe(true);
    expect(hasUnanswered("[Answer]: B\n")).toBe(false);
  });
});

describe("aidlc driver", () => {
  test("runs inception stages in order with gates, state and audit", async () => {
    const { host, prompts, asked } = makeHost();
    const res = await runAidlc(host, "build a todo api");
    expect(res.completed).toBe(true);
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("Workspace Detection");
    expect(prompts[2]).toContain(
      "Read these earlier artifacts first: aidlc-docs/inception/workspace-detection.md, aidlc-docs/inception/requirements.md"
    );
    expect(asked).toHaveLength(2);
    expect(Object.values(loadState(root)!.stages)).toEqual(["done", "done", "done"]);
    const audit = readFileSync(join(root, "aidlc-docs/audit.md"), "utf8");
    expect(audit).toContain("Requirements Analysis: approval");
    expect(audit).toContain('"approve"');
  });

  test("changes requested re-runs the stage with the feedback", async () => {
    const replies = ["make it smaller", "approve", "approve"];
    const { host, prompts } = makeHost({ ask: async () => replies.shift()! });
    await runAidlc(host, "x");
    const requirements = prompts.filter((p) => p.includes("# AI-DLC stage: Requirements Analysis"));
    expect(requirements).toHaveLength(2);
    expect(requirements[1]).toContain("User feedback: make it smaller");
  });

  test("question file loop waits for answers then re-runs the stage", async () => {
    let round = 0;
    const questions = "aidlc-docs/requirements-analysis-questions.md";
    const asks: string[] = [];
    const { host, prompts } = makeHost({
      onStage: (_p, stage) => {
        if (stage.id === "requirements-analysis" && round++ === 0) {
          write(questions, "## Question 1\nA) a\n\nX) Other\n\n[Answer]: \n");
        }
        write(stage.output, "ok\n");
      },
      ask: async (q) => {
        asks.push(q);
        if (q.includes("questions")) {
          write(questions, "## Question 1\nA) a\n\nX) Other\n\n[Answer]: A\n");
          return "done";
        }
        return "approve";
      },
    });
    const res = await runAidlc(host, "x");
    expect(res.completed).toBe(true);
    expect(asks.some((q) => q.includes("requirements-analysis-questions.md"))).toBe(true);
    expect(prompts.some((p) => p.includes("answered the questions file"))).toBe(true);
  });

  test("resume skips finished stages and needs no request", async () => {
    let calls = 0;
    const stopper = makeHost({
      runStage: async (prompt) => {
        if (++calls === 3) return { aborted: true };
        write(stageIn(prompt).output, "ok\n");
        return { aborted: false };
      },
    });
    const partial = await runAidlc(stopper.host, "ship it");
    expect(partial).toEqual({ completed: false, stoppedAt: "workflow-planning" });

    const resumed = makeHost();
    expect((await runAidlc(resumed.host)).completed).toBe(true);
    expect(resumed.prompts).toHaveLength(1);
    expect(resumed.prompts[0]).toContain("# AI-DLC stage: Workflow Planning");
    expect(resumed.prompts[0]).toContain("Original request: ship it");
  });

  test("stops when a stage never writes its output file", async () => {
    const { host, said } = makeHost({ onStage: () => undefined });
    const res = await runAidlc(host, "x");
    expect(res).toEqual({ completed: false, stoppedAt: "workspace-detection" });
    expect(existsSync(join(root, "aidlc-docs/inception/workspace-detection.md"))).toBe(false);
    expect(said.join("\n")).toContain("did not produce");
  });

  test("cancelling at a gate stops the run, logs it, and resume continues", async () => {
    const cancelling = makeHost({ ask: async () => null });
    const res = await runAidlc(cancelling.host, "x");
    expect(res).toEqual({ completed: false, stoppedAt: "requirements-analysis" });
    expect(readFileSync(join(root, "aidlc-docs/audit.md"), "utf8")).toContain("Requirements Analysis: cancelled");
    expect(loadState(root)!.stages["workspace-detection"]).toBe("done");

    const resumed = makeHost();
    expect((await runAidlc(resumed.host)).completed).toBe(true);
    expect(resumed.prompts[0]).toContain("# AI-DLC stage: Requirements Analysis");
  });

  test("a stage with an already answered questions file is told not to re-ask", async () => {
    write("aidlc-docs/requirements-analysis-questions.md", "## Question 1\nA) a\n\n[Answer]: A\n");
    const { host, prompts } = makeHost();
    await runAidlc(host, "x");
    const requirements = prompts.find((p) => p.includes("# AI-DLC stage: Requirements Analysis"))!;
    expect(requirements).toContain("already exists with the user's answers");
  });

  test("without a request or saved run it only prints usage", async () => {
    const { host, said, prompts } = makeHost();
    const res = await runAidlc(host);
    expect(res.completed).toBe(false);
    expect(prompts).toHaveLength(0);
    expect(said[0]).toContain("Usage");
  });

  test("stage prompt names the output, questions file and format", () => {
    const text = buildStagePrompt(STAGES[1]!, newState("do it"));
    expect(text).toContain("Output file: aidlc-docs/inception/requirements.md");
    expect(text).toContain("aidlc-docs/requirements-analysis-questions.md");
    expect(text).toContain("[Answer]:");
  });
});
