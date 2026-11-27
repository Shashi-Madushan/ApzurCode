import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DOCS_DIR, STAGES } from "./stages.ts";

export type StageStatus = "pending" | "planned" | "done" | "skipped";

export interface AidlcState {
  request: string;
  startedAt: string;
  stages: Record<string, StageStatus>;
}

export function statePath(root: string): string {
  return join(root, DOCS_DIR, "aidlc-state.md");
}

export function newState(request: string, now = new Date()): AidlcState {
  const stages: Record<string, StageStatus> = {};
  for (const s of STAGES) stages[s.id] = "pending";
  return { request, startedAt: now.toISOString(), stages };
}

export function renderState(state: AidlcState): string {
  const next = STAGES.find((s) => state.stages[s.id] === "pending" || state.stages[s.id] === "planned");
  const lines = STAGES.map((s) => {
    const status = state.stages[s.id] ?? "pending";
    return `- [${status === "pending" || status === "planned" ? " " : "x"}] ${s.id} — ${status}`;
  });
  return [
    "# AI-DLC State",
    "",
    `**Request**: ${JSON.stringify(state.request)}`,
    `**Started**: ${state.startedAt}`,
    `**Current stage**: ${next ? next.id : "complete"}`,
    "",
    "## Stages",
    ...lines,
    "",
  ].join("\n");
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
  for (const s of STAGES) stages[s.id] = "pending";
  for (const m of text.matchAll(/^- \[[ x]\] (\S+) — (pending|planned|done|skipped)$/gm)) {
    if (m[1]! in stages) stages[m[1]!] = m[2] as StageStatus;
  }
  return { request: parsedRequest, startedAt: started[1]!.trim(), stages };
}

export function loadState(root: string): AidlcState | null {
  const file = statePath(root);
  if (!existsSync(file)) return null;
  try {
    return parseState(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function saveState(root: string, state: AidlcState): void {
  const file = statePath(root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderState(state));
}
