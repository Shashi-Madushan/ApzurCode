import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorld, lastToolResult } from "./harness.ts";

interface Case {
  name: string;
  initial: string;
  tool: "edit_file" | "multi_edit";
  args: Record<string, unknown>;
  ok: boolean;
  expected: string;
  note?: string;
}

const edit = (old_string: string, new_string: string, extra: Record<string, unknown> = {}) => ({ path: "f.txt", old_string, new_string, ...extra });

const CASES: Case[] = [
  { name: "exact match", initial: "a\nb\nc\n", tool: "edit_file", args: edit("b", "B"), ok: true, expected: "a\nB\nc\n" },
  { name: "indentation drift falls back to trimmed match", initial: "if (x) {\n    run();\n}\n", tool: "edit_file", args: edit("\trun();", "    go();"), ok: true, expected: "if (x) {\n    go();\n}\n" },
  { name: "dollar patterns in the replacement stay literal", initial: "price = X\n", tool: "edit_file", args: edit("X", "$&$$1"), ok: true, expected: "price = $&$$1\n" },
  { name: "ambiguous match is refused without replace_all", initial: "k\nk\n", tool: "edit_file", args: edit("k", "z"), ok: false, expected: "k\nk\n" },
  { name: "replace_all rewrites every occurrence", initial: "k\nk\n", tool: "edit_file", args: edit("k", "z", { replace_all: true }), ok: true, expected: "z\nz\n" },
  { name: "missing text is an error and the file is untouched", initial: "hello\n", tool: "edit_file", args: edit("absent", "x"), ok: false, expected: "hello\n" },
  { name: "CRLF line endings are preserved", initial: "a\r\nb\r\nc\r\n", tool: "edit_file", args: edit("b", "B"), ok: true, expected: "a\r\nB\r\nc\r\n" },
  {
    name: "multi_edit applies sequentially",
    initial: "one two\n",
    tool: "multi_edit",
    args: { path: "f.txt", edits: [{ old_string: "one", new_string: "1" }, { old_string: "1 two", new_string: "1 2" }] },
    ok: true,
    expected: "1 2\n",
  },
  {
    name: "multi_edit is atomic when a later edit fails",
    initial: "one two\n",
    tool: "multi_edit",
    args: { path: "f.txt", edits: [{ old_string: "one", new_string: "1" }, { old_string: "nope", new_string: "x" }] },
    ok: false,
    expected: "one two\n",
  },
];

describe("edit format matrix (real agent loop over HTTP)", () => {
  for (const c of CASES) {
    test(c.name, async () => {
      let result = "";
      const world = createWorld({
        script: (req, i) => {
          if (i === 0) return { toolCalls: [{ name: "read_file", args: { path: "f.txt" } }] };
          if (i === 1) return { toolCalls: [{ name: c.tool, args: c.args }] };
          result = lastToolResult(req);
          return { text: "done" };
        },
      });
      try {
        writeFileSync(join(world.workspace, "f.txt"), c.initial);
        await world.agent.runTurn("apply the edit");
        expect(readFileSync(join(world.workspace, "f.txt"), "utf8")).toBe(c.expected);
        expect(/error|not found|multiple|ambiguous|no match|failed/i.test(result)).toBe(!c.ok);
      } finally {
        world.cleanup();
      }
    });
  }

  test("an edit after the file changed on disk is refused as stale", async () => {
    let result = "";
    const world = createWorld({
      script: (req, i) => {
        if (i === 0) return { toolCalls: [{ name: "read_file", args: { path: "f.txt" } }] };
        if (i === 1) {
          writeFileSync(join(world.workspace, "f.txt"), "changed elsewhere\n");
          return { toolCalls: [{ name: "edit_file", args: edit("changed", "X") }] };
        }
        result = lastToolResult(req);
        return { text: "done" };
      },
    });
    try {
      writeFileSync(join(world.workspace, "f.txt"), "original\n");
      await world.agent.runTurn("edit");
      expect(readFileSync(join(world.workspace, "f.txt"), "utf8")).toBe("changed elsewhere\n");
      expect(result.toLowerCase()).toMatch(/modified|changed|stale|re-read/);
    } finally {
      world.cleanup();
    }
  });

  test("editing a file that was never read is refused, then works after read_file", async () => {
    const results: string[] = [];
    const world = createWorld({
      script: (req, i) => {
        if (i > 0) results.push(lastToolResult(req));
        if (i === 0) return { toolCalls: [{ name: "edit_file", args: edit("original", "patched") }] };
        if (i === 1) return { toolCalls: [{ name: "read_file", args: { path: "f.txt" } }] };
        if (i === 2) return { toolCalls: [{ name: "edit_file", args: edit("original", "patched") }] };
        return { text: "done" };
      },
    });
    try {
      writeFileSync(join(world.workspace, "f.txt"), "original\n");
      await world.agent.runTurn("patch it");
      expect(results[0]).toContain("has not been read");
      expect(results[2]).toContain("Edited");
      expect(readFileSync(join(world.workspace, "f.txt"), "utf8")).toBe("patched\n");
    } finally {
      world.cleanup();
    }
  });
});
