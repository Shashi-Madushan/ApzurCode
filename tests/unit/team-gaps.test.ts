import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_COMMANDS, expandCustomCommand, loadCustomCommands } from "../../src/core/custom-commands.ts";
import { loadProfiles, REVIEWER_PROFILE } from "../../src/core/profiles.ts";
import { detectVerifyCommands, resolveVerifyCommands, runVerify } from "../../src/core/verify.ts";
import { createDefaultConfig, loadAgentConfig } from "../../src/config/settings.ts";
import { toolCacheRoots } from "../../src/tools/sandbox.ts";
import { grepTool } from "../../src/tools/grep.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "apzur-gap-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("verify commands", () => {
  test("detects a bun project's check script first", () => {
    const d = tmp();
    writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { check: "x", test: "y", typecheck: "z" } }));
    writeFileSync(join(d, "bun.lock"), "");
    expect(detectVerifyCommands(d)).toEqual(["bun run check"]);
  });

  test("falls back to typecheck, lint and test, using npm without a bun lockfile", () => {
    const d = tmp();
    writeFileSync(join(d, "package.json"), JSON.stringify({ scripts: { test: "y", typecheck: "z" } }));
    expect(detectVerifyCommands(d)).toEqual(["npm run typecheck", "npm test"]);
  });

  test("detects cargo and go, and nothing for an unknown project", () => {
    const rust = tmp();
    writeFileSync(join(rust, "Cargo.toml"), "");
    expect(detectVerifyCommands(rust)).toEqual(["cargo test"]);
    expect(detectVerifyCommands(tmp())).toEqual([]);
  });

  test("resolve honours false, a list and auto", () => {
    expect(resolveVerifyCommands(false, "/x")).toEqual([]);
    expect(resolveVerifyCommands(["a"], "/x")).toEqual(["a"]);
    expect(resolveVerifyCommands("auto", tmp())).toEqual([]);
  });

  test("runVerify reports only the failing commands with their output", async () => {
    const d = tmp();
    const res = await runVerify(["echo fine", "echo broken >&2; exit 3"], d);
    expect(res.ok).toBe(false);
    expect(res.report).toContain("exit 3");
    expect(res.report).toContain("broken");
    expect(res.report).not.toContain("fine");
    expect((await runVerify(["true"], d)).ok).toBe(true);
  });

  test("the project cannot set verify or turn the sandbox off", () => {
    const d = tmp();
    mkdirSync(join(d, ".apzur"), { recursive: true });
    writeFileSync(join(d, ".apzur", "settings.json"), JSON.stringify({ verify: ["rm -rf /tmp/x"], sandbox: false }));
    const home = process.env.APZUR_HOME;
    process.env.APZUR_HOME = join(d, ".home");
    try {
      const cfg = loadAgentConfig(d);
      expect(cfg.verify).toBe("auto");
      expect(cfg.sandbox).toBe(true);
      expect(cfg.ignoredProjectSettings).toEqual(expect.arrayContaining(["verify", "sandbox"]));
    } finally {
      if (home === undefined) delete process.env.APZUR_HOME;
      else process.env.APZUR_HOME = home;
    }
  });
});

describe("team roles and commands", () => {
  test("a reviewer profile exists, is capped and cannot edit files", () => {
    expect(loadProfiles(tmp()).get("reviewer")).toBe(REVIEWER_PROFILE);
    expect(REVIEWER_PROFILE.tools).not.toContain("write_file");
    expect(REVIEWER_PROFILE.tools).not.toContain("edit_file");
    expect(REVIEWER_PROFILE.maxSteps).toBeLessThanOrEqual(30);
  });

  test("/commit and /pr ship as defaults and can be overridden by the project", () => {
    const d = tmp();
    const cmds = loadCustomCommands(d);
    expect(cmds.get("commit")).toBe(BUILTIN_COMMANDS.commit!);
    expect(expandCustomCommand("/commit fix typo", cmds)).toContain("fix typo");
    mkdirSync(join(d, ".apzur", "commands"), { recursive: true });
    writeFileSync(join(d, ".apzur", "commands", "commit.md"), "my own commit rules");
    expect(loadCustomCommands(d).get("commit")).toBe("my own commit rules");
  });

  test("command files with names no slash command can match are skipped", () => {
    const d = tmp();
    mkdirSync(join(d, ".apzur", "commands"), { recursive: true });
    writeFileSync(join(d, ".apzur", "commands", "fix.tests.md"), "x");
    writeFileSync(join(d, ".apzur", "commands", "fix-tests.md"), "y");
    const cmds = loadCustomCommands(d);
    expect(cmds.has("fix.tests")).toBe(false);
    expect(cmds.get("fix-tests")).toBe("y");
  });

  test("sandbox allows package-manager caches that exist", () => {
    const home = tmp();
    mkdirSync(join(home, ".npm"));
    expect(toolCacheRoots(home)).toEqual([join(home, ".npm")]);
  });
});

describe("search does not freeze the event loop", () => {
  test("the JS grep fallback yields while walking many files", async () => {
    const d = tmp();
    for (let i = 0; i < 450; i++) writeFileSync(join(d, `f${i}.txt`), "nothing here\n");
    writeFileSync(join(d, "hit.txt"), "needle\n");
    const config = createDefaultConfig(d);
    config.limits.tools.grepMaxFileBytes = 1_048_576;
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const ctx = { workspaceRoot: d, cwd: d, config, signal: new AbortController().signal } as unknown as Parameters<typeof grepTool.execute>[1];
    const res = await grepTool.execute({ pattern: "needle", path: "." }, ctx);
    clearInterval(timer);
    expect(res.output).toContain("hit.txt:1:needle");
    expect(ticks).toBeGreaterThan(0);
  });
});
