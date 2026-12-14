/**
 * Drives the real TUI in a pseudo-terminal (Bun.Terminal, Bun 1.3.5+ on macOS or Linux).
 * Run as a separate `bun test` process: when these shared one with the other suites, a later
 * synchronous git call occasionally never returned from Bun's own event loop.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { createWorld, type World } from "../integration/harness.ts";

const CLI = resolve(import.meta.dir, "../../bin/azcode.ts");
const cleanups: Array<() => void> = [];
let world: World | undefined;

afterEach(() => {
  world?.cleanup();
  world = undefined;
  for (const c of cleanups.splice(0).reverse()) c();
});

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await Bun.sleep(25);
  }
  return true;
}

test.skipIf(!("Terminal" in Bun))("the TUI shows a resumed conversation and quits while a background process runs", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "azcode-tui-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  process.env.APZUR_HOME = home;
  world = createWorld({
    script: (req) => (req.messages.some((m) => m.role === "tool") ? { text: "STARTED-IT" } : { toolCalls: [{ name: "bash", args: { command: "sleep 60", run_in_background: true } }] }),
  });
  process.env.APZUR_HOME = home;
  mkdirSync(join(root, "ws"));
  const registry = new ProviderRegistry();
  registry.addOrUpdateProvider({ id: "fake", name: "fake", type: "openai-compatible", baseUrl: world.provider.url, apiKeyRequired: false, enabled: true });

  const open = (...args: string[]) => {
    let screen = "";
    const decoder = new TextDecoder();
    const proc = Bun.spawn([process.execPath, "run", CLI, "--provider", "fake", "-m", "m", ...args], {
      cwd: join(root, "ws"),
      env: { ...process.env, APZUR_HOME: home, TERM: "xterm-256color" },
      terminal: { cols: 120, rows: 40, data: (_t, c) => void (screen += decoder.decode(c, { stream: true })) },
    });
    cleanups.push(() => {
      proc.kill("SIGKILL");
      proc.terminal?.close();
    });
    const see = async (text: string) => expect([text, await waitFor(() => screen.includes(text), 8000)]).toEqual([text, true]);
    const quit = async () => {
      proc.terminal!.write("\x03");
      await see("again to exit");
      proc.terminal!.write("\x03");
      expect(await Promise.race([proc.exited, Bun.sleep(4000).then(() => "still running")])).toBe(0);
    };
    return { see, quit, type: (t: string) => proc.terminal!.write(t) };
  };

  const first = open();
  await first.see("Ctrl+C twice");
  first.type("FIND-ME-LATER\r");
  await first.see("sleep 60");
  await Bun.sleep(200);
  first.type("y");
  await first.see("STARTED-IT");
  await Bun.sleep(300);
  await first.quit();

  const second = open("-c");
  await second.see("FIND-ME-LATER");
  await second.quit();
}, 40_000);
