import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { buildDiff } from "../../src/tools/diff.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { editFileTool } from "../../src/tools/edit-file.ts";
import { multiEditTool } from "../../src/tools/multi-edit.ts";
import { readFileTool } from "../../src/tools/read-file.ts";
import { writeFileTool } from "../../src/tools/write-file.ts";

let root: string;
const savedHome = process.env.APZUR_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "edit-"));
  process.env.APZUR_HOME = join(root, ".home");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.APZUR_HOME;
  else process.env.APZUR_HOME = savedHome;
});

function makeCtx(withState = true) {
  return {
    workspaceRoot: root,
    cwd: root,
    setCwd: () => undefined,
    config: createDefaultConfig(root),
    checkpoints: new CheckpointManager(`edit-${Date.now()}-${Math.random()}`),
    sessionNodeId: "n1",
    signal: new AbortController().signal,
    fileState: withState ? new Map<string, number>() : undefined,
  };
}

const put = (name: string, text: string | Buffer) => writeFileSync(join(root, name), text);
const get = (name: string) => readFileSync(join(root, name), "utf8");

async function readThenEdit(name: string, args: Record<string, unknown>, tool: "edit" | "multi" = "edit") {
  const ctx = makeCtx();
  await readFileTool.execute({ path: name }, ctx);
  return (tool === "edit" ? editFileTool : multiEditTool).execute({ path: name, ...args }, ctx);
}

describe("file mode and symlinks", () => {
  test("editing and overwriting keep the executable bit and other permissions", async () => {
    put("run.sh", "#!/bin/sh\necho a\n");
    chmodSync(join(root, "run.sh"), 0o755);
    const ctx = makeCtx();
    await readFileTool.execute({ path: "run.sh" }, ctx);
    expect((await editFileTool.execute({ path: "run.sh", old_string: "echo a", new_string: "echo b" }, ctx)).ok).toBe(true);
    expect(lstatSync(join(root, "run.sh")).mode & 0o777).toBe(0o755);
    expect((await multiEditTool.execute({ path: "run.sh", edits: [{ old_string: "echo b", new_string: "echo c" }] }, ctx)).ok).toBe(true);
    expect(lstatSync(join(root, "run.sh")).mode & 0o777).toBe(0o755);
    expect((await writeFileTool.execute({ path: "run.sh", content: "#!/bin/sh\necho d\n" }, ctx)).ok).toBe(true);
    expect(lstatSync(join(root, "run.sh")).mode & 0o777).toBe(0o755);

    put("private.txt", "secret\n");
    chmodSync(join(root, "private.txt"), 0o600);
    await readThenEdit("private.txt", { old_string: "secret", new_string: "changed" });
    expect(lstatSync(join(root, "private.txt")).mode & 0o777).toBe(0o600);
  });

  test("editing through a symlink updates the target and keeps the link", async () => {
    put("real.txt", "one\n");
    symlinkSync("real.txt", join(root, "link.txt"));
    const ctx = makeCtx();
    await readFileTool.execute({ path: "link.txt" }, ctx);
    expect((await editFileTool.execute({ path: "link.txt", old_string: "one", new_string: "two" }, ctx)).ok).toBe(true);
    expect(lstatSync(join(root, "link.txt")).isSymbolicLink()).toBe(true);
    expect(get("real.txt")).toBe("two\n");
    expect((await writeFileTool.execute({ path: "link.txt", content: "three\n" }, ctx)).ok).toBe(true);
    expect(lstatSync(join(root, "link.txt")).isSymbolicLink()).toBe(true);
    expect(get("real.txt")).toBe("three\n");
  });
});

describe("binary and non-UTF-8 files", () => {
  const bytes = Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe, 0x41, 0x42, 0x43, 0x00, 0xc3, 0x28]);

  test("edit tools and overwrites refuse them and leave the bytes alone", async () => {
    put("bin.dat", bytes);
    const ctx = makeCtx();
    await readFileTool.execute({ path: "bin.dat" }, ctx);
    ctx.fileState!.set(join(root, "bin.dat"), lstatSync(join(root, "bin.dat")).mtimeMs);
    const e = await editFileTool.execute({ path: "bin.dat", old_string: "ABC", new_string: "XYZ" }, ctx);
    const m = await multiEditTool.execute({ path: "bin.dat", edits: [{ old_string: "ABC", new_string: "XYZ" }] }, ctx);
    const w = await writeFileTool.execute({ path: "bin.dat", content: "text" }, ctx);
    for (const res of [e, m, w]) {
      expect(res.ok).toBe(false);
      expect(res.output).toContain("binary file");
    }
    expect(readFileSync(join(root, "bin.dat")).equals(bytes)).toBe(true);
  });

  test("a latin-1 file (invalid UTF-8) is refused too", async () => {
    put("latin.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const ctx = makeCtx();
    ctx.fileState!.set(join(root, "latin.txt"), lstatSync(join(root, "latin.txt")).mtimeMs);
    const res = await editFileTool.execute({ path: "latin.txt", old_string: "caf", new_string: "tea" }, ctx);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("not valid UTF-8");
    expect([...readFileSync(join(root, "latin.txt"))]).toEqual([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  });

  test("a UTF-8 BOM and unicode survive an edit", async () => {
    put("bom.txt", "﻿héllo 🌍\nlast");
    const res = await readThenEdit("bom.txt", { old_string: "last", new_string: "end" });
    expect(res.ok).toBe(true);
    expect(get("bom.txt")).toBe("﻿héllo 🌍\nend");
  });
});

describe("diff output", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

  test("distant edits give two small hunks with real line numbers", async () => {
    put("big.txt", lines(600));
    const res = await readThenEdit(
      "big.txt",
      { edits: [{ old_string: "line 10\n", new_string: "LINE 10\n" }, { old_string: "line 590\n", new_string: "LINE 590\n" }] },
      "multi"
    );
    expect(res.ok).toBe(true);
    expect(res.output.split("\n").length).toBeLessThan(30);
    expect(res.output.match(/^@@/gm)).toHaveLength(2);
    expect(res.output).toContain("@@ -8,5 +8,5 @@");
    expect(res.output).toContain("@@ -588,5 +588,5 @@");
    expect(res.output).toContain("-line 10");
    expect(res.output).toContain("+LINE 590");
    expect(res.output).not.toContain("line 300");
  });

  test("a single edit shows one hunk with two lines of context", async () => {
    put("big.txt", lines(100));
    const res = await readThenEdit("big.txt", { old_string: "line 50\n", new_string: "fifty\n" });
    expect(res.output).toContain("@@ -48,5 +48,5 @@");
    expect(res.output.split("\n").filter((l) => l.startsWith("+") || l.startsWith("-"))).toEqual(["--- a/big.txt", "+++ b/big.txt", "-line 50", "+fifty"]);
  });

  test("a replace_all across hundreds of lines is capped instead of flooding the model", async () => {
    put("big.txt", lines(600));
    const res = await readThenEdit("big.txt", { old_string: "line", new_string: "ln", replace_all: true });
    expect(res.ok).toBe(true);
    expect(res.output.split("\n").length).toBeLessThan(220);
    expect(res.output).toContain("diff truncated");
    expect(get("big.txt").startsWith("ln 1\nln 2\n")).toBe(true);
  });

  test("hunks reproduce the new text exactly (random differential check)", () => {
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const randomLines = () => Array.from({ length: 1 + rand(14) }, () => "abcd"[rand(4)]!);
    const apply = (a: string[], diff: string): string[] => {
      const out: string[] = [];
      let ptr = 0;
      const rows = diff.split("\n").slice(2);
      for (const row of rows) {
        const hunk = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(row);
        if (hunk) {
          const start = Number(hunk[2]) === 0 ? Number(hunk[1]) : Number(hunk[1]) - 1;
          while (ptr < start) out.push(a[ptr++]!);
        } else if (row.startsWith("+")) out.push(row.slice(1));
        else if (row.startsWith("-")) {
          expect(a[ptr]).toBe(row.slice(1));
          ptr++;
        } else if (row.startsWith(" ")) {
          expect(a[ptr]).toBe(row.slice(1));
          out.push(a[ptr++]!);
        }
      }
      while (ptr < a.length) out.push(a[ptr++]!);
      return out;
    };
    for (let i = 0; i < 300; i++) {
      const a = randomLines();
      const b = randomLines();
      expect(apply(a, buildDiff("f", a.join("\n"), b.join("\n")))).toEqual(b);
    }
  });

  test("no change gives just the headers", () => {
    expect(buildDiff("f", "a\nb", "a\nb")).toBe("--- a/f\n+++ b/f");
  });
});

describe("whitespace fallback", () => {
  test("tab indentation in old_string and new_string is converted to the file's spaces", async () => {
    put("a.ts", "if (x) {\n    for (;;) {\n        run();\n    }\n}\n");
    const res = await readThenEdit("a.ts", { old_string: "\tfor (;;) {\n\t\trun();\n\t}", new_string: "\tfor (;;) {\n\t\trun();\n\t\tstop();\n\t}" });
    expect(res.ok).toBe(true);
    expect(res.output).toContain("indentation adjusted");
    expect(get("a.ts")).toBe("if (x) {\n    for (;;) {\n        run();\n        stop();\n    }\n}\n");
  });

  test("space indentation is converted to the file's tabs", async () => {
    put("a.ts", "if (x) {\n\trun();\n}\n");
    const res = await readThenEdit("a.ts", { old_string: "    run();", new_string: "    go();\n    stop();" });
    expect(res.ok).toBe(true);
    expect(get("a.ts")).toBe("if (x) {\n\tgo();\n\tstop();\n}\n");
  });

  test("a different base indentation is shifted onto the file's", async () => {
    put("a.ts", "class A {\n        m() {\n            return 1;\n        }\n}\n");
    const res = await readThenEdit("a.ts", { old_string: "m() {\n    return 1;\n}", new_string: "m() {\n    return 2;\n}" });
    expect(res.ok).toBe(true);
    expect(get("a.ts")).toBe("class A {\n        m() {\n            return 2;\n        }\n}\n");
  });

  test("an indentation change that cannot be mapped safely is refused with the real lines", async () => {
    put("a.ts", "a\n  one\n      two\nb\n");
    const res = await readThenEdit("a.ts", { old_string: "one\n  two", new_string: "one\ntwo" });
    expect(res.ok).toBe(false);
    expect(res.output).toContain("except for indentation");
    expect(res.output).toContain("  one\n      two");
    expect(get("a.ts")).toBe("a\n  one\n      two\nb\n");
  });

  test("an empty replacement removes the matched lines instead of leaving a blank one", async () => {
    put("a.ts", "a\n    drop();\nb\n");
    const res = await readThenEdit("a.ts", { old_string: "\tdrop();\n", new_string: "" });
    expect(res.ok).toBe(true);
    expect(get("a.ts")).toBe("a\nb\n");
  });

  test("line-number prefixes copied from read_file are stripped", async () => {
    put("a.ts", "const a = 1;\nconst b = 2;\n");
    const res = await readThenEdit("a.ts", { old_string: "2 | const b = 2;", new_string: "const b = 3;" });
    expect(res.ok).toBe(true);
    expect(res.output).toContain("line-number prefixes");
    expect(get("a.ts")).toBe("const a = 1;\nconst b = 3;\n");
  });

  test("multi_edit gets the same fallback and stays atomic", async () => {
    put("a.ts", "if (x) {\n    run();\n}\nend\n");
    const ok = await readThenEdit("a.ts", { edits: [{ old_string: "\trun();", new_string: "\tgo();" }, { old_string: "end", new_string: "fin" }] }, "multi");
    expect(ok.ok).toBe(true);
    expect(get("a.ts")).toBe("if (x) {\n    go();\n}\nfin\n");
    const bad = await readThenEdit("a.ts", { edits: [{ old_string: "fin", new_string: "last" }, { old_string: "absent", new_string: "x" }] }, "multi");
    expect(bad.ok).toBe(false);
    expect(bad.output).toContain("edit #2");
    expect(get("a.ts")).toBe("if (x) {\n    go();\n}\nfin\n");
  });
});

describe("line endings", () => {
  test("a multi-line LF old_string matches a CRLF file and every ending stays CRLF", async () => {
    put("crlf.txt", "a\r\nb\r\nc\r\nd\r\n");
    const res = await readThenEdit("crlf.txt", { old_string: "b\nc", new_string: "B\nC\nC2" });
    expect(res.ok).toBe(true);
    expect(get("crlf.txt")).toBe("a\r\nB\r\nC\r\nC2\r\nd\r\n");
  });

  test("the indentation fallback also keeps CRLF", async () => {
    put("crlf.ts", "if (x) {\r\n    run();\r\n}\r\n");
    const res = await readThenEdit("crlf.ts", { old_string: "\trun();", new_string: "\tgo();\n\tstop();" });
    expect(res.ok).toBe(true);
    expect(get("crlf.ts")).toBe("if (x) {\r\n    go();\r\n    stop();\r\n}\r\n");
  });

  test("a file with mixed endings is edited without touching other lines", async () => {
    put("mixed.txt", "a\r\nb\nc\r\n");
    const res = await readThenEdit("mixed.txt", { old_string: "b", new_string: "B" });
    expect(res.ok).toBe(true);
    expect(get("mixed.txt")).toBe("a\r\nB\nc\r\n");
  });

  test("an LF file stays LF", async () => {
    put("lf.txt", "a\nb\n");
    await readThenEdit("lf.txt", { old_string: "a\nb", new_string: "x\ny" });
    expect(get("lf.txt")).toBe("x\ny\n");
  });
});

describe("read before editing", () => {
  test("edit_file, multi_edit and overwrites of an unread file are refused and change nothing", async () => {
    put("a.txt", "keep\n");
    const ctx = makeCtx();
    const e = await editFileTool.execute({ path: "a.txt", old_string: "keep", new_string: "x" }, ctx);
    const m = await multiEditTool.execute({ path: "a.txt", edits: [{ old_string: "keep", new_string: "x" }] }, ctx);
    const w = await writeFileTool.execute({ path: "a.txt", content: "gone\n" }, ctx);
    for (const res of [e, m, w]) {
      expect(res.ok).toBe(false);
      expect(res.output).toContain("has not been read");
      expect(res.output).toContain("read_file");
    }
    expect(get("a.txt")).toBe("keep\n");
    expect(w.output).toContain("overwrite");
  });

  test("after read_file the same edit works, and a file the agent just wrote needs no re-read", async () => {
    put("a.txt", "keep\n");
    const ctx = makeCtx();
    await readFileTool.execute({ path: "a.txt" }, ctx);
    expect((await editFileTool.execute({ path: "a.txt", old_string: "keep", new_string: "x" }, ctx)).ok).toBe(true);
    expect((await writeFileTool.execute({ path: "new.txt", content: "fresh\n" }, ctx)).ok).toBe(true);
    expect((await editFileTool.execute({ path: "new.txt", old_string: "fresh", new_string: "edited" }, ctx)).ok).toBe(true);
    expect(get("new.txt")).toBe("edited\n");
  });

  test("a file changed after it was read is still refused as stale", async () => {
    put("a.txt", "one\n");
    const ctx = makeCtx();
    await readFileTool.execute({ path: "a.txt" }, ctx);
    await new Promise((r) => setTimeout(r, 15));
    put("a.txt", "two\n");
    const res = await editFileTool.execute({ path: "a.txt", old_string: "two", new_string: "x" }, ctx);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("changed on disk");
  });

  test("callers without read tracking are not blocked", async () => {
    put("a.txt", "keep\n");
    const ctx = makeCtx(false);
    expect((await editFileTool.execute({ path: "a.txt", old_string: "keep", new_string: "x" }, ctx)).ok).toBe(true);
  });
});

describe("error messages", () => {
  test("an ambiguous match lists the lines it matched", async () => {
    put("a.txt", "k\nx\nk\ny\nk\n");
    const res = await readThenEdit("a.txt", { old_string: "k", new_string: "z" });
    expect(res.ok).toBe(false);
    expect(res.output).toContain("matched 3 times (lines 1, 3, 5)");
    expect(get("a.txt")).toBe("k\nx\nk\ny\nk\n");
  });
});

describe("typographic characters", () => {
  test("straight quotes in old_string match curly quotes in the file, and the file's quote style is kept", async () => {
    put("t.ts", "const t = \u201Chello\u201D;\n");
    const res = await readThenEdit("t.ts", { old_string: 'const t = "hello";', new_string: 'const t = "bye";' });
    expect(res.ok).toBe(true);
    expect(res.output).toContain("typographic");
    expect(get("t.ts")).toBe("const t = \u201Cbye\u201D;\n");
  });

  test("a fragment inside a line matches too, and apostrophes become curly apostrophes", async () => {
    put("t.ts", "say(\u201Chi\u201D, 2) // it\u2019s fine\n");
    const res = await readThenEdit("t.ts", { old_string: '"hi"', new_string: '"yo"' });
    expect(res.ok).toBe(true);
    expect(get("t.ts")).toBe("say(\u201Cyo\u201D, 2) // it\u2019s fine\n");
    const res2 = await readThenEdit("t.ts", { old_string: "it's fine", new_string: "it's great" });
    expect(res2.ok).toBe(true);
    expect(get("t.ts")).toBe("say(\u201Cyo\u201D, 2) // it\u2019s great\n");
  });

  test("en and em dashes and non-breaking spaces are tolerated", async () => {
    put("d.txt", "range 1\u20135\nfoo\u00A0bar\n");
    expect((await readThenEdit("d.txt", { old_string: "range 1-5", new_string: "range 1-9" })).ok).toBe(true);
    expect((await readThenEdit("d.txt", { old_string: "foo bar", new_string: "foo baz" })).ok).toBe(true);
    expect(get("d.txt")).toBe("range 1-9\nfoo baz\n");
  });

  test("an ambiguous typographic match is refused and replace_all handles it", async () => {
    put("t.ts", "a(\u201Cx\u201D)\nb(\u201Cx\u201D)\n");
    const refused = await readThenEdit("t.ts", { old_string: '"x"', new_string: '"y"' });
    expect(refused.ok).toBe(false);
    expect(refused.output).toContain("ignoring typographic quotes");
    expect(get("t.ts")).toBe("a(\u201Cx\u201D)\nb(\u201Cx\u201D)\n");
    const all = await readThenEdit("t.ts", { old_string: '"x"', new_string: '"y"', replace_all: true });
    expect(all.ok).toBe(true);
    expect(get("t.ts")).toBe("a(\u201Cy\u201D)\nb(\u201Cy\u201D)\n");
  });
});

describe("recovery hints", () => {
  test("a near miss shows the closest real lines with their numbers", async () => {
    put("a.ts", "import x from 'x';\n\nfunction totalPrice(items) {\n  return items.length;\n}\n");
    const res = await readThenEdit("a.ts", { old_string: "function totalPrices(item) {\n  return item.length;\n}", new_string: "x" });
    expect(res.ok).toBe(false);
    expect(res.output).toContain("closest text in the file is at lines 3-5");
    expect(res.output).toContain("function totalPrice(items) {");
    expect(get("a.ts")).toContain("totalPrice(items)");
  });

  test("unrelated text gets no hint, only the re-read advice", async () => {
    put("a.ts", "alpha\nbeta\n");
    const res = await readThenEdit("a.ts", { old_string: "completely different content here", new_string: "x" });
    expect(res.ok).toBe(false);
    expect(res.output).not.toContain("closest text");
    expect(res.output).toContain("read_file");
  });

  test("a block that matches several places ignoring indentation lists the lines", async () => {
    put("a.ts", "    run();\n  run();\n");
    const res = await readThenEdit("a.ts", { old_string: "\trun();", new_string: "go();" });
    expect(res.ok).toBe(false);
    expect(res.output).toContain("matches 2 places ignoring indentation (lines 1, 2)");
  });
});

describe("content-based staleness", () => {
  test("a changed timestamp with identical content is not stale", async () => {
    put("a.txt", "same\n");
    const ctx = makeCtx();
    await readFileTool.execute({ path: "a.txt" }, ctx);
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(root, "a.txt"), later, later);
    const res = await editFileTool.execute({ path: "a.txt", old_string: "same", new_string: "edited" }, ctx);
    expect(res.ok).toBe(true);
    expect(get("a.txt")).toBe("edited\n");
  });

  test("changed content is stale, even right after the agent's own write", async () => {
    put("a.txt", "one\n");
    const ctx = makeCtx();
    await readFileTool.execute({ path: "a.txt" }, ctx);
    expect((await editFileTool.execute({ path: "a.txt", old_string: "one", new_string: "two" }, ctx)).ok).toBe(true);
    const later = new Date(Date.now() + 60_000);
    put("a.txt", "three\n");
    utimesSync(join(root, "a.txt"), later, later);
    const res = await editFileTool.execute({ path: "a.txt", old_string: "three", new_string: "four" }, ctx);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("changed on disk");
  });
});

describe("omission placeholders", () => {
  const PLACEHOLDERS = ["// ... rest of the code ...", "# ... existing code ...", "/* ... unchanged ... */", "(rest of methods ...)", "// ... (same as before)"];

  test("overwriting a file or creating one with a placeholder line is refused", async () => {
    put("a.ts", "keep\n");
    const ctx = makeCtx();
    await readFileTool.execute({ path: "a.ts" }, ctx);
    for (const line of PLACEHOLDERS) {
      const res = await writeFileTool.execute({ path: "a.ts", content: `top();\n${line}\n` }, ctx);
      expect(res.ok).toBe(false);
      expect(res.output).toContain("placeholder");
    }
    expect(get("a.ts")).toBe("keep\n");
    const created = await writeFileTool.execute({ path: "new.ts", content: "a();\n// ... rest of code ...\n" }, ctx);
    expect(created.ok).toBe(false);
  });

  test("edit_file and multi_edit refuse a placeholder in new_string", async () => {
    put("a.ts", "function f() {\n  one();\n  two();\n}\n");
    const e = await readThenEdit("a.ts", { old_string: "  one();\n  two();", new_string: "  // ... existing code ...\n  three();" });
    const m = await readThenEdit("a.ts", { edits: [{ old_string: "one();", new_string: "# ... rest of code ..." }] }, "multi");
    for (const res of [e, m]) {
      expect(res.ok).toBe(false);
      expect(res.output).toContain("placeholder");
    }
    expect(get("a.ts")).toBe("function f() {\n  one();\n  two();\n}\n");
  });

  test("ordinary code and comments that merely contain dots are fine, and a placeholder already in the file may stay", async () => {
    put("a.ts", "// ... rest of the code ...\nx();\n");
    const ctx = makeCtx();
    await readFileTool.execute({ path: "a.ts" }, ctx);
    const keep = await editFileTool.execute({ path: "a.ts", old_string: "// ... rest of the code ...\nx();", new_string: "// ... rest of the code ...\ny();" }, ctx);
    expect(keep.ok).toBe(true);
    for (const safe of ['console.log("...rest of...");', "show('Loading...');", "// TODO: handle the remaining cases...", "const spread = [...rest, ...others];", "    ...", "# ..."]) {
      const res = await writeFileTool.execute({ path: "ok.ts", content: `${safe}\n` }, ctx);
      expect(res.ok).toBe(true);
    }
  });
});

describe("clean deletion", () => {
  test("deleting a whole line without its newline does not leave a blank line", async () => {
    put("a.txt", "a\nb\nc\n");
    await readThenEdit("a.txt", { old_string: "b", new_string: "" });
    expect(get("a.txt")).toBe("a\nc\n");
  });

  test("deleting text in the middle of a line leaves the line break alone", async () => {
    put("a.txt", "x = 1; foo();\nnext\n");
    await readThenEdit("a.txt", { old_string: "foo();", new_string: "" });
    expect(get("a.txt")).toBe("x = 1; \nnext\n");
  });

  test("replace_all deletion removes every whole line cleanly", async () => {
    put("a.txt", "keep\ndebug\nkeep\ndebug\nend\n");
    await readThenEdit("a.txt", { old_string: "debug", new_string: "", replace_all: true });
    expect(get("a.txt")).toBe("keep\nkeep\nend\n");
  });

  test("an old_string that already ends in a newline is not given extra deletion", async () => {
    put("a.txt", "a\nb\n\nc\n");
    await readThenEdit("a.txt", { old_string: "b\n", new_string: "" });
    expect(get("a.txt")).toBe("a\n\nc\n");
  });
});

describe("diff hunk headers", () => {
  const header = (a: string, b: string) => buildDiff("f.ts", a, b).split("\n").find((l) => l.startsWith("@@"));

  test("a change on the first line starts at line 1 on both sides", () => {
    expect(header("one\n", "two\n")).toBe("@@ -1,2 +1,2 @@");
  });

  test("a pure insertion and a pure deletion in the middle number correctly", () => {
    expect(header("a\nb\nc\nd\ne\n", "a\nb\nX\nc\nd\ne\n")).toBe("@@ -1,4 +1,5 @@");
    expect(header("a\nb\nc\nd\ne\n", "a\nb\nd\ne\n")).toBe("@@ -1,5 +1,4 @@");
  });

  test("an insertion before the first line starts at line 1", () => {
    expect(header("a\nb\n", "X\na\nb\n")).toBe("@@ -1,2 +1,3 @@");
  });
});
