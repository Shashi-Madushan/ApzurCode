import { appendFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { getProblemLogPath } from "../config/paths.ts";

export interface Problem {
  scope: string;
  message: string;
  at: number;
}

const MAX_KEPT = 50;
const recent: Problem[] = [];
const seen = new Set<string>();
const listeners = new Set<(problem: Problem) => void>();

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isMissingFile(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function reportProblem(scope: string, message: string, err?: unknown): void {
  const text = err === undefined ? message : `${message} (${errorMessage(err)})`;
  const key = `${scope}|${text}`;
  if (seen.has(key)) return;
  seen.add(key);
  const problem: Problem = { scope, message: text, at: Date.now() };
  recent.push(problem);
  if (recent.length > MAX_KEPT) recent.shift();
  try {
    const path = getProblemLogPath();
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${new Date(problem.at).toISOString()} [${scope}] ${text}\n`, "utf8");
  } catch {
    // the log is the last resort; if it cannot be written the listeners still hear about it
  }
  for (const listener of listeners) {
    try {
      listener(problem);
    } catch {
      continue;
    }
  }
}

export function recentProblems(): Problem[] {
  return [...recent];
}

export function onProblem(listener: (problem: Problem) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetProblems(): void {
  recent.length = 0;
  seen.clear();
}

export function backupCorruptFile(path: string): string | null {
  const target = `${path}.corrupt-${Date.now()}`;
  try {
    renameSync(path, target);
    return target;
  } catch {
    return null;
  }
}

export function reportCorruptFile(scope: string, path: string, err: unknown, effect: string): string | null {
  const backup = backupCorruptFile(path);
  reportProblem(scope, `${path} could not be read${backup ? `; it was moved to ${backup}` : ""}. ${effect}`, err);
  return backup;
}
