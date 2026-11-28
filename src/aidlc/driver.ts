import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { appendAudit } from "./audit.ts";
import { loadOverride } from "./overrides.ts";
import { loadState, newState, nextTask, saveState, setUnits, statusOf, taskOf, type AidlcState, type AidlcTask } from "./state.ts";
import { DOCS_DIR, QUESTION_FORMAT, STAGES, questionsFile, stageById } from "./stages.ts";

export interface AidlcHost {
  root: string;
  runStage(prompt: string): Promise<{ aborted: boolean }>;
  ask(question: string, info?: AskInfo): Promise<string | null>;
  say(text: string): void;
  setWriteScope?(scope: string[] | null, bashReadOnly?: boolean): void;
  auto?: boolean;
}

export type AskInfo = { type: "questions"; title: string; file: string } | { type: "gate"; title: string; file: string };

export interface AidlcResult {
  completed: boolean;
  stoppedAt?: string;
}

export interface AidlcStep {
  part: "plan" | "main";
  label: string;
  output: string;
  questions: string;
  prompt: string;
  gate: boolean;
  planFile?: string;
}

export interface Routing {
  run: boolean;
  reason: string;
}

const MAX_QUESTION_ROUNDS = 3;
const MAX_REVISIONS = 5;
const MAX_PLAN_NUDGES = 2;
const APPROVE = /^\s*(y|yes|ok|approve|approved|continue|go|lgtm)\b/i;
const UNITS_FILE = `${DOCS_DIR}/inception/application-design/unit-of-work.md`;
const DEFAULT_RULES = `write only inside ${DOCS_DIR}/ in this stage; do not start any later stage; do not ask questions in chat. End with a short summary of what you produced.`;

export function hasUnanswered(text: string): boolean {
  return /^\[Answer\]:[ \t]*$/m.test(text);
}

export function countUnchecked(text: string): number {
  return (text.match(/^\s*(?:[-*]\s*)?\[ \]/gm) ?? []).length;
}

export function slugUnit(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function parseUnits(text: string): string[] {
  const section = text.match(/^##\s+Units\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m);
  if (!section) return [];
  const units: string[] = [];
  for (const m of section[1]!.matchAll(/^[-*]\s*(?:\*\*)?`?([^:\n`*]+?)`?(?:\*\*)?\s*(?::|$)/gm)) {
    const slug = slugUnit(m[1]!);
    if (slug && !units.includes(slug)) units.push(slug);
  }
  return units;
}

export function parseRouting(text: string): Map<string, Routing> {
  const out = new Map<string, Routing>();
  for (const m of text.matchAll(/^[-*]\s*`?([a-z][a-z-]*(?:@[a-z0-9-]+)?)`?\s*:\s*(run|skip)\b[ \t]*(?:[—–-]+[ \t]*(.*))?$/gim)) {
    out.set(m[1]!.toLowerCase(), { run: m[2]!.toLowerCase() === "run", reason: (m[3] ?? "").trim() });
  }
  return out;
}

function readIfExists(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

const withUnit = (text: string, unit?: string): string => (unit ? text.replaceAll("{unit}", unit) : text);
export const taskOutput = (task: AidlcTask): string => withUnit(task.stage.output, task.unit);
const taskLabel = (task: AidlcTask): string => (task.unit ? `${task.stage.title} [${task.unit}]` : task.stage.title);

export function routingFor(root: string, task: AidlcTask): Routing | undefined {
  let found: Routing | undefined;
  for (const earlier of STAGES) {
    if (earlier.phase !== "inception") continue;
    if (earlier.id === task.stage.id) break;
    const text = readIfExists(join(root, earlier.output));
    if (text === null) continue;
    const routes = parseRouting(text);
    const hit = (task.unit ? routes.get(task.key) : undefined) ?? routes.get(task.stage.id);
    if (hit) found = hit;
  }
  return found;
}

export function shouldRun(root: string, task: AidlcTask, state?: AidlcState): Routing {
  const { stage } = task;
  if (!stage.conditional) return { run: true, reason: "" };
  if (existsSync(join(root, taskOutput(task)))) return { run: false, reason: "output already exists" };
  if (stage.requires && state) {
    const needed = taskOf(stageById(stage.requires)!, task.unit);
    if (statusOf(state, needed) === "skipped") return { run: false, reason: `${stage.requires} was skipped` };
  }
  return routingFor(root, task) ?? { run: !stage.skipByDefault, reason: "no routing decision recorded" };
}

export function stepsOf(task: AidlcTask, root?: string): AidlcStep[] {
  const { stage, unit } = task;
  const label = taskLabel(task);
  const planFile = stage.plan ? withUnit(stage.plan.output, unit) : undefined;
  const mainPrompt = withUnit([(root && loadOverride(root, stage.id)) || stage.prompt, stage.routing].filter(Boolean).join("\n"), unit);
  const main: AidlcStep = {
    part: "main",
    label,
    output: taskOutput(task),
    questions: unit ? `${DOCS_DIR}/${stage.id}-${unit}-questions.md` : questionsFile(stage),
    prompt: planFile ? `Execute the approved plan at ${planFile}: do its steps in order and tick each checkbox ([x]) as you finish it.\n${mainPrompt}` : mainPrompt,
    gate: stage.gate,
    planFile,
  };
  if (!stage.plan || !planFile) return [main];
  const plan: AidlcStep = {
    part: "plan",
    label: `${label}: plan`,
    output: planFile,
    questions: planFile,
    prompt: `Part 1, planning. Do not generate the final artifacts yet.\n${withUnit((root && loadOverride(root, `${stage.id}.plan`)) || stage.plan.prompt, unit)}\nEmbed the questions in the plan file itself using the question format below, and use a [ ] checkbox for every plan step.`,
    gate: true,
  };
  return [plan, main];
}

export function buildStagePrompt(task: AidlcTask, state: AidlcState, extra?: string, step?: AidlcStep, root?: string): string {
  const { stage, unit } = task;
  const current = step ?? stepsOf(task, root).at(-1)!;
  const known = stage.inputs
    .map((id) => stageById(id))
    .filter((s): s is NonNullable<typeof s> => !!s)
    .map((s) => withUnit(s.output, s.perUnit ? unit : undefined))
    .filter((o) => !o.includes("{unit}") && (!root || existsSync(join(root, o))));
  const header = `${stage.title} (${stage.phase} phase)${unit ? `, unit: ${unit}` : ""}${step?.part === "plan" ? ", part 1: planning" : ""}`;
  const lines = [
    `# AI-DLC stage: ${header}`,
    `Original request: ${state.request}`,
    unit ? `Units in build order: ${state.units.join(", ")}. You are working on the unit "${unit}" only.` : "",
    known.length ? `Read these earlier artifacts first: ${known.join(", ")}` : "",
    `Output file: ${current.output}`,
    current.part === "plan" ? "" : `Questions file (only if you need answers): ${current.questions}`,
    "",
    current.prompt,
    "",
    QUESTION_FORMAT,
    "",
    `Rules: ${withUnit(stage.rules ?? DEFAULT_RULES, unit)}`,
    extra ? `\n${extra}` : "",
  ];
  return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n").replace(/\n{3,}/g, "\n\n");
}

async function runOnce(host: AidlcHost, task: AidlcTask, state: AidlcState, step: AidlcStep, extra?: string): Promise<boolean> {
  const free = task.stage.writesCode === true;
  host.setWriteScope?.(free ? null : [DOCS_DIR], !free && !task.stage.freeBash);
  const res = await host.runStage(buildStagePrompt(task, state, extra, step, host.root));
  return !res.aborted;
}

function cancelled(host: AidlcHost, label: string): false {
  appendAudit(host.root, { heading: `${label}: cancelled`, context: "user cancelled at a prompt" });
  return false;
}

async function answerQuestions(host: AidlcHost, task: AidlcTask, state: AidlcState, step: AidlcStep): Promise<boolean> {
  const file = join(host.root, step.questions);
  for (let round = 0; round < MAX_QUESTION_ROUNDS; round++) {
    const text = readIfExists(file);
    if (text === null || !hasUnanswered(text)) return true;
    appendAudit(host.root, { heading: `${step.label}: questions`, response: `Waiting for answers in ${step.questions}` });
    const reply = await host.ask(`Please answer the questions in ${step.questions} (fill in each [Answer]: tag), then reply "done".`, { type: "questions", title: step.label, file: step.questions });
    if (reply === null) return cancelled(host, step.label);
    appendAudit(host.root, { heading: `${step.label}: questions answered`, input: reply, context: host.auto ? "auto-answered" : undefined });
    const note = `The user answered the questions file${reply.trim() ? ` and said: ${reply.trim()}` : ""}. Read it, check for contradictions or vague answers (add follow-up questions with empty [Answer]: tags if needed), then finish the step output.`;
    if (!(await runOnce(host, task, state, step, note))) return false;
  }
  return true;
}

async function finishPlan(host: AidlcHost, task: AidlcTask, state: AidlcState, step: AidlcStep, planFile: string): Promise<"ok" | "aborted"> {
  for (let nudge = 0; nudge < MAX_PLAN_NUDGES; nudge++) {
    const open = countUnchecked(readIfExists(join(host.root, planFile)) ?? "");
    if (open === 0) return "ok";
    const note = `${planFile} still has ${open} unchecked step(s). Finish them and tick each one ([x]) as you complete it.`;
    if (!(await runOnce(host, task, state, step, note))) return "aborted";
  }
  const left = countUnchecked(readIfExists(join(host.root, planFile)) ?? "");
  if (left > 0) host.say(`${planFile} still has ${left} unchecked step(s); continuing to review.`);
  return "ok";
}

async function runStep(host: AidlcHost, task: AidlcTask, state: AidlcState, step: AidlcStep): Promise<"done" | "aborted"> {
  appendAudit(host.root, { heading: `${step.label}: start`, input: state.request, context: task.stage.phase });
  host.say(`AI-DLC · ${step.label}`);
  let extra: string | undefined;
  const earlier = readIfExists(join(host.root, step.questions));
  if (earlier !== null && !hasUnanswered(earlier) && step.part === "main") {
    extra = `${step.questions} already exists with the user's answers. Read it and use it; do not rewrite it or ask the same questions again.`;
  }

  for (let revision = 0; revision <= MAX_REVISIONS; revision++) {
    if (!(await runOnce(host, task, state, step, extra))) return "aborted";
    if (!(await answerQuestions(host, task, state, step))) return "aborted";

    if (!existsSync(join(host.root, step.output))) {
      if (!(await runOnce(host, task, state, step, `The output file ${step.output} does not exist. Write it now.`))) return "aborted";
      if (!existsSync(join(host.root, step.output))) {
        host.say(`${step.label} did not produce ${step.output}.`);
        return "aborted";
      }
    }

    if (step.part === "main" && step.planFile) {
      if ((await finishPlan(host, task, state, step, step.planFile)) === "aborted") return "aborted";
    }

    if (!step.gate) {
      appendAudit(host.root, { heading: `${step.label}: complete`, context: "no approval gate" });
      return "done";
    }

    const reply = await host.ask(`${step.label} is ready for review: ${step.output}\nReply "approve" to continue, or describe the changes you want. Esc cancels the run.`, { type: "gate", title: step.label, file: step.output });
    if (reply === null) {
      cancelled(host, step.label);
      return "aborted";
    }
    const approved = APPROVE.test(reply);
    appendAudit(host.root, { heading: `${step.label}: approval`, input: reply, context: approved ? (host.auto ? "auto-approved" : "approved") : "changes requested" });
    if (approved) return "done";
    extra = `The user reviewed ${step.output} and requested changes. Update the files, then finish.\nUser feedback: ${reply}`;
  }
  host.say(`${step.label} reached the revision limit.`);
  return "aborted";
}

async function runTask(host: AidlcHost, task: AidlcTask, state: AidlcState): Promise<"done" | "aborted"> {
  for (const step of stepsOf(task, host.root)) {
    if (step.part === "plan" && statusOf(state, task) === "planned") continue;
    if ((await runStep(host, task, state, step)) === "aborted") return "aborted";
    if (step.part === "plan") {
      state.stages[task.key] = "planned";
      saveState(host.root, state);
    }
  }
  return "done";
}

function enterConstruction(host: AidlcHost, state: AidlcState): void {
  const found = parseUnits(readIfExists(join(host.root, UNITS_FILE)) ?? "");
  setUnits(state, found.length > 0 ? found : ["main"]);
  saveState(host.root, state);
  appendAudit(host.root, { heading: "Construction started", context: `units in build order: ${state.units.join(", ")}` });
  host.say(`AI-DLC · Construction, units in build order: ${state.units.join(", ")}`);
}

export async function runAidlc(host: AidlcHost, request?: string): Promise<AidlcResult> {
  try {
    return await runLoop(host, request);
  } finally {
    host.setWriteScope?.(null);
  }
}

function isComplete(state: AidlcState): boolean {
  return state.units.length > 0 && !nextTask(state);
}

function archiveDocs(root: string): string {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  let target = `${DOCS_DIR}-${stamp}`;
  for (let n = 2; existsSync(join(root, target)); n++) target = `${DOCS_DIR}-${stamp}-${n}`;
  renameSync(join(root, DOCS_DIR), join(root, target));
  return target;
}

async function runLoop(host: AidlcHost, request?: string): Promise<AidlcResult> {
  let state = loadState(host.root);
  const wanted = request?.trim();
  if (state && wanted && wanted !== state.request) {
    if (!isComplete(state)) {
      host.say(`An AI-DLC run is still open: "${state.request}". Type /aidlc resume to continue it, or move ${DOCS_DIR}/ away to start a new one.`);
      return { completed: false };
    }
    host.say(`The finished run "${state.request}" was moved to ${archiveDocs(host.root)}/.`);
    state = null;
  } else if (state && !wanted && isComplete(state)) {
    host.say(`The AI-DLC run "${state.request}" is already complete. Start a new one with /aidlc <request>.`);
    return { completed: false };
  }
  if (!state) {
    if (!request?.trim()) {
      host.say("Usage: /aidlc <request>   (no AI-DLC run found to resume)");
      return { completed: false };
    }
    state = newState(request.trim());
    appendAudit(host.root, { heading: "AI-DLC run started", input: request });
    saveState(host.root, state);
  } else {
    host.say(`Resuming AI-DLC run: ${state.request}`);
  }

  for (;;) {
    const task = nextTask(state);
    if (!task) {
      if (state.units.length > 0) break;
      enterConstruction(host, state);
      continue;
    }
    const decision = shouldRun(host.root, task, state);
    if (!decision.run) {
      state.stages[task.key] = "skipped";
      saveState(host.root, state);
      appendAudit(host.root, { heading: `${taskLabel(task)}: skipped`, context: decision.reason });
      host.say(`AI-DLC · ${taskLabel(task)} skipped${decision.reason ? ` — ${decision.reason}` : ""}`);
      continue;
    }
    if ((await runTask(host, task, state)) === "aborted") {
      host.say(`AI-DLC stopped at ${taskLabel(task)}. Type /aidlc resume to continue.`);
      return { completed: false, stoppedAt: task.key };
    }
    state.stages[task.key] = "done";
    saveState(host.root, state);
  }
  appendAudit(host.root, { heading: "AI-DLC complete", context: "Operations is a placeholder in AI-DLC 1.x" });
  host.say(`AI-DLC complete. Documents are in ${DOCS_DIR}/ and build and test results in ${DOCS_DIR}/construction/build-and-test/. Operations (deployment, monitoring) is a placeholder in AI-DLC 1.x.`);
  return { completed: true };
}
