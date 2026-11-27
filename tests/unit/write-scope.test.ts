import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runAidlc } from "../../src/aidlc/driver.ts";
import { STAGES } from "../../src/aidlc/stages.ts";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "scope-"));
  process.env.APZUR_HOME = join(root, ".home");
  const config = createDefaultConfig(root);
  config.permissionMode = "accept-edits";
  const ctx = (writeScope?: string[], bashReadOnly?: boolean) => ({
    workspaceRoot: root,
    cwd: root,
    setCwd: () => undefined,
    config,
    checkpoints: new CheckpointManager(`scope-${Date.now()}-${Math.random()}`),
    sessionNodeId: "n1",
    signal: new AbortController().signal,
    fileState: new Map<string, number>(),
    writeScope,
    bashReadOnly,
  });
  return { root, ctx, registry: new ToolRegistry(), permissions: new PermissionEngine(config), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("write scope", () => {
  test("file tools may write inside the scope and are refused outside it", async () => {
    const t = setup();
    try {
      const run = (name: string, args: object, scope?: string[]) => t.registry.execute(name, JSON.stringify(args), t.ctx(scope), t.permissions);
      expect((await run("write_file", { path: "aidlc-docs/a.md", content: "x" }, ["aidlc-docs"])).ok).toBe(true);
      const denied = await run("write_file", { path: "src/app.ts", content: "x" }, ["aidlc-docs"]);
      expect(denied.ok).toBe(false);
      expect(denied.output).toContain("may only write inside aidlc-docs");
      expect(existsSync(join(t.root, "src/app.ts"))).toBe(false);
      expect((await run("write_file", { path: "aidlc-docs/../escape.md", content: "x" }, ["aidlc-docs"])).ok).toBe(false);
      expect((await run("write_file", { path: "aidlc-docs-evil/x.md", content: "x" }, ["aidlc-docs"])).ok).toBe(false);
      writeFileSync(join(t.root, "keep.ts"), "const a = 1\n");
      const edit = await run("edit_file", { path: "keep.ts", old_string: "1", new_string: "2" }, ["aidlc-docs"]);
      expect(edit.ok).toBe(false);
      expect((await run("write_file", { path: "src/free.ts", content: "x" })).ok).toBe(true);
      expect((await run("read_file", { path: "keep.ts" }, ["aidlc-docs"])).ok).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  test("read-only bash: reading works, anything that could write is refused", async () => {
    const t = setup();
    try {
      writeFileSync(join(t.root, "a.txt"), "hello\n");
      const run = (command: string, readOnly: boolean) =>
        t.registry.execute("bash", JSON.stringify({ command }), t.ctx(["aidlc-docs"], readOnly), t.permissions);
      const ok = await run("cat a.txt", true);
      expect(ok.ok).toBe(true);
      expect(ok.output).toContain("hello");
      for (const command of ["echo hi > out.txt", "cat a.txt | tee b.txt", "touch c.txt", "rm a.txt", "mkdir -p src && ls", "find . -delete", "git commit -am x", "cat ../outside.txt"]) {
        const res = await run(command, true);
        expect(res.ok).toBe(false);
        expect(res.output).toContain("read-only shell commands");
      }
      expect(existsSync(join(t.root, "out.txt"))).toBe(false);
      expect(existsSync(join(t.root, "b.txt"))).toBe(false);
      expect(existsSync(join(t.root, "c.txt"))).toBe(false);
      expect(existsSync(join(t.root, "a.txt"))).toBe(true);
      const free = await run("touch c.txt", false);
      expect(free.output).not.toContain("read-only shell commands");
    } finally {
      t.cleanup();
    }
  });

  test("the driver restricts documentation stages, frees code generation, and clears the scope at the end", async () => {
    const root = mkdtempSync(join(tmpdir(), "scope-drv-"));
    const scopes: Array<{ stage: string; scope: string[] | null; bash: boolean }> = [];
    let current: { scope: string[] | null; bash: boolean } = { scope: [], bash: false };
    const write = (rel: string, text: string) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    try {
      await runAidlc(
        {
          root,
          setWriteScope: (scope, bash) => (current = { scope, bash: bash ?? false }),
          runStage: async (prompt) => {
            const stage = STAGES.find((s) => prompt.includes(`# AI-DLC stage: ${s.title} (`))!;
            scopes.push({ stage: stage.id, ...current });
            const unit = /, unit: ([a-z0-9-]+)/.exec(prompt)?.[1];
            const at = (p: string) => (unit ? p.replaceAll("{unit}", unit) : p);
            if (prompt.includes("part 1: planning")) write(at(stage.plan!.output), "- [x] s\n");
            else write(at(stage.output), "ok\n");
            return { aborted: false };
          },
          ask: async () => "approve",
          say: () => undefined,
        },
        "x"
      );
      const byStage = (id: string) => scopes.filter((s) => s.stage === id);
      expect(byStage("requirements-analysis")[0]).toMatchObject({ scope: ["aidlc-docs"], bash: true });
      expect(byStage("code-generation").every((s) => s.scope === null && !s.bash)).toBe(true);
      expect(byStage("build-and-test")[0]).toMatchObject({ scope: ["aidlc-docs"], bash: false });
      expect(current).toEqual({ scope: null, bash: false });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
