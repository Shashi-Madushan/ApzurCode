import { reportProblem } from "../core/problems.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DOCS_DIR, STAGES, type AidlcStage } from "./stages.ts";

export type StageStatus = "pending" | "planned" | "done" | "skipped";

export interface AidlcState {
  request: string;
  startedAt: string;
  units: string[];
  stages: Record<string, StageStatus>;
}

export interface AidlcTask {
  stage: AidlcStage;
  unit?: string;
  key: string;
}

export function statePath(root: string): string {
  return join(root, DOCS_DIR, "aidlc-state.md");
}

export function taskOf(stage: AidlcStage, unit?: string): AidlcTask {
  return { stage, unit, key: unit ? `${stage.id}@${unit}` : stage.id };
}

export function tasksOf(state: AidlcState): AidlcTask[] {
  const tasks = STAGES.filter((s) => s.phase === "inception").map((s) => taskOf(s));
  if (state.units.length === 0) return tasks;
  for (const unit of state.units) for (const s of STAGES) if (s.perUnit) tasks.push(taskOf(s, unit));
  for (const s of STAGES) if (s.phase === "construction" && !s.perUnit) tasks.push(taskOf(s));
  return tasks;
}

export function statusOf(state: AidlcState, task: AidlcTask): StageStatus {
  return state.stages[task.key] ?? "pending";
}

export function nextTask(state: AidlcState): AidlcTask | undefined {
  return tasksOf(state).find((t) => {
    const status = statusOf(state, t);
    return status === "pending" || status === "planned";
  });
}

export function newState(request: string, now = new Date()): AidlcState {
  return { request, startedAt: now.toISOString(), units: [], stages: {} };
}

export function setUnits(state: AidlcState, units: string[]): void {
  state.units = units;
}

export function renderState(state: AidlcState): string {
  const line = (t: AidlcTask) => {
    const status = statusOf(state, t);
    return `- [${status === "pending" || status === "planned" ? " " : "x"}] ${t.key} — ${status}`;
  };
  const tasks = tasksOf(state);
  const next = nextTask(state);
  const out = [
    "# AI-DLC State",
    "",
    `**Request**: ${JSON.stringify(state.request)}`,
    `**Started**: ${state.startedAt}`,
    `**Current stage**: ${next ? next.key : state.units.length ? "complete" : "construction"}`,
    "",
    "## Stages",
    ...tasks.filter((t) => t.stage.phase === "inception").map(line),
  ];
  if (state.units.length > 0) {
    out.push("", "## Units", ...state.units.map((u) => `- unit: ${u}`));
    out.push("", "## Construction", ...tasks.filter((t) => t.stage.phase === "construction").map(line));
  }
  return `${out.join("\n")}\n`;
}

export function parseState(text: string): AidlcState | null {
  const request = text.match(/^\*\*Request\*\*: (.+)$/m);
  const started = text.match(/^\*\*Started\*\*: (.+)$/m);
  if (!request || !started) return null;
  let parsedRequest: string;
  try {
    parsedRequest = JSON.parse(request[1]!) as string;
  } catch {
    return null;
  }
  const stages: Record<string, StageStatus> = {};
  for (const m of text.matchAll(/^- \[[ x]\] (\S+) — (pending|planned|done|skipped)$/gm)) {
    stages[m[1]!] = m[2] as StageStatus;
  }
  const units = [...text.matchAll(/^- unit: (\S+)$/gm)].map((m) => m[1]!);
  return { request: parsedRequest, startedAt: started[1]!.trim(), units, stages };
}

export function loadState(root: string): AidlcState | null {
  const file = statePath(root);
  if (!existsSync(file)) return null;
  try {
    const state = parseState(readFileSync(file, "utf8"));
    if (!state) reportProblem("aidlc", `${file} is not in the expected format, so the saved run cannot be resumed`);
    return state;
  } catch (err) {
    reportProblem("aidlc", `${file} could not be read`, err);
    return null;
  }
}

export function saveState(root: string, state: AidlcState): void {
  const file = statePath(root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderState(state));
}
