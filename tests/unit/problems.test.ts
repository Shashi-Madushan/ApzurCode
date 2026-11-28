import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadAgentConfig } from "../../src/config/settings.ts";
import { addCredential, resolveApiKey } from "../../src/config/credentials.ts";
import { getCredentialsPath, getGlobalSettingsPath, getProblemLogPath, getProvidersConfigPath, getSessionsDir } from "../../src/config/paths.ts";
import { onProblem, recentProblems, reportProblem, resetProblems } from "../../src/core/problems.ts";
import { finishWorktree } from "../../src/core/worktree.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { SessionStore } from "../../src/session/store.ts";
import { loadState } from "../../src/aidlc/state.ts";

let home: string;
let saved: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "apzur-prob-"));
  saved = process.env.APZUR_HOME;
  process.env.APZUR_HOME = home;
  resetProblems();
});
afterEach(() => {
  if (saved === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const scopes = () => recentProblems().map((p) => p.scope);

describe("problem reporter", () => {
  test("notifies listeners once per distinct problem and writes the log", () => {
    const heard: string[] = [];
    const stop = onProblem((p) => heard.push(p.message));
    reportProblem("x", "first");
    reportProblem("x", "first");
    reportProblem("x", "second", new Error("boom"));
    stop();
    reportProblem("x", "third");
    expect(heard).toEqual(["first", "second (boom)"]);
    expect(readFileSync(getProblemLogPath(), "utf8")).toContain("[x] second (boom)");
  });

  test("a throwing listener does not stop the others", () => {
    const heard: string[] = [];
    onProblem(() => {
      throw new Error("bad listener");
    });
    onProblem((p) => heard.push(p.message));
    reportProblem("x", "still delivered");
    expect(heard).toEqual(["still delivered"]);
  });
});

describe("no silent data loss", () => {
  test("broken settings are reported instead of silently ignored", () => {
    write(getGlobalSettingsPath(), "{ not json");
    const cfg = loadAgentConfig(home);
    expect(cfg.permissionMode).toBe("accept-edits");
    expect(scopes()).toContain("settings");
    expect(recentProblems()[0]!.message).toContain("not valid JSON");
  });

  test("a corrupt credentials file is kept as a backup and not overwritten by the next save", () => {
    write(getCredentialsPath(), '{"groq": "gsk_secret", ');
    expect(resolveApiKey("groq")).toBeUndefined();
    addCredential("gemini", "new-key");
    const backups = readdirSync(dirname(getCredentialsPath())).filter((f) => f.includes(".corrupt-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dirname(getCredentialsPath()), backups[0]!), "utf8")).toContain("gsk_secret");
    expect(scopes()).toContain("credentials");
  });

  test("a corrupt providers file is backed up before defaults replace it", () => {
    write(getProvidersConfigPath(), "][");
    const registry = new ProviderRegistry();
    expect(registry.getProviders().length).toBeGreaterThan(0);
    registry.save();
    expect(readdirSync(dirname(getProvidersConfigPath())).some((f) => f.includes(".corrupt-"))).toBe(true);
    expect(scopes()).toContain("providers");
  });

  test("a damaged line in the middle of a session is reported, a cut-off last line is not", () => {
    const first = new SessionStore(home, "sess_a");
    first.append("user_message", { content: "one" });
    first.append("user_message", { content: "two" });
    const file = join(getSessionsDir(home), "sess_a.jsonl");
    const lines = readFileSync(file, "utf8").trim().split("\n");

    writeFileSync(file, [lines[0], "{broken", ...lines.slice(1)].join("\n") + "\n");
    new SessionStore(home, "sess_a");
    expect(scopes()).toContain("session");

    resetProblems();
    writeFileSync(file, lines.join("\n") + '\n{"id":"cut');
    new SessionStore(home, "sess_a");
    expect(scopes()).not.toContain("session");
  });

  test("an unreadable saved AI-DLC state is reported", () => {
    write(join(home, "aidlc-docs", "aidlc-state.md"), "garbage");
    expect(loadState(home)).toBeNull();
    expect(scopes()).toContain("aidlc");
  });

  test("a worktree that cannot be inspected is kept, never deleted", async () => {
    const outcome = await finishWorktree({ path: join(home, "missing"), branch: "apzur/none", repoRoot: home, base: "HEAD" });
    expect(outcome.kept).toBe(true);
    expect(scopes()).toContain("worktree");
    expect(existsSync(home)).toBe(true);
  });
});
