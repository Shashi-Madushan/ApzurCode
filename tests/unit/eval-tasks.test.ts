import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TASKS } from "../eval/tasks.ts";

test("every eval task fails its own check until the agent does the work", () => {
  expect(new Set(TASKS.map((t) => t.id)).size).toBe(TASKS.length);
  for (const task of TASKS) {
    const dir = mkdtempSync(join(tmpdir(), "apzur-evalfix-"));
    try {
      for (const [name, content] of Object.entries(task.files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      const res = spawnSync("/bin/sh", ["-c", task.check], { cwd: dir, encoding: "utf8" });
      expect(res.status, task.id).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
