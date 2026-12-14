import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { reportProblem } from "./problems.ts";
import { getWorktreesDir } from "../config/paths.ts";

const run = promisify(execFile);

export interface Worktree {
  path: string;
  branch: string;
  repoRoot: string;
  base: string;
}

export interface WorktreeOutcome {
  kept: boolean;
  path: string;
  branch: string;
  summary: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

let gitQueue: Promise<unknown> = Promise.resolve();

/** Git locks shared refs while adding or removing worktrees, so parallel subagents take turns. */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const result = gitQueue.then(work);
  gitQueue = result.catch(() => undefined);
  return result;
}

export function createWorktree(workspaceRoot: string, id: string): Promise<Worktree> {
  return oneAtATime(() => addWorktree(workspaceRoot, id));
}

async function addWorktree(workspaceRoot: string, id: string): Promise<Worktree> {
  const repoRoot = await git(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  const snapshot = (await git(repoRoot, ["stash", "create"]).catch(() => "")) || "HEAD";
  const dir = join(getWorktreesDir(), `${repoRoot.split("/").pop()}-${id}`);
  mkdirSync(getWorktreesDir(), { recursive: true });
  const branch = `apzur/${id}`;
  await git(repoRoot, ["worktree", "add", "-b", branch, dir, snapshot]);
  const base = await git(dir, ["rev-parse", "HEAD"]);
  return { path: dir, branch, repoRoot, base };
}

export function finishWorktree(wt: Worktree, keepAlways = false): Promise<WorktreeOutcome> {
  return oneAtATime(() => closeWorktree(wt, keepAlways));
}

async function closeWorktree(wt: Worktree, keepAlways: boolean): Promise<WorktreeOutcome> {
  let status = "";
  let ahead = "";
  let unknown = false;
  try {
    status = await git(wt.path, ["status", "--porcelain"]);
    ahead = (await git(wt.path, ["rev-list", `${wt.base}..HEAD`])).trim();
  } catch (err) {
    unknown = true;
    reportProblem("worktree", `Could not inspect ${wt.path}; it was kept so no work is lost`, err);
  }
  const changed = unknown || status.length > 0 || ahead.length > 0;
  if (!changed && !keepAlways) {
    await git(wt.repoRoot, ["worktree", "remove", "--force", wt.path]).catch((err) => reportProblem("worktree", `Could not remove ${wt.path}`, err));
    await git(wt.repoRoot, ["branch", "-D", wt.branch]).catch((err) => reportProblem("worktree", `Could not delete branch ${wt.branch}`, err));
    return { kept: false, path: wt.path, branch: wt.branch, summary: "no changes; worktree removed" };
  }
  const stat = await git(wt.path, ["diff", "--stat", "HEAD"]).catch(() => "");
  const files = status.split("\n").filter(Boolean).length;
  return {
    kept: true,
    path: wt.path,
    branch: wt.branch,
    summary: `${files} changed file(s) kept in ${wt.path} (branch ${wt.branch}). Review with: git -C ${wt.path} diff${stat ? `\n${stat}` : ""}\nTo take the changes: git -C ${wt.path} add -A && git -C ${wt.path} commit -m "<message>", then git merge ${wt.branch} from the main workspace. To discard: git worktree remove --force ${wt.path} && git branch -D ${wt.branch}`,
  };
}
