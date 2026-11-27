import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { getMemoryPath } from "../../src/memory/memory-store.ts";
import {
  appendNotes,
  enforceMemoryCap,
  newMemoryDoc,
  parseMemoryDoc,
  replaceNote,
  serializeMemoryDoc,
} from "../../src/memory/memory-doc.ts";
import { LockTimeoutError, withFileLock } from "../../src/memory/file-lock.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { memoryWriteTool } from "../../src/tools/memory-write.ts";

function withHome<T>(fn: (root: string) => T | Promise<T>): T | Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "forge-mem-"));
  process.env.FORGE_HOME = join(root, "home");
  return Promise.resolve(fn(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

function toolCtx(root: string) {
  return {
    workspaceRoot: root,
    cwd: root,
    setCwd: () => undefined,
    config: createDefaultConfig(root),
    checkpoints: new CheckpointManager("mem"),
    sessionNodeId: "n",
    signal: new AbortController().signal,
  } as Parameters<typeof memoryWriteTool.execute>[1];
}

describe("file lock", () => {
  test("serialises concurrent read-modify-write in one process", async () => {
    const target = join(mkdtempSync(join(tmpdir(), "forge-lock-")), "count.txt");
    writeFileSync(target, "0", "utf8");
    const work = () =>
      withFileLock(target, async () => {
        const current = Number(readFileSync(target, "utf8"));
        await new Promise((r) => setTimeout(r, 10)); // interleaving would lose updates
        writeFileSync(target, String(current + 1), "utf8");
      });
    await Promise.all(Array.from({ length: 5 }, work));
    expect(readFileSync(target, "utf8")).toBe("5");
  });

  test("breaks a lock left behind by a dead process", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "forge-lock-")), "file.txt");
    const dead = spawnSync("true");
    expect(dead.pid).toBeGreaterThan(0);
    writeFileSync(`${path}.lock`, `${dead.pid} ${Date.now()}`, "utf8");
    const result = await withFileLock(path, () => "ran", { timeoutMs: 1000 });
    expect(result).toBe("ran");
  });

  test("times out while a live process holds the lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-lock-"));
    const path = join(root, "file.txt");
    writeFileSync(`${path}.lock`, `${process.pid} ${Date.now()}`, "utf8"); // held by this process
    await expect(withFileLock(path, () => "ran", { timeoutMs: 120 })).rejects.toBeInstanceOf(LockTimeoutError);
  });

  test("serialises concurrent read-modify-write across two processes", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-lock-proc-"));
    const target = join(root, "count.txt");
    writeFileSync(target, "0", "utf8");
    const lockModule = join(import.meta.dir, "../../src/memory/file-lock.ts");
    const script = `
      import { readFileSync, writeFileSync } from "node:fs";
      import { withFileLock } from ${JSON.stringify(lockModule)};
      for (let i = 0; i < 4; i++) {
        await withFileLock(${JSON.stringify(target)}, async () => {
          const n = Number(readFileSync(${JSON.stringify(target)}, "utf8"));
          await new Promise((r) => setTimeout(r, 10));
          writeFileSync(${JSON.stringify(target)}, String(n + 1), "utf8");
        });
      }
    `;
    try {
      const run = () => Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }).exited;
      const codes = await Promise.all([run(), run()]);
      expect(codes).toEqual([0, 0]);
      expect(readFileSync(target, "utf8")).toBe("8");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("memory document", () => {
  test("append adds new notes and re-confirms existing ones by moving them to the end", () => {
    const doc = parseMemoryDoc("# Project Memory\n");
    appendNotes(doc, "Arch", ["uses bun", "zero deps"]);
    const again = appendNotes(doc, "Arch", ["zero deps", "new fact"]);
    expect(again.added).toEqual(["new fact"]);
    expect(again.touched).toEqual(["zero deps"]);
    const text = serializeMemoryDoc(doc);
    expect(text).toContain("- uses bun");
    expect(text.indexOf("- zero deps")).toBeGreaterThan(text.indexOf("- uses bun"));
    expect(text.indexOf("- new fact")).toBeGreaterThan(text.indexOf("- zero deps"));
  });

  test("deduplication ignores case and punctuation", () => {
    const doc = parseMemoryDoc("# M\n");
    const { added } = appendNotes(doc, "S", ["Port is 8080."]);
    expect(added).toHaveLength(1);
    const second = appendNotes(doc, "S", ["port is 8080"]);
    expect(second.added).toHaveLength(0);
    expect(second.touched).toHaveLength(1);
  });

  test("replace finds a note exactly or by unique fragment; delete removes it", () => {
    const doc = parseMemoryDoc("# M\n");
    appendNotes(doc, "Arch", ["queue is redis", "cache is in-process"]);
    expect(replaceNote(doc, "Arch", "queue is redis", ["queue is NATS"])).toBe("ok");
    expect(serializeMemoryDoc(doc)).toContain("- queue is NATS");
    expect(replaceNote(doc, "Arch", "in-process", ["cache is redis-backed"])).toBe("ok");
    expect(replaceNote(doc, "Arch", "is", ["x"])).toBe("ambiguous");
    expect(replaceNote(doc, "Arch", "missing note", ["x"])).toBe("not_found");
    expect(replaceNote(doc, "Arch", "queue is NATS", [])).toBe("ok");
    expect(serializeMemoryDoc(doc)).not.toContain("queue is NATS");
  });

  test("eviction takes the oldest note of the largest section and drops empty headings", () => {
    const doc = parseMemoryDoc("# Project Memory\n");
    appendNotes(doc, "Architecture", ["core fact A", "core fact B"]);
    appendNotes(doc, "Scratch", ["tmp 1", "tmp 2", "tmp 3"]);
    // Force the cap so Scratch shrinks while Architecture survives whole.
    const before = serializeMemoryDoc(doc);
    enforceMemoryCap(doc, 8, 100_000);
    const after = serializeMemoryDoc(doc);
    expect(after.split("\n").length).toBeLessThanOrEqual(8);
    expect(after).toContain("core fact A"); // the smallest section survives whole
    expect(after).toContain("core fact B");
    expect(after).toContain("## Scratch");
    expect(after).not.toContain("tmp 1");
    expect(before).toContain("## Scratch");

    // A section reduced to nothing loses its heading too.
    enforceMemoryCap(doc, 5, 100_000);
    const final = serializeMemoryDoc(doc);
    expect(final.split("\n").length).toBeLessThanOrEqual(5);
    expect(final).toContain("## Architecture");
    expect(final).not.toContain("## Scratch");
    expect(final).toContain("core fact");
  });

  test("lines written by people are never evicted or rewritten", () => {
    const doc = parseMemoryDoc("# Project Memory\nTests use bun:test.\n");
    appendNotes(doc, "Notes", Array.from({ length: 20 }, (_, i) => `note ${i} with some body text`));
    enforceMemoryCap(doc, 6, 100_000);
    const text = serializeMemoryDoc(doc);
    expect(text).toContain("Tests use bun:test.");
    expect(text).toContain("# Project Memory");
  });

  test("the byte cap holds even with multibyte notes", () => {
    const doc = newMemoryDoc("M");
    appendNotes(doc, "S", Array.from({ length: 30 }, (_, i) => `❋❋❋ note ${i} ✓✓✓`));
    enforceMemoryCap(doc, 100_000, 300);
    expect(Buffer.byteLength(serializeMemoryDoc(doc), "utf8")).toBeLessThanOrEqual(300);
  });
});

describe("memory_write tool", () => {
  test("append, replace and delete go through the store", () =>
    withHome(async (root) => {
      const ctx = toolCtx(root);
      const add = await memoryWriteTool.execute({ section: "Architecture", content: "routing pins are cache-sticky" }, ctx);
      expect(add.ok).toBe(true);
      const projectPath = getMemoryPath("project", root);
      expect(readFileSync(projectPath, "utf8")).toContain("- routing pins are cache-sticky");

      const dup = await memoryWriteTool.execute({ section: "Architecture", content: "routing pins are cache-sticky" }, ctx);
      expect(dup.output).toContain("Already recorded");

      const replace = await memoryWriteTool.execute(
        { action: "replace", section: "Architecture", content: "routing pins rebalance at cache breaks", old_content: "cache-sticky" },
        ctx
      );
      expect(replace.ok).toBe(true);
      const text = readFileSync(projectPath, "utf8");
      expect(text).toContain("rebalance at cache breaks");
      expect(text).not.toContain("cache-sticky");

      const del = await memoryWriteTool.execute(
        { action: "delete", section: "Architecture", old_content: "routing pins rebalance at cache breaks" },
        ctx
      );
      expect(del.ok).toBe(true);
      expect(readFileSync(projectPath, "utf8")).not.toContain("routing pins");

      const missing = await memoryWriteTool.execute({ action: "delete", section: "Architecture", old_content: "nothing" }, ctx);
      expect(missing.ok).toBe(false);
      expect(missing.output).toContain("no note");
    }));

  test("user scope writes USER.md next to the global config", () =>
    withHome(async (root) => {
      const res = await memoryWriteTool.execute(
        { scope: "user", section: "Preferences", content: "prefers bun over npm" },
        toolCtx(root)
      );
      expect(res.ok).toBe(true);
      expect(readFileSync(getMemoryPath("user", root), "utf8")).toContain("- prefers bun over npm");
      expect(existsSync(getMemoryPath("project", root))).toBe(false);
    }));

  test("a burst of scratch notes cannot erase an older, smaller section", () =>
    withHome(async (root) => {
      const ctx = toolCtx(root);
      ctx.config.limits.memory.maxMemoryBytes = 200;
      await memoryWriteTool.execute({ section: "Architecture", content: "core fact A\ncore fact B" }, ctx);
      for (let i = 0; i < 10; i++) {
        await memoryWriteTool.execute({ section: "Scratch", content: `later note ${i}` }, ctx);
      }
      const text = readFileSync(getMemoryPath("project", root), "utf8");
      expect(text).toContain("core fact A"); // the M1 regression: architecture must survive
      expect(text).toContain("core fact B");
      expect(text).toContain("## Scratch");
      expect(text).not.toContain("later note 0");
    }));
});

describe("instruction hierarchy", () => {
  test("loads root to cwd chain and expands @imports inside the directory", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { loadProjectMemory } = await import("../../src/session/project-memory.ts");
    const root = mkdtempSync(join(tmpdir(), "apzur-chain-"));
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "pkg"));
    writeFileSync(join(root, "AGENTS.md"), "ROOT RULE\n@extra.md\n");
    writeFileSync(join(root, "extra.md"), "IMPORTED RULE\n");
    writeFileSync(join(root, "pkg", "AGENTS.md"), "PKG RULE\n");
    const ctx = loadProjectMemory(join(root, "pkg"));
    expect(ctx.repoInstructions).toContain("ROOT RULE");
    expect(ctx.repoInstructions).toContain("IMPORTED RULE");
    expect(ctx.repoInstructions!.indexOf("ROOT RULE")).toBeLessThan(ctx.repoInstructions!.indexOf("PKG RULE"));
    expect(ctx.repoInstructionsPath).toBe(join(root, "pkg", "AGENTS.md"));
  });
});
