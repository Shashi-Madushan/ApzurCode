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

const MAX_QUESTION_ROUNDS = 3;
const MAX_REVISIONS = 5;
const APPROVE = /^\s*(y|yes|ok|approve|approved|continue|go|lgtm)\b/i;

export function hasUnanswered(text: string): boolean {
  return /^\[Answer\]:[ \t]*$/m.test(text);
}

function readIfExists(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

export function buildStagePrompt(stage: AidlcStage, state: AidlcState, extra?: string): string {
  const inputs = stage.inputs.map((id) => stageById(id)?.output).filter(Boolean) as string[];
  return [
    `# AI-DLC stage: ${stage.title} (${stage.phase} phase)`,
    `Original request: ${state.request}`,
    inputs.length ? `Read these earlier artifacts first: ${inputs.join(", ")}` : "",
    `Output file: ${stage.output}`,
    `Questions file (only if you need answers): ${questionsFile(stage)}`,
    "",
    stage.prompt,
    "",
    QUESTION_FORMAT,
    "",
    `Rules: write only inside ${DOCS_DIR}/ in this stage; do not start any later stage; do not ask questions in chat. End with a short summary of what you produced.`,
    extra ? `\n${extra}` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

async function runOnce(host: AidlcHost, stage: AidlcStage, state: AidlcState, extra?: string): Promise<boolean> {
  const res = await host.runStage(buildStagePrompt(stage, state, extra));
  return !res.aborted;
}

function cancelled(host: AidlcHost, stage: AidlcStage): false {
  appendAudit(host.root, { heading: `${stage.title}: cancelled`, context: "user cancelled at a prompt" });
  return false;
}

async function answerQuestions(host: AidlcHost, stage: AidlcStage, state: AidlcState): Promise<boolean> {
  const file = join(host.root, questionsFile(stage));
  for (let round = 0; round < MAX_QUESTION_ROUNDS; round++) {
    const text = readIfExists(file);
    if (text === null) return true;
    if (!hasUnanswered(text)) return true;
    appendAudit(host.root, { heading: `${stage.title}: questions`, response: `Waiting for answers in ${questionsFile(stage)}` });
    const reply = await host.ask(`Please answer the questions in ${questionsFile(stage)} (fill in each [Answer]: tag), then reply "done".`);
    if (reply === null) return cancelled(host, stage);
    appendAudit(host.root, { heading: `${stage.title}: questions answered`, input: reply });
    if (!(await runOnce(host, stage, state, "The user answered the questions file. Read it, check for contradictions or gaps, then finish the stage output."))) return false;
  }
  return true;
}

async function runStage(host: AidlcHost, stage: AidlcStage, state: AidlcState): Promise<"done" | "aborted"> {
  appendAudit(host.root, { heading: `${stage.title}: start`, input: state.request, context: stage.phase });
  host.say(`AI-DLC · ${stage.title}`);
  let extra: string | undefined;
  const earlier = readIfExists(join(host.root, questionsFile(stage)));
  if (earlier !== null && !hasUnanswered(earlier)) {
    extra = `${questionsFile(stage)} already exists with the user's answers. Read it and use it; do not rewrite it or ask the same questions again.`;
  }

  for (let revision = 0; revision <= MAX_REVISIONS; revision++) {
    if (!(await runOnce(host, stage, state, extra))) return "aborted";
    if (!(await answerQuestions(host, stage, state))) return "aborted";

    if (!existsSync(join(host.root, stage.output))) {
      if (!(await runOnce(host, stage, state, `The output file ${stage.output} does not exist. Write it now.`))) return "aborted";
      if (!existsSync(join(host.root, stage.output))) {
        host.say(`${stage.title} did not produce ${stage.output}. Stopping; run /aidlc resume to retry.`);
        return "aborted";
      }
    }

    if (!stage.gate) {
      appendAudit(host.root, { heading: `${stage.title}: complete`, context: "no approval gate" });
      return "done";
    }

    const reply = await host.ask(`${stage.title} is ready for review: ${stage.output}\nReply "approve" to continue, or describe the changes you want. Esc cancels the run.`);
    if (reply === null) {
      cancelled(host, stage);
      return "aborted";
    }
    appendAudit(host.root, { heading: `${stage.title}: approval`, input: reply, context: APPROVE.test(reply) ? "approved" : "changes requested" });
    if (APPROVE.test(reply)) return "done";
    extra = `The user reviewed ${stage.output} and requested changes. Update the files, then finish.\nUser feedback: ${reply}`;
  }
  host.say(`${stage.title} reached the revision limit. Run /aidlc resume to continue.`);
  return "aborted";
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
    if (state.stages[stage.id] !== "pending") continue;
    const outcome = await runStage(host, stage, state);
    if (outcome === "aborted") return { completed: false, stoppedAt: stage.id };
    state.stages[stage.id] = "done";
    saveState(host.root, state);
  }
  appendAudit(host.root, { heading: "Phase 1 complete", context: "Construction stages are not implemented yet" });
  host.say(`AI-DLC inception complete. Artifacts are in ${DOCS_DIR}/. Construction stages arrive in a later phase.`);
  return { completed: true };
}
