import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, finishWorktree } from "../../src/core/worktree.ts";
import { taskOutputTool, taskTool } from "../../src/tools/task.ts";
import type { ToolExecutionContext } from "../../src/tools/types.ts";

const home = mkdtempSync(join(tmpdir(), "apzur-wt-home-"));
const previousHome = process.env.APZUR_HOME;
const repo = mkdtempSync(join(tmpdir(), "apzur-wt-repo-"));
const sh = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
sh("init", "-q");
sh("config", "user.email", "t@t");
sh("config", "user.name", "t");
writeFileSync(join(repo, "a.txt"), "one\n");
sh("add", ".");
sh("commit", "-qm", "init");

beforeAll(() => {
  process.env.APZUR_HOME = home;
});

afterAll(() => {
  if (previousHome === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = previousHome;
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("worktree isolation", () => {
  test("removes an untouched worktree", async () => {
    const wt = await createWorktree(repo, "clean");
    expect(existsSync(join(wt.path, "a.txt"))).toBe(true);
    const out = await finishWorktree(wt);
    expect(out.kept).toBe(false);
    expect(existsSync(wt.path)).toBe(false);
  });

  test("keeps a modified worktree and leaves the main tree alone", async () => {
    writeFileSync(join(repo, "a.txt"), "dirty\n");
    const wt = await createWorktree(repo, "dirty");
    expect(readFileSync(join(wt.path, "a.txt"), "utf8")).toBe("dirty\n");
    writeFileSync(join(wt.path, "a.txt"), "child\n");
    const out = await finishWorktree(wt);
    expect(out.kept).toBe(true);
    expect(out.summary).toContain(wt.branch);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("dirty\n");
  });
});

describe("background task", () => {
  const ctx = (spawn: ToolExecutionContext["spawnSubAgent"]) =>
    ({ spawnSubAgent: spawn, signal: new AbortController().signal }) as unknown as ToolExecutionContext;

  test("returns an id, then the report through task_output", async () => {
    const spawn: ToolExecutionContext["spawnSubAgent"] = async () => ({
      ok: true,
      finalText: "found it",
      steps: 2,
      totalTokens: 10,
      aborted: false,
    });
    const started = await taskTool.execute({ description: "d", prompt: "p", background: true }, ctx(spawn));
    const id = /task_\d+/.exec(started.output)![0];
    const done = await taskOutputTool.execute({ task_id: id, wait: true }, ctx(spawn));
    expect(done.ok).toBe(true);
    expect(done.output).toContain("found it");
  });

  test("passes isolation through", async () => {
    let seen: unknown;
    const spawn: ToolExecutionContext["spawnSubAgent"] = async (req) => {
      seen = req.isolation;
      return { ok: true, finalText: "x", steps: 1, totalTokens: 1, aborted: false };
    };
    await taskTool.execute({ description: "d", prompt: "p", isolation: "worktree" }, ctx(spawn));
    expect(seen).toBe("worktree");
  });
});
