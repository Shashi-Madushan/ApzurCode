import { existsSync, realpathSync, statSync } from "node:fs";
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

export function recordFileState(ctx: Pick<ToolExecutionContext, "fileState">, fullPath: string): void {
  if (!ctx.fileState) return;
  try {
    ctx.fileState.set(fullPath, statSync(fullPath).mtimeMs);
  } catch {
    ctx.fileState.delete(fullPath);
  }
}

export function staleFileError(ctx: Pick<ToolExecutionContext, "fileState">, fullPath: string): string | null {
  const known = ctx.fileState?.get(fullPath);
  if (known === undefined) return null;
  try {
    if (statSync(fullPath).mtimeMs !== known) {
      return `Error: ${fullPath} changed on disk since you last read or wrote it. Re-read it with read_file before editing.`;
    }
  } catch {
    return null;
  }
  return null;
}
