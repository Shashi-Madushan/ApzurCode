import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendAudit } from "./audit.ts";
import { loadState, newState, saveState, type AidlcState } from "./state.ts";
import { DOCS_DIR, QUESTION_FORMAT, STAGES, questionsFile, stageById, type AidlcStage } from "./stages.ts";

export interface AidlcHost {
  root: string;
  runStage(prompt: string): Promise<{ aborted: boolean }>;
  ask(question: string): Promise<string | null>;
  say(text: string): void;
}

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
}

export interface Routing {
  run: boolean;
  reason: string;
}

const MAX_QUESTION_ROUNDS = 3;
const MAX_REVISIONS = 5;
const MAX_PLAN_NUDGES = 2;
const APPROVE = /^\s*(y|yes|ok|approve|approved|continue|go|lgtm)\b/i;

export function hasUnanswered(text: string): boolean {
  return /^\[Answer\]:[ \t]*$/m.test(text);
}

export function countUnchecked(text: string): number {
  return (text.match(/^\s*(?:[-*]\s*)?\[ \]/gm) ?? []).length;
}

export function parseRouting(text: string): Map<string, Routing> {
  const out = new Map<string, Routing>();
  for (const m of text.matchAll(/^[-*]\s*`?([a-z][a-z-]*)`?\s*:\s*(run|skip)\b[ \t]*(?:[—–-]+[ \t]*(.*))?$/gim)) {
    out.set(m[1]!.toLowerCase(), { run: m[2]!.toLowerCase() === "run", reason: (m[3] ?? "").trim() });
  }
  return out;
}

function readIfExists(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

export function routingFor(root: string, stage: AidlcStage): Routing | undefined {
  let found: Routing | undefined;
  for (const earlier of STAGES) {
    if (earlier.id === stage.id) break;
    const text = readIfExists(join(root, earlier.output));
    const hit = text === null ? undefined : parseRouting(text).get(stage.id);
    if (hit) found = hit;
  }
  return found;
}

export function shouldRun(root: string, stage: AidlcStage): Routing {
  if (!stage.conditional) return { run: true, reason: "" };
  if (existsSync(join(root, stage.output))) return { run: false, reason: "output already exists" };
  return routingFor(root, stage) ?? { run: !stage.skipByDefault, reason: "no routing decision recorded" };
}

export function stepsOf(stage: AidlcStage): AidlcStep[] {
  const main: AidlcStep = {
    part: "main",
    label: stage.title,
    output: stage.output,
    questions: questionsFile(stage),
    prompt: stage.plan
      ? `Execute the approved plan at ${stage.plan.output}: do its steps in order and tick each checkbox ([x]) as you finish it.\n${stage.prompt}`
      : stage.prompt,
    gate: stage.gate,
  };
  if (!stage.plan) return [main];
  const plan: AidlcStep = {
    part: "plan",
    label: `${stage.title}: plan`,
    output: stage.plan.output,
    questions: stage.plan.output,
    prompt: `Part 1, planning. Do not generate the final artifacts yet.\n${stage.plan.prompt}\nEmbed the questions in the plan file itself using the question format below, and use a [ ] checkbox for every plan step.`,
    gate: true,
  };
  return [plan, main];
}

export function buildStagePrompt(stage: AidlcStage, state: AidlcState, extra?: string, step?: AidlcStep, root?: string): string {
  const current = step ?? stepsOf(stage).at(-1)!;
  const known = stage.inputs.map((id) => stageById(id)?.output).filter((o): o is string => !!o && (!root || existsSync(join(root, o))));
  const header = step?.part === "plan" ? `${stage.title} (${stage.phase} phase), part 1: planning` : `${stage.title} (${stage.phase} phase)`;
  const lines = [
    `# AI-DLC stage: ${header}`,
    `Original request: ${state.request}`,
    known.length ? `Read these earlier artifacts first: ${known.join(", ")}` : "",
    `Output file: ${current.output}`,
    current.part === "plan" ? "" : `Questions file (only if you need answers): ${current.questions}`,
    "",
    current.prompt,
    "",
    QUESTION_FORMAT,
    "",
    `Rules: write only inside ${DOCS_DIR}/ in this stage; do not start any later stage; do not ask questions in chat. End with a short summary of what you produced.`,
    extra ? `\n${extra}` : "",
  ];
  return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n").replace(/\n{3,}/g, "\n\n");
}

async function runOnce(host: AidlcHost, stage: AidlcStage, state: AidlcState, step: AidlcStep, extra?: string): Promise<boolean> {
  const res = await host.runStage(buildStagePrompt(stage, state, extra, step, host.root));
  return !res.aborted;
}

function cancelled(host: AidlcHost, label: string): false {
  appendAudit(host.root, { heading: `${label}: cancelled`, context: "user cancelled at a prompt" });
  return false;
}

async function answerQuestions(host: AidlcHost, stage: AidlcStage, state: AidlcState, step: AidlcStep): Promise<boolean> {
  const file = join(host.root, step.questions);
  for (let round = 0; round < MAX_QUESTION_ROUNDS; round++) {
    const text = readIfExists(file);
    if (text === null || !hasUnanswered(text)) return true;
    appendAudit(host.root, { heading: `${step.label}: questions`, response: `Waiting for answers in ${step.questions}` });
    const reply = await host.ask(`Please answer the questions in ${step.questions} (fill in each [Answer]: tag), then reply "done".`);
    if (reply === null) return cancelled(host, step.label);
    appendAudit(host.root, { heading: `${step.label}: questions answered`, input: reply });
    const note = "The user answered the questions file. Read it, check for contradictions or vague answers (add follow-up questions with empty [Answer]: tags if needed), then finish the step output.";
    if (!(await runOnce(host, stage, state, step, note))) return false;
  }
  return true;
}

async function runStep(host: AidlcHost, stage: AidlcStage, state: AidlcState, step: AidlcStep): Promise<"done" | "aborted"> {
  appendAudit(host.root, { heading: `${step.label}: start`, input: state.request, context: stage.phase });
  host.say(`AI-DLC · ${step.label}`);
  let extra: string | undefined;
  const earlier = readIfExists(join(host.root, step.questions));
  if (earlier !== null && !hasUnanswered(earlier) && step.part === "main") {
    extra = `${step.questions} already exists with the user's answers. Read it and use it; do not rewrite it or ask the same questions again.`;
  }

  for (let revision = 0; revision <= MAX_REVISIONS; revision++) {
    if (!(await runOnce(host, stage, state, step, extra))) return "aborted";
    if (!(await answerQuestions(host, stage, state, step))) return "aborted";

    if (!existsSync(join(host.root, step.output))) {
      if (!(await runOnce(host, stage, state, step, `The output file ${step.output} does not exist. Write it now.`))) return "aborted";
      if (!existsSync(join(host.root, step.output))) {
        host.say(`${step.label} did not produce ${step.output}. Stopping; run /aidlc resume to retry.`);
        return "aborted";
      }
    }

    if (step.part === "main" && stage.plan) {
      const settled = await finishPlan(host, stage, state, step, stage.plan.output);
      if (settled === "aborted") return "aborted";
    }

    if (!step.gate) {
      appendAudit(host.root, { heading: `${step.label}: complete`, context: "no approval gate" });
      return "done";
    }

    const reply = await host.ask(`${step.label} is ready for review: ${step.output}\nReply "approve" to continue, or describe the changes you want. Esc cancels the run.`);
    if (reply === null) {
      cancelled(host, step.label);
      return "aborted";
    }
    const approved = APPROVE.test(reply);
    appendAudit(host.root, { heading: `${step.label}: approval`, input: reply, context: approved ? "approved" : "changes requested" });
    if (approved) return "done";
    extra = `The user reviewed ${step.output} and requested changes. Update the files, then finish.\nUser feedback: ${reply}`;
  }
  host.say(`${step.label} reached the revision limit. Run /aidlc resume to continue.`);
  return "aborted";
}

async function finishPlan(host: AidlcHost, stage: AidlcStage, state: AidlcState, step: AidlcStep, planFile: string): Promise<"ok" | "aborted"> {
  for (let nudge = 0; nudge < MAX_PLAN_NUDGES; nudge++) {
    const open = countUnchecked(readIfExists(join(host.root, planFile)) ?? "");
    if (open === 0) return "ok";
    const note = `${planFile} still has ${open} unchecked step(s). Finish them and tick each one ([x]) as you complete it.`;
    if (!(await runOnce(host, stage, state, step, note))) return "aborted";
  }
  const left = countUnchecked(readIfExists(join(host.root, planFile)) ?? "");
  if (left > 0) host.say(`${planFile} still has ${left} unchecked step(s); continuing to review.`);
  return "ok";
}

async function runStage(host: AidlcHost, stage: AidlcStage, state: AidlcState): Promise<"done" | "aborted"> {
  for (const step of stepsOf(stage)) {
    if (step.part === "plan" && state.stages[stage.id] === "planned") continue;
    const outcome = await runStep(host, stage, state, step);
    if (outcome === "aborted") return "aborted";
    if (step.part === "plan") {
      state.stages[stage.id] = "planned";
      saveState(host.root, state);
    }
  }
  return "done";
}

export async function runAidlc(host: AidlcHost, request?: string): Promise<AidlcResult> {
  let state = loadState(host.root);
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

  for (const stage of STAGES) {
    const status = state.stages[stage.id];
    if (status === "done" || status === "skipped") continue;
    const decision = shouldRun(host.root, stage);
    if (!decision.run) {
      state.stages[stage.id] = "skipped";
      saveState(host.root, state);
      appendAudit(host.root, { heading: `${stage.title}: skipped`, context: decision.reason });
      host.say(`AI-DLC · ${stage.title} skipped${decision.reason ? ` — ${decision.reason}` : ""}`);
      continue;
    }
    const outcome = await runStage(host, stage, state);
    if (outcome === "aborted") return { completed: false, stoppedAt: stage.id };
    state.stages[stage.id] = "done";
    saveState(host.root, state);
  }
  appendAudit(host.root, { heading: "Inception complete", context: "Construction stages are not implemented yet" });
  host.say(`AI-DLC inception complete. Artifacts are in ${DOCS_DIR}/. Construction stages arrive in a later phase.`);
  return { completed: true };
}
