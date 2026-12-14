import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { createWorktree, finishWorktree } from "../../src/core/worktree.ts";
import { McpClient } from "../../src/mcp/client.ts";
import { parseOpenAISSEStream } from "../../src/providers/sse-parser.ts";
import type { StreamEvent } from "../../src/providers/types.ts";
import { SessionStore } from "../../src/session/store.ts";
import { reconstructActiveMessages } from "../../src/session/tree.ts";
import { beginBashCheckpoint } from "../../src/tools/bash-checkpoint.ts";
import { isSafeReadOnlyBash } from "../../src/tools/bash-policy.ts";
import { bashTool } from "../../src/tools/bash.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { globToRegex } from "../../src/tools/glob.ts";
import { grepTool } from "../../src/tools/grep.ts";
import { sandboxAvailable } from "../../src/tools/sandbox.ts";
import type { ToolExecutionContext } from "../../src/tools/types.ts";
import { createWorld, lastToolResult, type Script, type World } from "./harness.ts";

const CLI = resolve(import.meta.dir, "../../bin/azcode.ts");
const cleanups: Array<() => void> = [];
let world: World | undefined;
const savedHome = process.env.APZUR_HOME;

afterEach(() => {
  world?.cleanup();
  world = undefined;
  for (const c of cleanups.splice(0).reverse()) c();
  if (savedHome === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = savedHome;
});

function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "azcode-audit-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ctxFor(root: string): ToolExecutionContext {
  process.env.APZUR_HOME = join(root, ".home");
  return {
    workspaceRoot: root,
    cwd: root,
    setCwd: () => undefined,
    config: createDefaultConfig(root),
    checkpoints: new CheckpointManager("audit"),
    sessionNodeId: "n1",
    signal: new AbortController().signal,
  };
}

function gitRepo(files: Record<string, string>): string {
  const root = tmp();
  for (const [f, c] of Object.entries(files)) writeFileSync(join(root, f), c);
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@t");
  git(root, "config", "user.name", "t");
  return root;
}
const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

/** Outside the workspace and the temp folders, so only the sandbox can stop a write to it. */
function outsidePath(): string {
  const p = join(homedir(), `.azcode-audit-probe-${process.pid}-${Math.random().toString(36).slice(2)}`);
  cleanups.push(() => rmSync(p, { force: true }));
  return p;
}

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) return false;
    await Bun.sleep(25);
  }
  return true;
}

describe("automatic checks", () => {
  const writePackage = (pkg: unknown): Script => (_req, i) =>
    i === 0 ? { toolCalls: [{ name: "edit_file", args: { path: "package.json", old_string: "ORIGINAL", new_string: String(pkg) } }] } : { text: "done" };

  test("do not run scripts the agent changed until they are approved", async () => {
    world = createWorld({ script: writePackage("touch ran.txt") });
    const path = join(world.workspace, "package.json");
    writeFileSync(path, JSON.stringify({ scripts: { check: "ORIGINAL" } }));
    world.agent.noteRead(path, readFileSync(path, "utf8"));
    await world.agent.runTurn("go");
    expect(readFileSync(path, "utf8")).toContain("touch ran.txt");
    expect(existsSync(join(world.workspace, "ran.txt"))).toBe(false);
  });

  test("still run unchanged scripts when only other fields were edited", async () => {
    world = createWorld({ script: writePackage("new description") });
    const path = join(world.workspace, "package.json");
    writeFileSync(path, JSON.stringify({ description: "ORIGINAL", scripts: { check: "touch ran.txt" } }));
    world.agent.noteRead(path, readFileSync(path, "utf8"));
    await world.agent.runTurn("go");
    expect(existsSync(join(world.workspace, "ran.txt"))).toBe(true);
  });

  test.skipIf(!sandboxAvailable())("run inside the sandbox", async () => {
    const outside = outsidePath();
    world = createWorld({
      script: (_req, i) => (i === 0 ? { toolCalls: [{ name: "write_file", args: { path: "a.txt", content: "a" } }] } : { text: "done" }),
      configure: (c) => (c.verify = [`touch inside.txt; touch "${outside}"; true`]),
    });
    await world.agent.runTurn("go");
    expect(existsSync(join(world.workspace, "inside.txt"))).toBe(true);
    expect(existsSync(outside)).toBe(false);
  });
});

test.skipIf(!sandboxAvailable())("background bash runs inside the sandbox", async () => {
  const root = tmp();
  const outside = outsidePath();
  const res = await bashTool.execute({ command: `touch "${outside}"; touch finished.txt`, run_in_background: true }, ctxFor(root));
  expect(res.ok).toBe(true);
  expect(await waitFor(() => existsSync(join(root, "finished.txt")))).toBe(true);
  expect(existsSync(outside)).toBe(false);
});

describe("grep and secrets", () => {
  test("naming a sensitive file needs approval, also from inside its folder", async () => {
    world = createWorld({
      script: (_req, i) => (i === 0 ? { toolCalls: [{ name: "grep", args: { pattern: ".", path: ".env" } }] } : { text: "done" }),
    });
    writeFileSync(join(world.workspace, ".env"), "DB_PASSWORD=hunter2\n");
    await world.agent.runTurn("go");
    expect(lastToolResult(world.provider.requests[1]!)).toContain("Permission required");
  });

  test("a folder search hides sensitive files and says so", async () => {
    const root = tmp();
    writeFileSync(join(root, "credentials.json"), '{"k":"hunter2"}\n');
    writeFileSync(join(root, "app.ts"), "const a = 'hunter2'\n");
    const res = await grepTool.execute({ pattern: "hunter2" }, ctxFor(root));
    expect(res.output).toContain("app.ts:1:const a");
    expect(res.output).not.toContain('"k"');
    expect(res.output).toContain("1 sensitive file(s) are not shown");
  });

  test("read-only bash cannot reach hidden secrets through flags or globs", () => {
    for (const c of ["rg --hidden KEY .", "rg -uu KEY .", "rg --no-ignore KEY .", "cat .e*", "head .en?"]) expect(isSafeReadOnlyBash(c, "/w")).toBe(false);
    for (const c of ["rg -n KEY .", "cat a.ts", "ls *.ts", "find . -name *.ts"]) expect(isSafeReadOnlyBash(c, "/w")).toBe(true);
  });
});

describe("/rewind after shell commands", () => {
  const runAndRewind = (root: string, command: string) => {
    const ctx = ctxFor(root);
    const finish = beginBashCheckpoint(ctx);
    execFileSync("/bin/sh", ["-c", command], { cwd: root });
    finish();
    return ctx.checkpoints.rewindNode("n1");
  };

  test("git mv is undone without losing the file", () => {
    const root = gitRepo({ "old.txt": "DATA\n", ".gitignore": ".home\n" });
    git(root, "add", ".");
    git(root, "commit", "-qm", "i");
    runAndRewind(root, "git mv old.txt new.txt");
    expect(readFileSync(join(root, "old.txt"), "utf8")).toBe("DATA\n");
    expect(existsSync(join(root, "new.txt"))).toBe(false);
  });

  test("a deleted script comes back executable", () => {
    const root = gitRepo({ "run.sh": "#!/bin/sh\n", ".gitignore": ".home\n" });
    chmodSync(join(root, "run.sh"), 0o755);
    git(root, "add", ".");
    git(root, "commit", "-qm", "i");
    runAndRewind(root, "rm run.sh");
    expect(statSync(join(root, "run.sh")).mode & 0o111).not.toBe(0);
  });

  test("new files are removed in a repository without commits", () => {
    const root = gitRepo({ ".gitignore": ".home\n" });
    runAndRewind(root, "echo x > fresh.txt");
    expect(existsSync(join(root, "fresh.txt"))).toBe(false);
  });
});

describe("sessions cut off by a crash", () => {
  const contents = (s: SessionStore) => reconstructActiveMessages(s).map((m) => m.content);

  test("keep their history across several resumes", () => {
    const root = tmp();
    process.env.APZUR_HOME = join(root, ".home");
    const first = new SessionStore(root);
    first.append("user_message", { content: "one" });
    appendFileSync(first.filePath, '{"id":"e_cut","par');
    new SessionStore(root, first.sessionId).append("user_message", { content: "two" });
    expect(contents(new SessionStore(root, first.sessionId))).toEqual(["one", "two"]);
  });

  test("already damaged files recover the entries before the lost line", () => {
    const root = tmp();
    process.env.APZUR_HOME = join(root, ".home");
    const s = new SessionStore(root);
    s.append("user_message", { content: "one" });
    const lost = s.append("user_message", { content: "lost" });
    s.append("user_message", { content: "three" });
    writeFileSync(s.filePath, readFileSync(s.filePath, "utf8").replace(`{"id":"${lost.id}"`, '{"id":"x","par{'));
    expect(contents(new SessionStore(root, s.sessionId))).toEqual(["one", "three"]);
  });
});

describe("provider streams", () => {
  const line = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const DONE = "data: [DONE]\n\n";
  const call = (c: Record<string, unknown>, name?: string, args?: string) =>
    line({ choices: [{ delta: { tool_calls: [{ ...c, function: { name, arguments: args } }] } }] });

  async function parse(...chunks: string[]): Promise<StreamEvent[]> {
    const out: StreamEvent[] = [];
    for await (const ev of parseOpenAISSEStream(new Response(chunks.join("")).body!)) out.push(ev);
    return out;
  }
  const slots = (events: StreamEvent[]) => {
    const args: Record<number, string> = {};
    for (const e of events) if (e.type === "tool_call_delta") args[e.index] = (args[e.index] ?? "") + (e.argumentsDelta ?? "");
    return args;
  };

  test("parallel calls stay separate without an index, or when every index is 0", async () => {
    for (const idx of [{}, { index: 0 }]) {
      const ev = await parse(call({ ...idx, id: "a" }, "read_file", '{"path":"a"}'), call({ ...idx, id: "b" }, "read_file", '{"path":"b"}'), DONE);
      expect(slots(ev)).toEqual({ 0: '{"path":"a"}', 1: '{"path":"b"}' });
    }
    const noIds = await parse(call({}, "read_file", '{"path":"a"}'), call({}, "read_file", '{"path":"b"}'), DONE);
    expect(Object.keys(slots(noIds))).toHaveLength(2);
  });

  test("one call streamed in pieces stays one call", async () => {
    const pieces = (first: Record<string, unknown>, rest: Record<string, unknown>) => parse(call(first, "bash", ""), call(rest, undefined, '{"comm'), call(rest, undefined, 'and":"ls"}'), DONE);
    expect(slots(await pieces({ index: 0, id: "a" }, { index: 0 }))).toEqual({ 0: '{"command":"ls"}' });
    expect(slots(await pieces({ id: "a" }, {}))).toEqual({ 0: '{"command":"ls"}' });
    const repeated = await parse(call({ index: 0, id: "a" }, "bash", '{"a"'), call({ index: 0, id: "a" }, "bash", ":1}"), DONE);
    expect(slots(repeated)).toEqual({ 0: '{"a":1}' });
  });

  test("interleaved calls with real indexes go to the right place", async () => {
    const ev = await parse(call({ index: 0, id: "a" }, "x", '{"a"'), call({ index: 1, id: "b" }, "y", '{"b"'), call({ index: 0 }, undefined, ":1}"), call({ index: 1 }, undefined, ":2}"), DONE);
    expect(slots(ev)).toEqual({ 0: '{"a":1}', 1: '{"b":2}' });
  });

  test("an error inside the stream is raised, and a missing ending is reported", async () => {
    expect(parse(line({ error: { message: "Overloaded", code: 529 } }))).rejects.toThrow("Overloaded");
    const text = line({ choices: [{ delta: { content: "half" } }] });
    expect((await parse(text)).at(-1)).toEqual({ type: "done", finishReason: "incomplete" });
    const finish = line({ choices: [{ delta: {}, finish_reason: "stop" }] });
    expect((await parse(text, finish)).at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect((await parse(text, finish.trimEnd())).at(-1)).toEqual({ type: "done", finishReason: "stop" });
  });

  async function turnAgainst(replies: string[]): Promise<{ text: string; warnings: string[]; requests: () => number }> {
    let n = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(replies[Math.min(n++, replies.length - 1)], { headers: { "Content-Type": "text/event-stream" } }) });
    cleanups.push(() => void server.stop(true));
    world = createWorld({ script: () => ({ text: "unused" }) });
    world.registry.addOrUpdateProvider({ id: "fake", name: "fake", type: "openai-compatible", baseUrl: `http://127.0.0.1:${server.port}`, apiKeyRequired: false, enabled: true });
    const warnings: string[] = [];
    world.events.subscribe((e) => void (e.type === "warning" && warnings.push(e.message)));
    const res = await world.agent.runTurn("go");
    return { text: res.finalText, warnings, requests: () => n };
  }
  const half = line({ choices: [{ delta: { content: "half" } }] });

  test("a cut-off reply is asked for again and replaced", async () => {
    const whole = line({ choices: [{ delta: { content: "the whole answer" }, finish_reason: "stop" }] }) + DONE;
    const r = await turnAgainst([half, whole]);
    expect(r.text).toBe("the whole answer");
    expect(r.requests()).toBe(2);
  });

  test("a server that never signals the end still works, with one warning and no endless retries", async () => {
    const r = await turnAgainst([half]);
    expect(r.text).toBe("half");
    expect(r.requests()).toBe(2);
    expect(r.warnings.join()).toContain("may be cut off");
    await world!.agent.runTurn("again");
    expect(r.requests()).toBe(3);
  });
});

test("parallel worktrees do not collide", async () => {
  const root = gitRepo({ "a.txt": "x" });
  process.env.APZUR_HOME = tmp();
  git(root, "add", ".");
  git(root, "commit", "-qm", "i");
  const trees = await Promise.all([1, 2, 3, 4].map((n) => createWorktree(root, `p${n}`)));
  const done = await Promise.all(trees.map((t) => finishWorktree(t)));
  expect(done.every((d) => !d.kept)).toBe(true);
  expect(git(root, "branch", "--list", "apzur/*").trim()).toBe("");
});

test("calling a tool on an MCP server that died fails at once", async () => {
  const root = tmp();
  const server = join(root, "mcp.js");
  writeFileSync(
    server,
    `let b="";process.stdin.on("data",d=>{b+=d;let i;while((i=b.indexOf("\\n"))>=0){const m=JSON.parse(b.slice(0,i));b=b.slice(i+1);
     const r=x=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:x})+"\\n");
     if(m.method==="initialize")r({});if(m.method==="tools/list")r({tools:[{name:"t"}]});if(m.method==="tools/call")process.exit(1);}});`
  );
  const [tool] = await new McpClient("m", { command: process.execPath, args: [server] }).start(root);
  const ctx = ctxFor(root);
  expect((await tool!.execute({}, ctx)).output).toContain("exited");
  const start = Date.now();
  expect((await tool!.execute({}, ctx)).output).toContain("not running");
  expect(Date.now() - start).toBeLessThan(1000);
});

test("glob supports brace groups and whole-folder **", () => {
  const ok = (p: string, f: string) => globToRegex(p).test(f);
  for (const [p, f] of [["src/**/*.{ts,tsx}", "src/a.ts"], ["src/**/*.{ts,tsx}", "src/x/y/b.tsx"], ["{src,lib}/**/*.ts", "lib/a.ts"], ["{a,b{c,d}}.ts", "bd.ts"], ["./src/*.ts", "src/a.ts"], ["app/[id]/{x}.ts", "app/[id]/{x}.ts"], ["**", "a/b"]] as const) {
    expect([p, f, ok(p, f)]).toEqual([p, f, true]);
  }
  for (const [p, f] of [["src/**/foo.ts", "src/xfoo.ts"], ["*.{ts,tsx}", "a.js"], ["*.ts", "a/b.ts"]] as const) expect([p, f, ok(p, f)]).toEqual([p, f, false]);
});

describe("command line", () => {
  const cli = (home: string, ...args: string[]) =>
    Bun.spawnSync([process.execPath, "run", CLI, ...args], { cwd: home, env: { ...process.env, APZUR_HOME: home }, stdin: "ignore", timeout: 15_000 });

  test("an unknown --session is an error", () => {
    const res = cli(tmp(), "-p", "hi", "--session", "sess_typo");
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toString()).toContain('No session "sess_typo"');
  });

  test("headless mode reports MCP servers that fail to start", () => {
    const home = tmp();
    writeFileSync(join(home, "settings.json"), JSON.stringify({ mcpServers: { broken: { command: "/nonexistent/server" } } }));
    expect(cli(home, "-p", "hi", "--provider", "nope", "-m", "m").stderr.toString()).toContain("server broken:");
  });
});
