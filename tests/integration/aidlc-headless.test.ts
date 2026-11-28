import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoReply } from "../../src/core/headless.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { aidlcScript } from "./aidlc-script.ts";
import { startFakeProvider, type FakeProvider } from "./harness.ts";

const ROOT = join(import.meta.dir, "..", "..");
let dir: string | undefined;
let provider: FakeProvider | undefined;
const savedHome = process.env.APZUR_HOME;

afterEach(() => {
  provider?.stop();
  provider = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  if (savedHome === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = savedHome;
});

async function runCli(args: string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawn(["bun", join(ROOT, "bin/azcode.ts"), ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

describe("headless AI-DLC", () => {
  test("autoReply approves gates and tells the model to answer its own questions", () => {
    expect(autoReply({ type: "gate", title: "x", file: "f" })).toBe("approve");
    expect(autoReply({ type: "questions", title: "x", file: "f" })).toContain("Nobody is available");
    expect(autoReply()).toBe("approve");
  });

  test("--aidlc without --auto-approve is refused", async () => {
    dir = mkdtempSync(join(tmpdir(), "aidlc-cli-"));
    const res = await runCli(["-p", "build it", "--aidlc"], { APZUR_HOME: join(dir, "home") }, dir);
    expect(res.code).toBe(2);
    expect(res.err).toContain("needs --auto-approve");
  });

  test("--aidlc --auto-approve runs the whole workflow and logs every auto decision", async () => {
    dir = mkdtempSync(join(tmpdir(), "aidlc-cli-"));
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    mkdirSync(ws, { recursive: true });
    process.env.APZUR_HOME = home;
    provider = startFakeProvider(aidlcScript(true));
    const registry = new ProviderRegistry();
    registry.addOrUpdateProvider({ id: "demo", name: "Demo", type: "openai-compatible", baseUrl: provider.url, apiKeyRequired: false, enabled: true });
    registry.setFallbackChain([{ providerId: "demo", modelId: "demo-model" }]);

    const res = await runCli(["-p", "add a health endpoint", "--aidlc", "--auto-approve", "--provider", "demo", "-m", "demo-model", "--output-format", "json"], { APZUR_HOME: home }, ws);

    expect(res.code).toBe(0);
    const json = JSON.parse(res.out.slice(res.out.indexOf("{")));
    expect(json.aidlc).toEqual({ completed: true });
    expect(existsSync(join(ws, "src/health.ts"))).toBe(true);
    expect(existsSync(join(ws, "aidlc-docs/construction/build-and-test/build-and-test-summary.md"))).toBe(true);
    const audit = readFileSync(join(ws, "aidlc-docs/audit.md"), "utf8");
    expect(audit).toContain("auto-approved");
    expect(audit).toContain("auto-answered");
    expect(res.err).toContain("AI-DLC complete");
  });
});
