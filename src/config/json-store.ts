import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { reportCorruptFile } from "../core/problems.ts";
import { withFileLockSync } from "../memory/file-lock.ts";

type Json = unknown;
const isObject = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);

export function sameJson(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) if (!sameJson(a[k], b[k])) return false;
    return true;
  }
  return false;
}

const hasId = (v: Json): v is { id: string } => isObject(v) && typeof v.id === "string";
const idList = (v: Json): v is Array<{ id: string }> => Array.isArray(v) && v.length > 0 && v.every(hasId);

function mergeById(base: Json, mine: Array<{ id: string }>, theirs: Array<{ id: string }>): Array<{ id: string }> {
  const baseById = new Map((Array.isArray(base) ? base.filter(hasId) : []).map((x) => [x.id, x]));
  const mineById = new Map(mine.map((x) => [x.id, x]));
  const out: Array<{ id: string }> = [];
  for (const t of theirs) {
    const m = mineById.get(t.id);
    const b = baseById.get(t.id);
    if (m) out.push(mergeThreeWay(b, m, t) as { id: string });
    else if (!b || !sameJson(b, t)) out.push(t);
  }
  for (const m of mine) {
    if (theirs.some((t) => t.id === m.id)) continue;
    const b = baseById.get(m.id);
    if (!b || !sameJson(b, m)) out.push(m);
  }
  return out;
}

/**
 * Combines two edits of the same JSON document made from a common starting point.
 * Whatever only one side changed is kept; when both changed the same value, mine wins.
 */
export function mergeThreeWay(base: Json, mine: Json, theirs: Json): Json {
  if (sameJson(mine, base)) return theirs;
  if (sameJson(theirs, base)) return mine;
  if (isObject(mine) && isObject(theirs)) {
    const b = isObject(base) ? base : {};
    const out: Record<string, Json> = {};
    for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
      const value = mergeThreeWay(b[key], mine[key], theirs[key]);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (idList(mine) && idList(theirs)) return mergeById(base, mine, theirs);
  return mine;
}

export function writeJsonAtomic(path: string, value: Json, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // the temp file was never created
    }
    throw err;
  }
}

export function readJsonOr<T>(path: string, fallback: T, scope: string, effect: string): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (err) {
    reportCorruptFile(scope, path, err, effect);
    return fallback;
  }
}

/** Re-reads the file under a lock, applies the change to what is on disk now, and writes it back atomically. */
export function updateJsonFile<T>(
  path: string,
  change: (current: T) => T,
  opts: { fallback: T; scope: string; effect: string; mode?: number }
): T {
  return withFileLockSync(path, () => {
    const next = change(readJsonOr(path, opts.fallback, opts.scope, opts.effect));
    writeJsonAtomic(path, next, opts.mode ?? (existsSync(path) ? statSync(path).mode & 0o777 : undefined));
    return next;
  });
}

/** Saves my copy while keeping changes another process made to the file since my baseline. */
export function saveMergedJson<T>(
  path: string,
  args: { base: T; mine: T; normalize?: (raw: T) => T; scope: string; effect: string; mode?: number }
): T {
  return withFileLockSync(path, () => {
    const onDisk = existsSync(path) ? readJsonOr<T | null>(path, null, args.scope, args.effect) : null;
    const theirs = onDisk === null ? null : args.normalize ? args.normalize(onDisk) : onDisk;
    const merged = theirs === null ? args.mine : (mergeThreeWay(args.base, args.mine, theirs) as T);
    writeJsonAtomic(path, merged, args.mode);
    return merged;
  });
}
