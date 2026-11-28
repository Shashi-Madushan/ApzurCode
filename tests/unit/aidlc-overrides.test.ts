import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStagePrompt, stepsOf } from "../../src/aidlc/driver.ts";
import { loadOverride } from "../../src/aidlc/overrides.ts";
import { newState, taskOf } from "../../src/aidlc/state.ts";
import { stageById } from "../../src/aidlc/stages.ts";

let dir: string;
let ws: string;
const savedHome = process.env.APZUR_HOME;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aidlc-ov-"));
  ws = join(dir, "ws");
  mkdirSync(ws, { recursive: true });
  process.env.APZUR_HOME = join(dir, "home");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = savedHome;
});

function put(base: string, name: string, text: string): void {
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, `${name}.md`), text);
}

describe("stage overrides", () => {
  test("a project file replaces the stage prompt and keeps the routing instruction", () => {
    put(join(ws, ".apzur", "aidlc"), "requirements-analysis", "Write requirements as a one-page PRD.\n");
    const task = taskOf(stageById("requirements-analysis")!);
    const text = buildStagePrompt(task, newState("x"), undefined, stepsOf(task, ws).at(-1), ws);
    expect(text).toContain("Write requirements as a one-page PRD.");
    expect(text).not.toContain("Number each requirement");
    expect(text).toContain("- <stage-id>: run|skip");
    expect(text).toContain("for user-stories");
  });

  test("the .plan file replaces only the planning prompt", () => {
    put(join(ws, ".apzur", "aidlc"), "user-stories.plan", "Plan stories by persona only.");
    const [plan, main] = stepsOf(taskOf(stageById("user-stories")!), ws);
    expect(plan!.prompt).toContain("Plan stories by persona only.");
    expect(plan!.prompt).not.toContain("breakdown options");
    expect(main!.prompt).toContain("Each story has an id");
  });

  test("project beats global, global applies alone, blank files are ignored, no root means defaults", () => {
    put(join(dir, "home", "aidlc"), "workflow-planning", "global text");
    expect(loadOverride(ws, "workflow-planning")).toBe("global text");
    put(join(ws, ".apzur", "aidlc"), "workflow-planning", "project text");
    expect(loadOverride(ws, "workflow-planning")).toBe("project text");
    put(join(ws, ".apzur", "aidlc"), "workflow-planning", "   \n");
    expect(loadOverride(ws, "workflow-planning")).toBe("global text");
    expect(loadOverride(ws, "missing")).toBeNull();
    const task = taskOf(stageById("workflow-planning")!);
    expect(stepsOf(task)[0]!.prompt).toContain("Plan how the rest of the work will be done");
  });

  test("overrides apply to per-unit stages too", () => {
    put(join(ws, ".apzur", "aidlc"), "code-generation", "Generate code for {unit} with strict TypeScript.");
    const steps = stepsOf(taskOf(stageById("code-generation")!, "api"), ws);
    expect(steps[1]!.prompt).toContain("Generate code for api with strict TypeScript.");
  });
});
