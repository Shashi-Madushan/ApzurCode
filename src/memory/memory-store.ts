import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_LIMITS, type LimitsConfig } from "../config/limits.ts";
import { getProjectMemoryPath, getUserMemoryPath } from "../config/paths.ts";
import { withFileLock } from "./file-lock.ts";
import {
  appendNotes,
  enforceMemoryCap,
  newMemoryDoc,
  parseMemoryDoc,
  replaceNote,
  sanitizeNotes,
  sanitizeSectionTitle,
  serializeMemoryDoc,
  type NoteMatch,
} from "./memory-doc.ts";

export type MemoryScope = "project" | "user";

const TITLES: Record<MemoryScope, string> = { project: "Project Memory", user: "User Memory" };

export function getMemoryPath(scope: MemoryScope, workspaceRoot: string): string {
  return scope === "user" ? getUserMemoryPath() : getProjectMemoryPath(workspaceRoot);
}

export type MemoryOperation =
  | { kind: "append"; section: string; notes: string[] }
  | { kind: "replace"; section: string; find: string; notes: string[] }
  | { kind: "delete"; section: string; find: string };

export interface MemoryWriteOutcome {
  path: string;
  section: string;
  /** Notes that were new to the file. */
  added: string[];
  /** Notes that already existed and were moved to the end of their section. */
  touched: string[];
  /** For replace and delete: how the note to change was found. */
  match: NoteMatch;
  /** Notes removed to bring the file back under its caps. */
  evicted: number;
}

/**
 * Applies one change to a memory file under a lock, then enforces the caps. The write is
 * atomic (temp file and rename). Nothing is written when the change is a no-op or fails.
 */
export async function updateMemory(
  scope: MemoryScope,
  workspaceRoot: string,
  limits: LimitsConfig["memory"],
  op: MemoryOperation
): Promise<MemoryWriteOutcome> {
  const section = sanitizeSectionTitle(op.section);
  if (!section) throw new Error("A memory section name is required.");
  const path = getMemoryPath(scope, workspaceRoot);
  mkdirSync(dirname(path), { recursive: true });

  return withFileLock(path, () => {
    const doc = existsSync(path) ? parseMemoryDoc(readFileSync(path, "utf8")) : newMemoryDoc(TITLES[scope]);
    const notes = op.kind === "delete" ? [] : sanitizeNotes(op.notes.join("\n"));

    let added: string[] = [];
    let touched: string[] = [];
    let match: NoteMatch = "ok";
    if (op.kind === "append") {
      ({ added, touched } = appendNotes(doc, section, notes));
    } else {
      match = replaceNote(doc, section, op.find, notes);
    }

    let evicted = 0;
    if (match === "ok" && (op.kind === "append" ? added.length + touched.length > 0 : true)) {
      evicted = enforceMemoryCap(doc, limits.maxMemoryLines, limits.maxMemoryBytes);
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      writeFileSync(tmp, `${serializeMemoryDoc(doc)}\n`, "utf8");
      renameSync(tmp, path);
    }
    return { path, section, added, touched, match, evicted };
  });
}
