import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProjectMemoryPath, normalizeRemoteUrl } from "../../src/config/paths.ts";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { loadProjectMemory } from "../../src/session/project-memory.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { memoryWriteTool } from "../../src/tools/memory-write.ts";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
}

function makeRepo(parent: string, name: string, remote?: string): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  if (remote) git(dir, "remote", "add", "origin", remote);
  writeFileSync(join(dir, "a.txt"), "x");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return realpathSync(dir);
}

async function withHome(fn: (base: string) => void | Promise<void>): Promise<void> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "forge-ident-")));
  process.env.FORGE_HOME = join(base, ".forge-home");
  try {
    await fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function seedLegacy(root: string, text: string): string {
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 16);
  const file = join(process.env.FORGE_HOME!, "projects", hash, "MEMORY.md");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  return file;
}

describe("project memory identity", () => {
  test("normalizes ssh, https and plain remotes to one key", () => {
    const a = normalizeRemoteUrl("git@github.com:Org/Repo.git");
    expect(a).toBe("github.com/org/repo");
    expect(normalizeRemoteUrl("https://github.com/org/repo.git")).toBe(a);
    expect(normalizeRemoteUrl("https://user:tok@github.com/org/repo/")).toBe(a);
  });

  test("non-git directories keep the legacy path-hash key", () =>
    withHome((base) => {
      const dir = join(base, "plain");
      mkdirSync(dir);
      const legacy = seedLegacy(realpathSync(dir), "# Project Memory\n- plain fact\n");
      expect(getProjectMemoryPath(dir)).toBe(legacy);
      expect(loadProjectMemory(dir).autoMemory).toContain("plain fact");
    }));

  test("a repo with a remote migrates its legacy memory without orphaning it", () =>
    withHome((base) => {
      const repo = makeRepo(base, "proj", "git@github.com:acme/proj.git");
      const legacy = seedLegacy(repo, "# Project Memory\n- legacy fact\n");
      const resolved = getProjectMemoryPath(repo);
      expect(resolved).not.toBe(legacy);
      expect(existsSync(legacy)).toBe(true);
      expect(loadProjectMemory(repo).autoMemory).toContain("legacy fact");
      expect(getProjectMemoryPath(repo)).toBe(resolved);
    }));

  test("worktrees, moved repos and other clones of the same remote share memory", () =>
    withHome(async (base) => {
      const main = makeRepo(base, "main", "https://github.com/acme/proj.git");
      seedLegacy(main, "# Project Memory\n- shared fact\n");
      const mainPath = getProjectMemoryPath(main);

      const wt = join(base, "wt");
      git(main, "worktree", "add", "-q", wt, "-b", "feature");
      expect(getProjectMemoryPath(realpathSync(wt))).toBe(mainPath);
      expect(loadProjectMemory(wt).autoMemory).toContain("shared fact");

      const clone = makeRepo(base, "elsewhere", "git@github.com:acme/proj.git");
      expect(getProjectMemoryPath(clone)).toBe(mainPath);

      const config = createDefaultConfig(wt);
      await memoryWriteTool.execute(
        { section: "Notes", content: "written from worktree" },
        {
          workspaceRoot: wt,
          cwd: wt,
          setCwd: () => undefined,
          config,
          checkpoints: new CheckpointManager("ident"),
          sessionNodeId: "n",
          signal: new AbortController().signal,
        }
      );
      expect(loadProjectMemory(main).autoMemory).toContain("written from worktree");
    }));

  test("worktrees of a repo without a remote share memory through the common git dir", () =>
    withHome((base) => {
      const main = makeRepo(base, "noremote");
      const wt = join(base, "wt2");
      git(main, "worktree", "add", "-q", wt, "-b", "other");
      expect(getProjectMemoryPath(realpathSync(wt))).toBe(getProjectMemoryPath(main));
    }));

  test("different remotes stay separate", () =>
    withHome((base) => {
      const a = makeRepo(base, "a", "git@github.com:acme/a.git");
      const b = makeRepo(base, "b", "git@github.com:acme/b.git");
      expect(getProjectMemoryPath(a)).not.toBe(getProjectMemoryPath(b));
    }));
});
