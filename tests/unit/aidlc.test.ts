import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildStagePrompt,
  countUnchecked,
  hasUnanswered,
  parseRouting,
  parseUnits,
  runAidlc,
  shouldRun,
  stepsOf,
  taskOutput,
  type AidlcHost,
} from "../../src/aidlc/driver.ts";
import { loadState, newState, parseState, renderState, taskOf, tasksOf } from "../../src/aidlc/state.ts";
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

const stageIn = (prompt: string): Stage => STAGES.find((s) => prompt.includes(`# AI-DLC stage: ${s.title} (`))!;
const unitIn = (prompt: string): string | undefined => /# AI-DLC stage: [^\n]*, unit: ([a-z0-9-]+)/.exec(prompt)?.[1];
const isPlan = (prompt: string) => prompt.includes("part 1: planning");
const unitPath = (path: string, unit?: string) => (unit ? path.replaceAll("{unit}", unit) : path);
const taskIn = (prompt: string) => taskOf(stageIn(prompt), unitIn(prompt));

const SKIP_REST = {
  "requirements-analysis": "- user-stories: skip — x",
  "workflow-planning": "- application-design: skip — x\n- units-generation: skip — x",
};

interface HostOptions {
  runStage?: AidlcHost["runStage"];
  ask?: AidlcHost["ask"];
  routing?: Record<string, string>;
  onRun?: (prompt: string, stage: Stage, unit?: string) => boolean | void;
}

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
        const unit = unitIn(prompt);
        if (opts.onRun?.(prompt, stage, unit) === true) return { aborted: false };
        if (isPlan(prompt)) write(unitPath(stage.plan!.output, unit), "- [x] step one\n");
        else write(unitPath(stage.output, unit), `# ${stage.title}\n${opts.routing?.[stage.id] ?? ""}\n`);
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

const titles = (prompts: string[]) =>
  prompts.map((p) => `${stageIn(p).title}${unitIn(p) ? ` [${unitIn(p)}]` : ""}${isPlan(p) ? " (plan)" : ""}`);

const BUILD_TAIL = ["Code Generation [main] (plan)", "Code Generation [main]", "Build and Test"];

describe("aidlc helpers", () => {
  test("state renders and parses back, including units and planned", () => {
    const state = newState('fix "the" bug\nnow', new Date("2026-01-01T00:00:00Z"));
    state.units = ["auth", "api"];
    state.stages["workspace-detection"] = "done";
    state.stages["user-stories"] = "planned";
    state.stages["code-generation@auth"] = "done";
    const parsed = parseState(renderState(state))!;
    expect(parsed.units).toEqual(["auth", "api"]);
    expect(parsed.stages["code-generation@auth"]).toBe("done");
    expect(parsed.stages["user-stories"]).toBe("planned");
    expect(renderState(parsed)).toBe(renderState(state));
    expect(renderState(state)).toContain("**Current stage**: reverse-engineering");
  });

  test("tasksOf lists inception first, then each unit's stages, then build-and-test", () => {
    const state = newState("x");
    expect(tasksOf(state).every((t) => t.stage.phase === "inception")).toBe(true);
    state.units = ["a", "b"];
    const keys = tasksOf(state).map((t) => t.key);
    expect(keys.indexOf("functional-design@a")).toBeLessThan(keys.indexOf("functional-design@b"));
    expect(keys.at(-1)).toBe("build-and-test");
  });

  test("hasUnanswered, countUnchecked, parseRouting and parseUnits", () => {
    expect(hasUnanswered("## Q\nA) x\n\n[Answer]: \n")).toBe(true);
    expect(hasUnanswered("[Answer]: B\n")).toBe(false);
    expect(countUnchecked("- [x] a\n- [ ] b\n  - [ ] c\n[ ] d\n")).toBe(3);
    const r = parseRouting("- user-stories: skip — pure refactor\n- `units-generation`: run\n- functional-design@auth: skip — tiny\n- note: something");
    expect(r.get("user-stories")).toEqual({ run: false, reason: "pure refactor" });
    expect(r.get("units-generation")).toEqual({ run: true, reason: "" });
    expect(r.get("functional-design@auth")).toEqual({ run: false, reason: "tiny" });
    expect(r.has("note")).toBe(false);
    expect(parseUnits("# Units\n\n## Units\n- Auth Service: login\n- `billing`: pay\n- **Web UI**: screens\n- auth-service: dup\n\n## Details\n- other: x\n")).toEqual([
      "auth-service",
      "billing",
      "web-ui",
    ]);
    expect(parseUnits("no units here")).toEqual([]);
  });

  test("stepsOf gives a plan step then a main step, with unit paths resolved", () => {
    expect(stepsOf(taskOf(stageById("requirements-analysis")!)).map((s) => s.part)).toEqual(["main"]);
    const steps = stepsOf(taskOf(stageById("code-generation")!, "auth"));
    expect(steps.map((s) => s.part)).toEqual(["plan", "main"]);
    expect(steps[0]!.output).toBe("aidlc-docs/construction/plans/auth-code-generation-plan.md");
    expect(steps[1]!.output).toBe("aidlc-docs/construction/auth/code/code-summary.md");
    expect(steps[1]!.label).toBe("Code Generation [auth]");
    expect(steps[1]!.prompt).toContain("Execute the approved plan at aidlc-docs/construction/plans/auth-code-generation-plan.md");
  });
});

describe("aidlc inception", () => {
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
      ...BUILD_TAIL,
    ]);
    expect(asked).toHaveLength(11);
    expect(said.join("\n")).toContain("Reverse Engineering skipped");
    const state = loadState(root)!;
    expect(state.stages["reverse-engineering"]).toBe("skipped");
    expect(state.units).toEqual(["main"]);
    const audit = readFileSync(join(root, "aidlc-docs/audit.md"), "utf8");
    expect(audit).toContain("User Stories: plan: approval");
    expect(audit).toContain("Reverse Engineering: skipped");
    expect(audit).toContain("Construction started");
    expect(prompts[8]).toContain("Read these earlier artifacts first:");
    expect(prompts[8]).not.toContain("reverse-engineering/architecture.md");
  });

  test("routing lines skip conditional stages and the user overrides at the gate", async () => {
    const replies = ["approve", "no, run units too", "approve", "approve", "approve", "approve", "approve"];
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
    expect(titles(prompts).slice(0, 6)).toEqual([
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
    expect(titles(prompts).slice(0, 4)).toEqual(["Workspace Detection", "Reverse Engineering", "Requirements Analysis", "Workflow Planning"]);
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
      routing: { ...SKIP_REST, "requirements-analysis": "- user-stories: run — x" },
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
      routing: { ...SKIP_REST, "requirements-analysis": "- user-stories: run — x" },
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
    const task = (id: string, unit?: string) => taskOf(stageById(id)!, unit);
    expect(shouldRun(root, task("requirements-analysis")).run).toBe(true);
    expect(shouldRun(root, task("reverse-engineering")).run).toBe(false);
    expect(shouldRun(root, task("user-stories")).run).toBe(true);
    write("aidlc-docs/inception/requirements.md", "- user-stories: skip — tiny fix\n");
    expect(shouldRun(root, task("user-stories"))).toEqual({ run: false, reason: "tiny fix" });
    expect(taskOutput(task("code-generation", "api"))).toBe("aidlc-docs/construction/api/code/code-summary.md");
  });

  test("stage prompt names the output, questions file, format and routing", () => {
    const text = buildStagePrompt(taskOf(stageById("requirements-analysis")!), newState("do it"));
    expect(text).toContain("Output file: aidlc-docs/inception/requirements.md");
    expect(text).toContain("aidlc-docs/requirements-analysis-questions.md");
    expect(text).toContain("[Answer]:");
    expect(text).toContain("run|skip");
  });
});

describe("aidlc construction", () => {
  const multiUnit = {
    "units-generation": "## Units\n- api: http layer\n- worker: jobs\n",
    "workflow-planning":
      "- application-design: skip — x\n- units-generation: run — x\n- functional-design: run — rules\n- functional-design@worker: skip — trivial\n- nfr-requirements: skip — none\n- nfr-design: run — patterns\n",
    "requirements-analysis": "- user-stories: skip — x",
  };

  test("loops over units in build order and runs conditional stages per unit", async () => {
    const { host, prompts } = makeHost({ routing: multiUnit });
    const res = await runAidlc(host, "two units");
    expect(res.completed).toBe(true);
    const construction = titles(prompts).slice(titles(prompts).indexOf("Functional Design [api] (plan)"));
    expect(construction).toEqual([
      "Functional Design [api] (plan)",
      "Functional Design [api]",
      "Code Generation [api] (plan)",
      "Code Generation [api]",
      "Code Generation [worker] (plan)",
      "Code Generation [worker]",
      "Build and Test",
    ]);
    const state = loadState(root)!;
    expect(state.units).toEqual(["api", "worker"]);
    expect(state.stages["functional-design@worker"]).toBe("skipped");
    expect(state.stages["nfr-design@api"]).toBe("skipped");
    expect(state.stages["code-generation@worker"]).toBe("done");
    expect(readFileSync(join(root, "aidlc-docs/aidlc-state.md"), "utf8")).toContain("**Current stage**: complete");
    expect(readFileSync(join(root, "aidlc-docs/audit.md"), "utf8")).toContain("units in build order: api, worker");
  });

  test("unit prompts carry the unit, order and code location rules", async () => {
    const { host, prompts } = makeHost({ routing: multiUnit });
    await runAidlc(host, "two units");
    const worker = prompts.find((p) => p.includes("Code Generation (construction phase), unit: worker") && !isPlan(p))!;
    expect(worker).toContain("Units in build order: api, worker. You are working on the unit \"worker\" only.");
    expect(worker).toContain("Output file: aidlc-docs/construction/worker/code/code-summary.md");
    expect(worker).toContain("Application code goes in the workspace root");
    expect(worker).toContain("never create copies");
    const buildTest = prompts.find((p) => p.includes("# AI-DLC stage: Build and Test"))!;
    expect(buildTest).toContain("Run the real build and test commands");
    expect(buildTest).toContain("aidlc-docs/construction/build-and-test/build-and-test-summary.md");
  });

  test("resume mid-unit continues at the unfinished unit", async () => {
    let calls = 0;
    const first = makeHost({
      routing: multiUnit,
      runStage: async (prompt) => {
        const stage = stageIn(prompt);
        const unit = unitIn(prompt);
        if (stage.id === "code-generation" && unit === "worker" && !isPlan(prompt) && ++calls === 1) return { aborted: true };
        if (isPlan(prompt)) write(unitPath(stage.plan!.output, unit), "- [x] s\n");
        else write(unitPath(stage.output, unit), `${(multiUnit as Record<string, string>)[stage.id] ?? ""}\n`);
        return { aborted: false };
      },
    });
    const partial = await runAidlc(first.host, "two units");
    expect(partial).toEqual({ completed: false, stoppedAt: "code-generation@worker" });
    expect(loadState(root)!.stages["code-generation@worker"]).toBe("planned");
    expect(loadState(root)!.stages["code-generation@api"]).toBe("done");

    const resumed = makeHost();
    expect((await runAidlc(resumed.host)).completed).toBe(true);
    expect(titles(resumed.prompts)).toEqual(["Code Generation [worker]", "Build and Test"]);
  });

  test("a run saved before construction existed enters construction on resume", async () => {
    const first = makeHost({ routing: SKIP_REST });
    await runAidlc(first.host, "x");
    const state = loadState(root)!;
    expect(state.units).toEqual(["main"]);
    rmSync(join(root, "aidlc-docs/aidlc-state.md"));
    const old = newState("x");
    for (const id of ["workspace-detection", "requirements-analysis", "workflow-planning"]) old.stages[id] = "done";
    for (const id of ["reverse-engineering", "user-stories", "application-design", "units-generation"]) old.stages[id] = "skipped";
    write("aidlc-docs/aidlc-state.md", renderState(old));
    const resumed = makeHost();
    expect((await runAidlc(resumed.host)).completed).toBe(true);
    expect(titles(resumed.prompts)).toEqual(BUILD_TAIL);
  });

  test("a failing build-and-test gate takes feedback like any other stage", async () => {
    const replies: string[] = [];
    const { host, prompts } = makeHost({
      routing: SKIP_REST,
      ask: async (q) => {
        if (q.startsWith("Build and Test") && !replies.includes("sent")) {
          replies.push("sent");
          return "fix the failing test";
        }
        return "approve";
      },
    });
    expect((await runAidlc(host, "x")).completed).toBe(true);
    const runs = prompts.filter((p) => p.includes("# AI-DLC stage: Build and Test"));
    expect(runs).toHaveLength(2);
    expect(runs[1]).toContain("User feedback: fix the failing test");
  });
});

describe("aidlc runs after an earlier one", () => {
  test("a new request after a finished run archives the old documents and starts fresh", async () => {
    const first = makeHost();
    expect((await runAidlc(first.host, "build a todo api")).completed).toBe(true);
    const second = makeHost();
    const res = await runAidlc(second.host, "add login");
    expect(res.completed).toBe(true);
    expect(loadState(root)!.request).toBe("add login");
    expect(titles(second.prompts)[0]).toBe("Workspace Detection");
    expect(second.said.join("\n")).toContain("moved to aidlc-docs-");
  });

  test("a new request while a run is open is refused with the way forward", async () => {
    const first = makeHost({ runStage: async () => ({ aborted: true }) });
    await runAidlc(first.host, "build a todo api");
    const second = makeHost();
    const res = await runAidlc(second.host, "add login");
    expect(res.completed).toBe(false);
    expect(second.prompts).toHaveLength(0);
    expect(loadState(root)!.request).toBe("build a todo api");
    expect(second.said.join("\n")).toContain("/aidlc resume");
  });

  test("resuming a finished run says so instead of running nothing", async () => {
    await runAidlc(makeHost().host, "build a todo api");
    const again = makeHost();
    const res = await runAidlc(again.host);
    expect(res.completed).toBe(false);
    expect(again.said.join("\n")).toContain("already complete");
  });

  test("a stage stopped with Esc tells the user how to resume", async () => {
    const { host, said } = makeHost({ runStage: async () => ({ aborted: true }) });
    await runAidlc(host, "x");
    expect(said.at(-1)).toContain("Type /aidlc resume to continue");
  });
});
