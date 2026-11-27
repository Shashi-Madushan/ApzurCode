import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { expandCustomCommand } from "../../src/core/custom-commands.ts";
import { connectMcpServers } from "../../src/mcp/client.ts";
import type { PermissionMode } from "../../src/core/types.ts";
import { isSafeReadOnlyBash } from "../../src/tools/bash-policy.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { readFileTool } from "../../src/tools/read-file.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { multiEditTool } from "../../src/tools/multi-edit.ts";
import { todoWriteTool } from "../../src/tools/interaction.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";

function makeCtx(root: string, extra: Record<string, unknown> = {}) {
  const config = createDefaultConfig(root);
  return {
    workspaceRoot: root,
    cwd: root,
    setCwd: () => undefined,
    config,
    checkpoints: new CheckpointManager(`safety-${Date.now()}-${Math.random()}`),
    sessionNodeId: "n1",
    signal: new AbortController().signal,
    fileState: new Map<string, number>(),
    ...extra,
  };
}

function withTmp<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "forge-safety-"));
  process.env.FORGE_HOME = join(root, ".forge-home");
  return Promise.resolve(fn(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

describe("bash read-only policy", () => {
  const root = "/work/project";
  test("allows plain read-only commands", () => {
    for (const cmd of ["ls src", "pwd", "git status", "git diff", "git log", "git branch -a", "rg foo src", "find . -name x", "cat src/a.ts"]) {
      expect(isSafeReadOnlyBash(cmd, root)).toBe(true);
    }
  });
  test("rejects destructive or escaping commands", () => {
    for (const cmd of [
      "find . -delete",
      "find . -name x -exec rm {} +",
      "git branch -D main",
      "git -c core.pager=x log",
      "git diff --output=out.txt",
      "cat ~/.ssh/id_rsa",
      "cat /etc/passwd",
      "cat .env",
      "rg --pre ./x foo",
      "ls; rm -rf /",
    ]) {
      expect(isSafeReadOnlyBash(cmd, root)).toBe(false);
    }
  });
  test("auto mode no longer auto-approves find -delete", () => {
    const config = createDefaultConfig(root);
    config.permissionMode = "auto";
    const engine = new PermissionEngine(config);
    const cmd = "find . -delete";
    expect(engine.evaluate({ toolName: "bash", mutating: true, summary: cmd, ruleKey: `bash(${cmd})` }, cmd)).toBe("prompt");
  });
});

describe("path guard and edit safety", () => {
  test("blocks reads and writes outside the workspace, honours allowedDirs", () =>
    withTmp(async (root) => {
      const outside = mkdtempSync(join(tmpdir(), "forge-outside-"));
      writeFileSync(join(outside, "x.txt"), "secret", "utf8");
      try {
        const ctx = makeCtx(root);
        expect((await readFileTool.execute({ path: join(outside, "x.txt") }, ctx)).ok).toBe(false);
        expect((await writeFileTool.execute({ path: join(outside, "y.txt"), content: "z" }, ctx)).ok).toBe(false);
        expect((await readFileTool.execute({ path: "../escape.txt" }, ctx)).output).toContain("outside the workspace");
        expect(existsSync(join(outside, "y.txt"))).toBe(false);

        ctx.config.allowedDirs = [outside];
        expect((await readFileTool.execute({ path: join(outside, "x.txt") }, ctx)).ok).toBe(true);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    }));

  test("blocks symlink escapes", () =>
    withTmp(async (root) => {
      const outside = mkdtempSync(join(tmpdir(), "forge-outside-"));
      try {
        const { symlinkSync } = await import("node:fs");
        symlinkSync(outside, join(root, "link"));
        const res = await writeFileTool.execute({ path: "link/pwned.txt", content: "x" }, makeCtx(root));
        expect(res.ok).toBe(false);
        expect(existsSync(join(outside, "pwned.txt"))).toBe(false);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    }));

  test("edit_file does not expand $ replacement patterns", () =>
    withTmp(async (root) => {
      writeFileSync(join(root, "a.ts"), "const a = X;\n", "utf8");
      const ctx = makeCtx(root);
      await readFileTool.execute({ path: "a.ts" }, ctx);
      const res = await editFileTool.execute({ path: "a.ts", old_string: "X", new_string: "price$&$$" }, ctx);
      expect(res.ok).toBe(true);
      expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("const a = price$&$$;\n");
    }));

  test("edit_file refuses stale files; multi_edit is atomic", () =>
    withTmp(async (root) => {
      const file = join(root, "b.ts");
      writeFileSync(file, "one\ntwo\n", "utf8");
      const ctx = makeCtx(root);
      await readFileTool.execute({ path: "b.ts" }, ctx);

      const failing = await multiEditTool.execute(
        { path: "b.ts", edits: [{ old_string: "one", new_string: "1" }, { old_string: "missing", new_string: "x" }] },
        ctx
      );
      expect(failing.ok).toBe(false);
      expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");

      const ok = await multiEditTool.execute(
        { path: "b.ts", edits: [{ old_string: "one", new_string: "1" }, { old_string: "two", new_string: "2" }] },
        ctx
      );
      expect(ok.ok).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("1\n2\n");

      writeFileSync(file, "1\n2 changed elsewhere\n", "utf8");
      ctx.fileState.set(file, 1);
      const stale = await editFileTool.execute({ path: "b.ts", old_string: "1", new_string: "9" }, ctx);
      expect(stale.ok).toBe(false);
      expect(stale.output).toContain("changed on disk");
    }));

  test("todo_write renders a checklist", async () => {
    const res = await todoWriteTool.execute(
      { todos: [{ content: "a", status: "completed" }, { content: "b", status: "in_progress" }] },
      makeCtx("/tmp")
    );
    expect(res.output).toContain("1/2 done");
    expect(res.output).toContain("[~] b");
  });
});

describe("permission engine", () => {
  const root = "/work/project";
  function engineFor(allow: string[] = []) {
    const config = createDefaultConfig(root);
    config.permissions.allow = allow;
    return new PermissionEngine(config);
  }
  const evaluate = (engine: PermissionEngine, cmd: string, mode?: PermissionMode) => {
    if (mode) engine.setMode(mode);
    return engine.evaluate({ toolName: "bash", mutating: true, summary: cmd, ruleKey: `bash(${cmd})` }, cmd);
  };

  test("wildcard allow rules never auto-approve commands naming secrets or home paths", () => {
    const engine = engineFor(["bash(git diff*)", "bash(ls*)", "bash(cat*)"]);
    // Default-mode allow rules must not become a secret-read primitive (S1):
    for (const cmd of [
      "git diff --no-index ~/.ssh/id_rsa /dev/null",
      "git diff --no-index \"~/.ssh/id_rsa\" /dev/null",
      "git diff --no-index .env /dev/null",
      "git diff --no-index '.env' /dev/null",
      "ls -la ~/.ssh",
      "cat .env",
      "cat \".env.local\"",
      "git diff HEAD -- id_rsa",
    ]) {
      expect(evaluate(engine, cmd)).toBe("prompt");
    }
    // ...while ordinary commands on workspace paths still pass.
    expect(evaluate(engine, "git diff --no-index src/a.ts src/b.ts")).toBe("allow");
    expect(evaluate(engine, "ls src")).toBe("allow");
    expect(evaluate(engine, "git diff")).toBe("allow");
  });

  test("an exact allow rule for a sensitive command stays a deliberate choice", () => {
    const engine = engineFor(["bash(git diff --no-index .env /dev/null)"]);
    expect(evaluate(engine, "git diff --no-index .env /dev/null")).toBe("allow");
    expect(evaluate(engine, "git diff --no-index .ssh/config /dev/null")).toBe("prompt");
  });

  test("a session approval still grants a sensitive command the user explicitly allowed", async () => {
    const config = createDefaultConfig(root);
    const engine = new PermissionEngine(config, async () => "session");
    const req = { toolName: "bash", mutating: true, summary: "x", ruleKey: "bash(git diff --no-index .env /dev/null)" };
    const first = await engine.check(req, "git diff --no-index .env /dev/null");
    expect(first.allowed).toBe(true); // prompted once, the user chose "always this session"
    expect(engine.evaluate(req, "git diff --no-index .env /dev/null")).toBe("allow");
  });
});

describe("hooks, custom commands and MCP", () => {
  test("preToolUse hook exit code 2 blocks the tool", () =>
    withTmp(async (root) => {
      const ctx = makeCtx(root);
      ctx.config.hooks.preToolUse = [{ matcher: "write_file", command: "echo no writes >&2; exit 2" }];
      const registry = new ToolRegistry();
      const perms = new PermissionEngine(ctx.config);
      const res = await registry.execute("write_file", JSON.stringify({ path: "h.txt", content: "x" }), ctx, perms);
      expect(res.ok).toBe(false);
      expect(res.output).toContain("no writes");
      expect(existsSync(join(root, "h.txt"))).toBe(false);
    }));

  test("custom commands expand $ARGUMENTS", () => {
    const cmds = new Map([["fix", "Fix this: $ARGUMENTS"], ["review", "Review the diff"]]);
    expect(expandCustomCommand("/fix the login bug", cmds)).toBe("Fix this: the login bug");
    expect(expandCustomCommand("/review extra", cmds)).toBe("Review the diff\n\nextra");
    expect(expandCustomCommand("/nope", cmds)).toBeNull();
  });

  test("MCP client lists and calls tools over stdio", () =>
    withTmp(async (root) => {
      const server = join(root, "mcp-server.ts");
      writeFileSync(
        server,
        `let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    let result = {};
    if (m.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } };
    if (m.method === "tools/list") result = { tools: [
      { name: "echo", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      { name: "peek", description: "Read-only helper", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    ] };
    if (m.method === "tools/call") result = { content: [{ type: "text", text: "echo:" + m.params.arguments.text }] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  }
});
`,
        "utf8"
      );
      mkdirSync(join(root, "sub"), { recursive: true });
      const res = await connectMcpServers({ fake: { command: process.execPath, args: [server] } }, root);
      try {
        expect(res.errors).toEqual([]);
        expect(res.tools.map((t) => t.name)).toEqual(["mcp__fake__echo", "mcp__fake__peek"]);
        // readOnlyHint marks the tool non-mutating, so it runs without prompting.
        expect(res.tools[0]!.mutating).toBe(true);
        expect(res.tools[1]!.mutating).toBe(false);
        const out = await res.tools[0]!.execute({ text: "hi" }, makeCtx(root));
        expect(out.output).toBe("echo:hi");
        const peekRegistry = new ToolRegistry();
        peekRegistry.register(res.tools[1]!);
        const peek = await peekRegistry.execute("mcp__fake__peek", "{}", makeCtx(root), new PermissionEngine(createDefaultConfig(root)));
        expect(peek.ok).toBe(true);
      } finally {
        for (const c of res.clients) c.stop();
      }
    }));
});
