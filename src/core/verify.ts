import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scrubbedEnv } from "../tools/shell-env.ts";

const COMMAND_TIMEOUT_MS = 180_000;
const OUTPUT_TAIL_CHARS = 3000;

export function detectVerifyCommands(root: string): string[] {
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const scripts = (JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
      const bun = existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"));
      const run = (name: string) => (bun ? `bun run ${name}` : `npm run ${name}`);
      if (scripts.check) return [run("check")];
      return ["typecheck", "lint", "test"].filter((n) => scripts[n]).map((n) => (n === "test" ? (bun ? "bun run test" : "npm test") : run(n)));
    } catch {
      return [];
    }
  }
  if (existsSync(join(root, "Cargo.toml"))) return ["cargo test"];
  if (existsSync(join(root, "go.mod"))) return ["go vet ./...", "go test ./..."];
  return [];
}

export function resolveVerifyCommands(setting: string[] | "auto" | false, root: string): string[] {
  if (setting === false) return [];
  return setting === "auto" ? detectVerifyCommands(root) : setting;
}

function runOne(command: string, cwd: string, signal?: AbortSignal): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env: scrubbedEnv(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      output += `\n[timed out after ${COMMAND_TIMEOUT_MS / 1000}s]`;
      kill();
    }, COMMAND_TIMEOUT_MS);
    signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
    child.on("error", (err) => resolve({ code: 1, output: String(err) }));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      resolve({ code: code ?? 1, output });
    });
  });
}

export interface VerifyResult {
  ok: boolean;
  report: string;
}

export async function runVerify(commands: string[], cwd: string, signal?: AbortSignal): Promise<VerifyResult> {
  const failures: string[] = [];
  for (const command of commands) {
    if (signal?.aborted) break;
    const res = await runOne(command, cwd, signal);
    if (res.code !== 0) {
      const tail = res.output.length > OUTPUT_TAIL_CHARS ? `...${res.output.slice(-OUTPUT_TAIL_CHARS)}` : res.output;
      failures.push(`$ ${command} (exit ${res.code})\n${tail.trim()}`);
    }
  }
  return failures.length === 0 ? { ok: true, report: "" } : { ok: false, report: failures.join("\n\n") };
}
