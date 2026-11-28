import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { TASKS } from "./tasks.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const provider = flag("--provider");
const model = flag("--model");
const only = flag("--task");
const cli = resolve(import.meta.dirname, "../../bin/azcode.ts");

const rows: string[] = [];
let passed = 0;
const tasks = TASKS.filter((t) => !only || t.id === only);

for (const task of tasks) {
  const dir = mkdtempSync(join(tmpdir(), `azcode-eval-${task.id}-`));
  for (const [name, content] of Object.entries(task.files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const started = Date.now();
  const run = spawnSync(
    "bun",
    [cli, "-p", task.prompt, "--output-format", "json", "--permission-mode", "accept-edits", ...(provider ? ["--provider", provider] : []), ...(model ? ["-m", model] : [])],
    { cwd: dir, encoding: "utf8", timeout: 600_000 }
  );
  const seconds = Math.round((Date.now() - started) / 1000);
  const ok = spawnSync("/bin/sh", ["-c", task.check], { cwd: dir, encoding: "utf8" }).status === 0;
  if (ok) passed++;
  let detail = "";
  try {
    const out = JSON.parse(run.stdout) as { steps?: number; usage?: { totalTokens?: number } };
    detail = `${out.steps ?? "?"} steps, ${out.usage?.totalTokens ?? "?"} tokens`;
  } catch {
    detail = `exit ${run.status}`;
  }
  rows.push(`${ok ? "PASS" : "FAIL"}  ${task.id.padEnd(30)} ${String(seconds).padStart(4)}s  ${detail}`);
  rmSync(dir, { recursive: true, force: true });
}

console.log(rows.join("\n"));
console.log(`\n${passed}/${tasks.length} passed${provider ? ` on ${provider}${model ? `/${model}` : ""}` : ""}`);
process.exit(passed === tasks.length ? 0 : 1);
