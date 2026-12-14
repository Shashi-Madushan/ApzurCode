import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { EventBus, type AgentEvent } from "../../src/core/events.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { isSensitiveFilePath, redactSecrets } from "../../src/tools/security.ts";
import type { ToolDefinition, ToolExecutionContext } from "../../src/tools/types.ts";
import { validateToolArgs } from "../../src/tools/validate.ts";
import { isPublicIp } from "../../src/tools/web-fetch.ts";

function makeCtx(root: string, extra: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  const config = createDefaultConfig(root);
  return {
    workspaceRoot: root,
    cwd: root,
    setCwd: () => undefined,
    config,
    checkpoints: new CheckpointManager(`harness-${Date.now()}-${Math.random()}`),
    sessionNodeId: "n1",
    signal: new AbortController().signal,
    fileState: new Map<string, number>(),
    ...extra,
  };
}

function withTmp<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "azcode-harness-"));
  process.env.FORGE_HOME = join(root, ".forge-home");
  return Promise.resolve(fn(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

describe("JSON-Schema tool argument validation", () => {
  const schema = {
    type: "object",
    required: ["path", "count"],
    properties: {
      path: { type: "string" },
      count: { type: "integer" },
      ratio: { type: "number" },
      flag: { type: "boolean" },
      mode: { type: "string", enum: ["fast", "full"] },
      tags: { type: "array", items: { type: "string" } },
    },
  };

  test("rejects non-object payloads, missing required fields, wrong types, and invalid enums", () => {
    expect(validateToolArgs(schema, null)).toContain("JSON object");
    expect(validateToolArgs(schema, ["a"])).toContain("JSON object");
    expect(validateToolArgs(schema, { path: "a.ts" })).toContain("missing required field 'count'");
    expect(validateToolArgs(schema, { path: "a.ts", count: 1.5 })).toContain("should be integer");
    expect(validateToolArgs(schema, { path: "a.ts", count: true })).toContain("should be integer");
    expect(validateToolArgs(schema, { path: "a.ts", count: 2, ratio: Number.NaN })).toContain("should be number");
    expect(validateToolArgs(schema, { path: "a.ts", count: 2, mode: "turbo" })).toContain("must be one of");
    expect(validateToolArgs(schema, { path: "a.ts", count: 2, tags: ["ok", 42] })).toContain("tags[1]");
    expect(validateToolArgs(schema, { path: "a.ts", count: 2, ratio: 0.5, flag: true, mode: "fast", tags: ["a"] })).toBeNull();
  });

  test("invalid arguments fail before triggering permission prompts", () =>
    withTmp(async (root) => {
      const ctx = makeCtx(root);
      ctx.config.permissionMode = "manual";
      let prompted = false;
      const perms = new PermissionEngine(ctx.config, async () => {
        prompted = true;
        return "once";
      });
      const registry = new ToolRegistry();
      const res = await registry.execute("write_file", JSON.stringify({ path: 123 }), ctx, perms);
      expect(res.ok).toBe(false);
      expect(res.output).toContain("Invalid arguments");
      expect(prompted).toBe(false);
    }));
});

describe("PermissionEngine: requireApproval, sensitive files, timeout, and events", () => {
  test("requireApproval overrides auto mode and non-mutating default, and fails closed without promptFn", async () => {
    const config = createDefaultConfig("/work/project");
    config.permissionMode = "auto";
    config.permissions.requireApproval = ["read_file", "bash"];
    const engine = new PermissionEngine(config);

    const readReq = { toolName: "read_file", mutating: false, summary: "read_file(a.ts)", ruleKey: "read_file(a.ts)" };
    expect(engine.evaluate(readReq)).toBe("prompt");
    const check = await engine.check(readReq);
    expect(check.allowed).toBe(false);
    expect(check.decision).toBe("deny");

    // Wildcard "*" gates every tool
    engine.setRequireApproval(["*"]);
    expect(engine.needsApproval("glob")).toBe(true);
    expect(engine.evaluate({ toolName: "glob", mutating: false, summary: "glob(*)", ruleKey: "glob(*)" })).toBe("prompt");
  });

  test("sensitive file reads require approval even though read_file is non-mutating", () =>
    withTmp(async (root) => {
      writeFileSync(join(root, ".env"), "API_KEY=secret\n", "utf8");
      const ctx = makeCtx(root);
      ctx.config.permissionMode = "auto";
      const registry = new ToolRegistry();
      const noPrompt = new PermissionEngine(ctx.config);
      const blocked = await registry.execute("read_file", JSON.stringify({ path: ".env" }), ctx, noPrompt);
      expect(blocked.ok).toBe(false);
      expect(blocked.output).toContain("Permission required");

      const approved = new PermissionEngine(ctx.config, async () => "once");
      const allowed = await registry.execute("read_file", JSON.stringify({ path: ".env" }), ctx, approved);
      expect(allowed.ok).toBe(true);
      expect(isSensitiveFilePath(".env.local")).toBe(true);
      expect(isSensitiveFilePath("src/index.ts")).toBe(false);
    }));

  test("approvalTimeoutMs fails closed and emits approval_request + approval_result events", async () => {
    const config = createDefaultConfig("/work/project");
    config.permissionMode = "manual";
    config.permissions.approvalTimeoutMs = 25;
    const events = new EventBus();
    const seen: AgentEvent[] = [];
    events.subscribe((ev) => seen.push(ev));

    const hangingPrompt = () => new Promise<"once" | "session" | "deny">(() => {});
    const engine = new PermissionEngine(config, hangingPrompt);
    const res = await engine.check(
      { toolName: "bash", mutating: true, summary: "bash(echo hi)", ruleKey: "bash(echo hi)", toolCallId: "tc_1" },
      "echo hi",
      undefined,
      { events }
    );

    expect(res.allowed).toBe(false);
    expect(res.decision).toBe("timeout");
    expect(res.reason).toContain("timed out");
    expect(seen.map((e) => e.type)).toEqual(["approval_request", "approval_result"]);
    const resultEv = seen[1] as Extract<AgentEvent, { type: "approval_result" }>;
    expect(resultEv.toolCallId).toBe("tc_1");
    expect(resultEv.approved).toBe(false);
    expect(resultEv.decision).toBe("timeout");
  });
});

describe("ToolRegistry: hooks, secret redaction, timeout, and output cap", () => {
  test("redacts leaked secrets in both normal and error tool outputs", () =>
    withTmp(async (root) => {
      const ctx = makeCtx(root);
      const registry = new ToolRegistry();
      const leaky: ToolDefinition = {
        name: "leaky_tool",
        description: "test",
        mutating: false,
        parameters: { type: "object", properties: { fail: { type: "boolean" } } },
        async execute(args) {
          const secret = "token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456 aws=AKIAIOSFODNN7EXAMPLE";
          if (args.fail) throw new Error(`boom ${secret}`);
          return { ok: true, output: secret };
        },
      };
      registry.register(leaky);
      const perms = new PermissionEngine(ctx.config);

      const okRes = await registry.execute("leaky_tool", JSON.stringify({ fail: false }), ctx, perms);
      expect(okRes.ok).toBe(true);
      expect(okRes.output).not.toContain("sk-ant-");
      expect(okRes.output).not.toContain("AKIAIOSFODNN7EXAMPLE");
      expect(okRes.output).toContain("[REDACTED_SECRET]");

      const errRes = await registry.execute("leaky_tool", JSON.stringify({ fail: true }), ctx, perms);
      expect(errRes.ok).toBe(false);
      expect(errRes.output).not.toContain("sk-ant-");
      expect(errRes.output).toContain("[REDACTED_SECRET]");
      expect(redactSecrets("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----")).toBe("[REDACTED_SECRET]");
    }));

  test("enforces in-process beforeTool hook, tool timeout, and max output cap", () =>
    withTmp(async (root) => {
      const ctx = makeCtx(root);
      ctx.config.limits.tools.toolMaxOutputChars = 50;
      const registry = new ToolRegistry();

      registry.register({
        name: "slow_tool",
        description: "slow",
        mutating: false,
        timeoutMs: 25,
        parameters: { type: "object", properties: {} },
        async execute() {
          await new Promise((r) => setTimeout(r, 200));
          return { ok: true, output: "late" };
        },
      });
      registry.register({
        name: "noisy_tool",
        description: "noisy",
        mutating: false,
        parameters: { type: "object", properties: {} },
        async execute() {
          return { ok: true, output: "x".repeat(120) };
        },
      });

      const perms = new PermissionEngine(ctx.config);
      const timedOut = await registry.execute("slow_tool", "{}", ctx, perms);
      expect(timedOut.ok).toBe(false);
      expect(timedOut.output).toContain("timed out");

      const capped = await registry.execute("noisy_tool", "{}", ctx, perms);
      expect(capped.ok).toBe(true);
      expect(capped.output).toContain("[truncated 70 chars]");

      registry.addHook({
        beforeTool(call) {
          return call.name === "noisy_tool" ? "policy blocked" : null;
        },
      });
      const blocked = await registry.execute("noisy_tool", "{}", ctx, perms);
      expect(blocked.ok).toBe(false);
      expect(blocked.output).toContain("Blocked by hook: policy blocked");
    }));
});

describe("web_fetch SSRF IP classification", () => {
  test("blocks private, loopback, link-local metadata, and ULA IPs while allowing public IPs", () => {
    for (const bad of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.5",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
    ]) {
      expect(isPublicIp(bad)).toBe(false);
    }
    for (const good of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) {
      expect(isPublicIp(good)).toBe(true);
    }
  });
});
