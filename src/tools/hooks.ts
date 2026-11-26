import { spawn } from "node:child_process";
import type { HookRule } from "../core/types.ts";
import { scrubbedEnv } from "./shell-env.ts";

const HOOK_TIMEOUT_MS = 10_000;

function matches(matcher: string, toolName: string): boolean {
  if (matcher === "*" || matcher === toolName) return true;
  const escaped = matcher.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(toolName);
}

function runHook(command: string, payload: unknown, cwd: string): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env: scrubbedEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let text = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), HOOK_TIMEOUT_MS);
    child.stdout.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.on("error", () => resolve({ code: 1, text: "" }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, text: text.trim() });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function runHooks(
  rules: HookRule[],
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  output?: string
): Promise<string | null> {
  for (const rule of rules) {
    if (!matches(rule.matcher, toolName)) continue;
    const res = await runHook(rule.command, { tool: toolName, args, output }, cwd);
    if (res.code === 2) return res.text || `hook "${rule.command}" blocked the call`;
  }
  return null;
}
