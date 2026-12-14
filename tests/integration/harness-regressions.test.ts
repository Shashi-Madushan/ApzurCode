import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { isSensitiveFilePath, redactSecrets } from "../../src/tools/security.ts";
import { normalizeToolArgs, validateToolArgs } from "../../src/tools/validate.ts";
import { isPublicIp, webFetchTool } from "../../src/tools/web-fetch.ts";
import type { ToolExecutionContext } from "../../src/tools/types.ts";
import { createWorld, lastToolResult, type RecordedRequest, type World } from "./harness.ts";

let world: World | undefined;
afterEach(() => {
  world?.cleanup();
  world = undefined;
});

const toolResults = (req: RecordedRequest): string[] => req.messages.filter((m) => m.role === "tool").map((m) => String(m.content));

describe("secret redaction", () => {
  test("leaves ordinary kebab-case text alone", () => {
    for (const text of [
      "import x from './task-scheduler-configuration'",
      "docs/risk-assessment-and-mitigation-2024.md",
      "disk-usage-monitoring-service-v2",
      "sk-learn-pipeline-helpers-module",
    ]) {
      expect(redactSecrets(text)).toBe(text);
    }
  });

  test("still redacts real key shapes wherever a token can start", () => {
    const body = "abc123".repeat(6);
    for (const key of [`sk-${body}`, `sk-proj-${body}`, `sk-ant-api03-${body}`, `sk-or-v1-${body}`, `sk-${"abcdefgh".repeat(4)}`]) {
      for (const prefix of ["", "KEY=", '"', "line\\n", "q=%3D", "key_"]) {
        expect(redactSecrets(prefix + key)).toBe(`${prefix}[REDACTED_SECRET]`);
      }
    }
  });
});

describe("tool argument normalisation", () => {
  const schema = {
    type: "object",
    required: ["path"],
    properties: {
      path: { type: "string" },
      offset: { type: "integer" },
      wait: { type: "boolean" },
      maybe: { type: ["string", "null"] },
    },
  };

  test("drops null optionals and converts numeric and boolean strings", () => {
    const input = { path: "10", offset: "10", wait: "false", maybe: null };
    const out = normalizeToolArgs(schema, input);
    expect(out).toEqual({ path: "10", offset: 10, wait: false, maybe: null });
    expect(input.offset).toBe("10");
    expect(validateToolArgs(schema, out)).toBeNull();
    expect(normalizeToolArgs(schema, { path: "a", offset: null })).toEqual({ path: "a" });
  });

  test("still rejects a null required field and text that is not a number", () => {
    expect(validateToolArgs(schema, normalizeToolArgs(schema, { path: null }))).toContain("'path'");
    expect(validateToolArgs(schema, normalizeToolArgs(schema, { path: "a", offset: "ten" }))).toContain("'offset'");
  });

  test("a model sending null offsets can read a file", async () => {
    world = createWorld({
      script: (_req, i) => (i === 0 ? { toolCalls: [{ name: "read_file", args: { path: "a.txt", offset: null, limit: null } }] } : { text: "ok" }),
    });
    writeFileSync(join(world.workspace, "a.txt"), "hello\n");
    await world.agent.runTurn("read");
    expect(lastToolResult(world.provider.requests[1]!)).toContain("hello");
  });
});

describe("working directory inside one batch of tool calls", () => {
  test("a cd applies to the calls after it", async () => {
    world = createWorld({
      script: (_req, i) =>
        i === 0
          ? { toolCalls: [{ name: "bash", args: { command: "cd sub" } }, { name: "read_file", args: { path: "x.txt" } }] }
          : { text: "ok" },
      configure: (c) => c.permissions.allow.push("bash(cd sub)"),
    });
    mkdirSync(join(world.workspace, "sub"));
    writeFileSync(join(world.workspace, "x.txt"), "ROOT FILE");
    writeFileSync(join(world.workspace, "sub", "x.txt"), "SUB FILE");
    await world.agent.runTurn("go");
    expect(toolResults(world.provider.requests[1]!)[1]).toContain("SUB FILE");
  });

  test("write scope is checked against the directory the write really happens in", async () => {
    world = createWorld({
      script: (_req, i) =>
        i === 0
          ? { toolCalls: [{ name: "bash", args: { command: "cd sub" } }, { name: "write_file", args: { path: "allowed/n.txt", content: "x" } }] }
          : { text: "ok" },
      configure: (c) => c.permissions.allow.push("bash(cd sub)"),
    });
    mkdirSync(join(world.workspace, "sub"));
    world.agent.setWriteScope([join(world.workspace, "allowed")]);
    await world.agent.runTurn("go");
    expect(toolResults(world.provider.requests[1]!)[1]).toContain("Blocked");
    expect(existsSync(join(world.workspace, "sub", "allowed", "n.txt"))).toBe(false);
  });
});

test("waiting on a background subagent outlasts the default tool timeout and returns its report", async () => {
  world = createWorld({
    script: (req) => {
      if (!JSON.stringify(req.messages).includes("MAIN TASK")) return { text: "SUBAGENT REPORT", delayMs: 400 };
      const results = toolResults(req);
      if (results.length === 0) {
        return { toolCalls: [{ name: "task", args: { description: "d", prompt: "look around", subagent_type: "explore", background: true } }] };
      }
      if (results.length === 1) {
        return { toolCalls: [{ name: "task_output", args: { task_id: results[0]!.match(/task_\d+/)![0], wait: true } }] };
      }
      return { text: "ok" };
    },
    configure: (c) => {
      c.limits.tools.toolDefaultTimeoutMs = 50;
    },
  });
  await world.agent.runTurn("MAIN TASK");
  expect(lastToolResult(world.provider.requests.at(-1)!)).toContain("SUBAGENT REPORT");
});

describe("web_fetch and IPv6 addresses that embed IPv4", () => {
  test("classifies them by the embedded address", () => {
    for (const bad of ["::ffff:7f00:1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:7f00:1", "::7f00:1", "64:ff9b::a00:1", "2002:7f00:1::", "::", "::1", "febf::1"]) {
      expect(isPublicIp(bad)).toBe(false);
    }
    for (const good of ["::ffff:808:808", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1", "2606:4700:4700::1111"]) {
      expect(isPublicIp(good)).toBe(true);
    }
  });

  test("refuses a loopback server reached through a mapped address", async () => {
    let hits = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => (hits++, new Response("internal")) });
    try {
      const ctx = { signal: new AbortController().signal } as ToolExecutionContext;
      const res = await webFetchTool.execute({ url: `http://[::ffff:127.0.0.1]:${server.port}/` }, ctx);
      expect(res.ok).toBe(false);
      expect(hits).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});

describe("permission messages and env templates", () => {
  test("env templates are not sensitive, real env files are", () => {
    for (const p of [".env.example", "app/.env.sample", ".env.template"]) expect(isSensitiveFilePath(p)).toBe(false);
    for (const p of [".env", ".env.staging", ".env.example.local", ".env.example/.env", ".ssh/config"]) expect(isSensitiveFilePath(p)).toBe(true);
  });

  test("the refusal only suggests options that would work", async () => {
    const config = createDefaultConfig("/work/project");
    config.permissionMode = "accept-edits";
    const engine = new PermissionEngine(config);
    const bash = { toolName: "bash", mutating: true, summary: "bash(npm run deploy)", ruleKey: "bash(npm run deploy)" };
    const other = { toolName: "web_tool", mutating: true, summary: "web_tool(*)", ruleKey: "web_tool(*)" };

    const refused = (await engine.check(bash, "npm run deploy")).reason!;
    expect(refused).toContain('--allow "bash(npm run deploy)"');
    expect(refused).not.toContain("--permission-mode auto");
    expect((await engine.check(other)).reason).toContain("--permission-mode auto");

    engine.setRequireApproval(["bash"]);
    expect((await engine.check(bash, "npm run deploy")).reason).not.toContain("--allow");
  });
});

// Bun.Terminal (a pseudo-terminal) needs Bun 1.3.5+ on macOS or Linux.
test.skipIf(!("Terminal" in Bun))("pressing Ctrl+C twice ends the TUI process", async () => {
  const home = mkdtempSync(join(tmpdir(), "azcode-tui-"));
  let screen = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn([process.execPath, "run", resolve(import.meta.dir, "../../bin/azcode.ts")], {
    cwd: home,
    env: { ...process.env, APZUR_HOME: home, TERM: "xterm-256color" },
    terminal: { cols: 120, rows: 40, data: (_t, chunk) => void (screen += decoder.decode(chunk, { stream: true })) },
  });
  const waitFor = async (text: string) => {
    const end = Date.now() + 8000;
    while (!screen.includes(text)) {
      if (Date.now() > end) throw new Error(`TUI never showed "${text}"`);
      await Bun.sleep(25);
    }
  };
  try {
    await waitFor("Ctrl+C twice");
    proc.terminal!.write("\x03");
    await waitFor("again to exit");
    proc.terminal!.write("\x03");
    await waitFor("Session saved");
    expect(await Promise.race([proc.exited, Bun.sleep(4000).then(() => "still running")])).toBe(0);
  } finally {
    proc.kill("SIGKILL");
    proc.terminal?.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 25_000);
