import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ToolExecutionContext } from "./types.ts";

type GuardCtx = Pick<ToolExecutionContext, "cwd" | "workspaceRoot" | "config">;
export type GuardResult = { ok: true; path: string } | { ok: false; error: string };

function realpathOfExisting(target: string): string {
  const missing: string[] = [];
  let cursor = target;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  try {
    return join(realpathSync(cursor), ...missing);
  } catch {
    return target;
  }
}

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function resolveWorkspacePath(ctx: GuardCtx, rawPath: string): GuardResult {
  const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(ctx.cwd, rawPath);
  const real = realpathOfExisting(absolute);
  const roots = [ctx.workspaceRoot, ...(ctx.config.allowedDirs ?? [])].map((r) => realpathOfExisting(resolve(r)));
  if (roots.some((root) => isInside(root, real))) return { ok: true, path: absolute };
  return {
    ok: false,
    error: `Error: ${absolute} is outside the workspace (${ctx.workspaceRoot}). Add the directory to "allowedDirs" in .apzur/settings.json to permit it.`,
  };
}

const MAX_HASHED_BYTES = 8 * 1024 * 1024;
const contentHashes = new WeakMap<object, Map<string, string>>();

function digest(data: Buffer | string): string {
  return createHash("sha1").update(data).digest("hex");
}

export function recordFileState(ctx: Pick<ToolExecutionContext, "fileState">, fullPath: string, content?: Buffer | string): void {
  const state = ctx.fileState;
  if (!state) return;
  try {
    const stat = statSync(fullPath);
    state.set(fullPath, stat.mtimeMs);
    let table = contentHashes.get(state);
    if (!table) contentHashes.set(state, (table = new Map()));
    if (stat.size > MAX_HASHED_BYTES) table.delete(fullPath);
    else table.set(fullPath, digest(content ?? readFileSync(fullPath)));
  } catch {
    state.delete(fullPath);
    contentHashes.get(state)?.delete(fullPath);
  }
}

export function staleFileError(ctx: Pick<ToolExecutionContext, "fileState">, fullPath: string): string | null {
  const state = ctx.fileState;
  const known = state?.get(fullPath);
  if (!state || known === undefined) return null;
  try {
    const mtime = statSync(fullPath).mtimeMs;
    if (mtime === known) return null;
    const expected = contentHashes.get(state)?.get(fullPath);
    if (expected !== undefined && digest(readFileSync(fullPath)) === expected) {
      state.set(fullPath, mtime);
      return null;
    }
    return `Error: ${fullPath} changed on disk since you last read or wrote it. Re-read it with read_file before editing.`;
  } catch {
    return null;
  }
}
