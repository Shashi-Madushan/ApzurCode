import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { bashTool } from "../../src/tools/bash.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import type { ToolExecutionContext } from "../../src/tools/types.ts";

const home = mkdtempSync(join(tmpdir(), "apzur-bc-home-"));
const repo = realpathSync(mkdtempSync(join(tmpdir(), "apzur-bc-repo-")));
const prevHome = process.env.APZUR_HOME;
process.env.APZUR_HOME = home;
const sh = (...a: string[]) => execFileSync("git", a, { cwd: repo });
sh("init", "-q");
sh("config", "user.email", "t@t");
sh("config", "user.name", "t");
writeFileSync(join(repo, "tracked.txt"), "original\n");
writeFileSync(join(repo, "dirty.txt"), "committed\n");
sh("add", ".");
sh("commit", "-qm", "init");
writeFileSync(join(repo, "dirty.txt"), "my uncommitted work\n");

afterAll(() => {
  if (prevHome === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = prevHome;
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("bash side effects are rewindable", () => {
  test("rewind restores edited, deleted and previously dirty files and removes new ones", async () => {
    const checkpoints = new CheckpointManager("bc-session");
    const ctx = {
      workspaceRoot: repo,
      cwd: repo,
      setCwd: () => {},
      config: createDefaultConfig(repo),
      checkpoints,
      sessionNodeId: "node1",
      signal: new AbortController().signal,
    } as unknown as ToolExecutionContext;

    const res = await bashTool.execute(
      { command: "echo changed > tracked.txt; echo clobbered > dirty.txt; echo fresh > created.txt" },
      ctx
    );
    expect(res.ok).toBe(true);
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("changed\n");

    const out = checkpoints.rewindNode("node1");
    expect(out.restored.length).toBe(2);
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("original\n");
    expect(readFileSync(join(repo, "dirty.txt"), "utf8")).toBe("my uncommitted work\n");
    expect(existsSync(join(repo, "created.txt"))).toBe(false);
  });
});
