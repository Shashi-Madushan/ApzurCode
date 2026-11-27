import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildStagePrompt, countUnchecked, hasUnanswered, parseRouting, runAidlc, shouldRun, stepsOf, type AidlcHost } from "../../src/aidlc/driver.ts";
import { loadState, newState, parseState, renderState } from "../../src/aidlc/state.ts";
import { STAGES, stageById } from "../../src/aidlc/stages.ts";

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

type Stage = (typeof STAGES)[number];

function stageIn(prompt: string): Stage {
  return STAGES.find((s) => prompt.includes(`# AI-DLC stage: ${s.title} (`))!;
}

const isPlan = (prompt: string) => prompt.includes("part 1: planning");

interface HostOptions {
  runStage?: AidlcHost["runStage"];
  ask?: AidlcHost["ask"];
  routing?: Record<string, string>;
  onRun?: (prompt: string, stage: Stage) => boolean | void;
}

const SKIP_REST = {
  "requirements-analysis": "- user-stories: skip — x",
  "workflow-planning": "- application-design: skip — x\n- units-generation: skip — x",
};

function makeHost(opts: HostOptions = {}) {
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
        if (opts.onRun?.(prompt, stage) === true) return { aborted: false };
        const routing = opts.routing?.[stage.id] ?? "";
        if (isPlan(prompt)) write(stage.plan!.output, "- [x] step one\n");
        else write(stage.output, `# ${stage.title}\n${routing}\n`);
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

const titles = (prompts: string[]) => prompts.map((p) => `${stageIn(p).title}${isPlan(p) ? " (plan)" : ""}`);

describe("aidlc helpers", () => {
  test("state renders and parses back, including planned", () => {
    const state = newState('fix "the" bug\nnow', new Date("2026-01-01T00:00:00Z"));
    state.stages["workspace-detection"] = "done";
    state.stages["reverse-engineering"] = "skipped";
    state.stages["user-stories"] = "planned";
    expect(parseState(renderState(state))).toEqual(state);
    expect(renderState(state)).toContain("**Current stage**: requirements-analysis");
  });

  test("hasUnanswered, countUnchecked and parseRouting", () => {
    expect(hasUnanswered("## Q\nA) x\n\n[Answer]: \n")).toBe(true);
    expect(hasUnanswered("[Answer]: B\n")).toBe(false);
    expect(countUnchecked("- [x] a\n- [ ] b\n  - [ ] c\n[ ] d\n")).toBe(3);
    const r = parseRouting("## Stage routing\n- user-stories: skip — pure refactor\n- `units-generation`: run\n- note: something");
    expect(r.get("user-stories")).toEqual({ run: false, reason: "pure refactor" });
    expect(r.get("units-generation")).toEqual({ run: true, reason: "" });
    expect(r.has("note")).toBe(false);
  });

  test("stepsOf gives a plan step then a main step for planned stages", () => {
    expect(stepsOf(stageById("requirements-analysis")!).map((s) => s.part)).toEqual(["main"]);
    const steps = stepsOf(stageById("user-stories")!);
    expect(steps.map((s) => s.part)).toEqual(["plan", "main"]);
    expect(steps[0]!.questions).toBe(steps[0]!.output);
    expect(steps[1]!.prompt).toContain("Execute the approved plan at aidlc-docs/inception/plans/story-generation-plan.md");
  });
});

describe("aidlc driver", () => {
  test("walks every stage with plan parts, skips reverse engineering on greenfield, logs state and audit", async () => {
    const { host, prompts, asked, said } = makeHost();
    const res = await runAidlc(host, "build a todo api");
    expect(res.completed).toBe(true);
    expect(titles(prompts)).toEqual([
      "Workspace Detection",
      "Requirements Analysis",
      "User Stories (plan)",
      "User Stories",
      "Workflow Planning",
      "Application Design (plan)",
      "Application Design",
      "Units Generation (plan)",
      "Units Generation",
    ]);
    expect(asked).toHaveLength(8);
    expect(said.join("\n")).toContain("Reverse Engineering skipped");
    expect(loadState(root)!.stages["reverse-engineering"]).toBe("skipped");
    expect(Object.values(loadState(root)!.stages).filter((s) => s === "done")).toHaveLength(6);
    const audit = readFileSync(join(root, "aidlc-docs/audit.md"), "utf8");
    expect(audit).toContain("User Stories: plan: approval");
    expect(audit).toContain("Reverse Engineering: skipped");
    expect(prompts.at(-1)).toContain("Read these earlier artifacts first:");
    expect(prompts.at(-1)).not.toContain("reverse-engineering/architecture.md");
  });

  test("routing lines skip conditional stages and the user overrides at the gate", async () => {
    const replies = ["approve", "no, run units too", "approve", "approve", "approve"];
    const { host, prompts } = makeHost({
      routing: SKIP_REST,
      ask: async () => replies.shift() ?? "approve",
      onRun: (prompt, stage) => {
        if (stage.id === "workflow-planning" && prompt.includes("User feedback")) {
          write(stage.output, "- application-design: skip — x\n- units-generation: run — user asked\n");
          return true;
        }
      },
    });
    const res = await runAidlc(host, "refactor");
    expect(res.completed).toBe(true);
    expect(titles(prompts)).toEqual([
      "Workspace Detection",
      "Requirements Analysis",
      "Workflow Planning",
      "Workflow Planning",
      "Units Generation (plan)",
      "Units Generation",
    ]);
    const state = loadState(root)!;
    expect(state.stages["user-stories"]).toBe("skipped");
    expect(state.stages["application-design"]).toBe("skipped");
    expect(state.stages["units-generation"]).toBe("done");
  });

  test("brownfield routing runs reverse engineering behind a gate", async () => {
    const { host, prompts, asked } = makeHost({
      routing: { ...SKIP_REST, "workspace-detection": "- reverse-engineering: run — existing code" },
    });
    await runAidlc(host, "x");
    expect(titles(prompts)).toEqual(["Workspace Detection", "Reverse Engineering", "Requirements Analysis", "Workflow Planning"]);
    expect(asked[0]).toContain("Reverse Engineering is ready for review");
    expect(prompts[2]).toContain("reverse-engineering/architecture.md");
  });

  test("plan gate comes before generation and resume skips an approved plan", async () => {
    let seen = 0;
    const base = makeHost({
      runStage: async (prompt) => {
        const stage = stageIn(prompt);
        if (stage.id === "user-stories" && !isPlan(prompt) && ++seen === 1) return { aborted: true };
        if (isPlan(prompt)) write(stage.plan!.output, "- [x] s\n");
        else write(stage.output, stage.id === "requirements-analysis" ? "- user-stories: run — x\n" : "ok\n");
        return { aborted: false };
      },
    });
    const partial = await runAidlc(base.host, "x");
    expect(partial).toEqual({ completed: false, stoppedAt: "user-stories" });
    expect(loadState(root)!.stages["user-stories"]).toBe("planned");

    const resumed = makeHost();
    await runAidlc(resumed.host);
    expect(titles(resumed.prompts)[0]).toBe("User Stories");
    expect(titles(resumed.prompts)).not.toContain("User Stories (plan)");
  });

  test("unchecked plan steps send the stage back to finish them", async () => {
    let mainRuns = 0;
    const { host, prompts } = makeHost({
      routing: {
        "requirements-analysis": "- user-stories: run — x",
        "workflow-planning": "- application-design: skip — x\n- units-generation: skip — x",
      },
      onRun: (prompt, stage) => {
        if (stage.id !== "user-stories") return;
        if (isPlan(prompt)) {
          write(stage.plan!.output, "- [ ] write stories\n- [ ] write personas\n");
          return true;
        }
        if (++mainRuns === 2) write(stage.plan!.output, "- [x] write stories\n- [x] write personas\n");
        write(stage.output, "stories\n");
        return true;
      },
    });
    await runAidlc(host, "x");
    const stories = prompts.filter((p) => p.includes("# AI-DLC stage: User Stories (inception phase)\n"));
    expect(stories).toHaveLength(2);
    expect(stories[1]).toContain("still has 2 unchecked step(s)");
  });

  test("changes requested re-runs the stage with the feedback", async () => {
    const replies = ["make it smaller", "approve"];
    const { host, prompts } = makeHost({ routing: SKIP_REST, ask: async () => replies.shift() ?? "approve" });
    await runAidlc(host, "x");
    const requirements = prompts.filter((p) => p.includes("# AI-DLC stage: Requirements Analysis"));
    expect(requirements).toHaveLength(2);
    expect(requirements[1]).toContain("User feedback: make it smaller");
  });

  test("question file loop waits for answers then re-runs the stage", async () => {
    const questions = "aidlc-docs/requirements-analysis-questions.md";
    let first = true;
    const asks: string[] = [];
    const { host, prompts } = makeHost({
      routing: SKIP_REST,
      onRun: (_p, stage) => {
        if (stage.id === "requirements-analysis" && first) {
          first = false;
          write(questions, "## Question 1\nA) a\n\nX) Other\n\n[Answer]: \n");
          write(stage.output, "- user-stories: skip — x\n");
          return true;
        }
      },
      ask: async (q) => {
        asks.push(q);
        if (q.includes("Please answer")) {
          write(questions, "## Question 1\nA) a\n\nX) Other\n\n[Answer]: A\n");
          return "done";
        }
        return "approve";
      },
    });
    expect((await runAidlc(host, "x")).completed).toBe(true);
    expect(asks.some((q) => q.includes("requirements-analysis-questions.md"))).toBe(true);
    expect(prompts.some((p) => p.includes("answered the questions file"))).toBe(true);
  });

  test("a plan file carries its own questions", async () => {
    const asks: string[] = [];
    const plan = "aidlc-docs/inception/plans/story-generation-plan.md";
    let wrote = false;
    const { host } = makeHost({
      routing: {
        "requirements-analysis": "- user-stories: run — x",
        "workflow-planning": "- application-design: skip — x\n- units-generation: skip — x",
      },
      onRun: (prompt, stage) => {
        if (isPlan(prompt) && stage.id === "user-stories" && !wrote) {
          wrote = true;
          write(plan, "- [x] a\n\n## Question 1\nA) x\n\n[Answer]: \n");
          return true;
        }
      },
      ask: async (q) => {
        asks.push(q);
        if (q.includes("Please answer")) {
          write(plan, "- [x] a\n\n## Question 1\nA) x\n\n[Answer]: A\n");
          return "done";
        }
        return "approve";
      },
    });
    expect((await runAidlc(host, "x")).completed).toBe(true);
    expect(asks.some((q) => q.includes(`Please answer the questions in ${plan}`))).toBe(true);
  });

  test("cancelling at a gate stops the run, logs it, and resume continues", async () => {
    const cancelling = makeHost({ ask: async () => null });
    const res = await runAidlc(cancelling.host, "x");
    expect(res).toEqual({ completed: false, stoppedAt: "requirements-analysis" });
    expect(readFileSync(join(root, "aidlc-docs/audit.md"), "utf8")).toContain("Requirements Analysis: cancelled");
    expect(loadState(root)!.stages["workspace-detection"]).toBe("done");

    const resumed = makeHost();
    expect((await runAidlc(resumed.host)).completed).toBe(true);
    expect(titles(resumed.prompts)[0]).toBe("Requirements Analysis");
  });

  test("a stage with an already answered questions file is told not to re-ask", async () => {
    write("aidlc-docs/requirements-analysis-questions.md", "## Question 1\nA) a\n\n[Answer]: A\n");
    const { host, prompts } = makeHost();
    await runAidlc(host, "x");
    const requirements = prompts.find((p) => p.includes("# AI-DLC stage: Requirements Analysis"))!;
    expect(requirements).toContain("already exists with the user's answers");
  });

  test("stops when a stage never writes its output file", async () => {
    const { host, said } = makeHost({ onRun: () => true });
    const res = await runAidlc(host, "x");
    expect(res).toEqual({ completed: false, stoppedAt: "workspace-detection" });
    expect(existsSync(join(root, "aidlc-docs/inception/workspace-detection.md"))).toBe(false);
    expect(said.join("\n")).toContain("did not produce");
  });

  test("without a request or saved run it only prints usage", async () => {
    const { host, said, prompts } = makeHost();
    const res = await runAidlc(host);
    expect(res.completed).toBe(false);
    expect(prompts).toHaveLength(0);
    expect(said[0]).toContain("Usage");
  });

  test("conditional stage decisions", () => {
    expect(shouldRun(root, stageById("requirements-analysis")!).run).toBe(true);
    expect(shouldRun(root, stageById("reverse-engineering")!).run).toBe(false);
    expect(shouldRun(root, stageById("user-stories")!).run).toBe(true);
    write("aidlc-docs/inception/requirements.md", "- user-stories: skip — tiny fix\n");
    expect(shouldRun(root, stageById("user-stories")!)).toEqual({ run: false, reason: "tiny fix" });
  });

  test("stage prompt names the output, questions file, format and routing", () => {
    const text = buildStagePrompt(stageById("requirements-analysis")!, newState("do it"));
    expect(text).toContain("Output file: aidlc-docs/inception/requirements.md");
    expect(text).toContain("aidlc-docs/requirements-analysis-questions.md");
    expect(text).toContain("[Answer]:");
    expect(text).toContain("run|skip");
  });
});
