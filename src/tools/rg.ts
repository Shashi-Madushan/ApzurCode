import { spawn, spawnSync } from "node:child_process";

let available: boolean | undefined;

export function hasRipgrep(): boolean {
  if (available === undefined) {
    available = spawnSync("rg", ["--version"], { stdio: "ignore" }).status === 0;
  }
  return available;
}

export interface RgResult {
  lines: string[];
  truncated: boolean;
  failed: boolean;
}

export function runRipgrep(args: string[], cwd: string, limit: number, signal: AbortSignal): Promise<RgResult> {
  return new Promise((resolve) => {
    const child = spawn("rg", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const lines: string[] = [];
    let pending = "";
    let truncated = false;

    const onAbort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const parts = pending.split("\n");
      pending = parts.pop() ?? "";
      for (const line of parts) {
        if (lines.length >= limit) {
          truncated = true;
          child.kill("SIGKILL");
          return;
        }
        lines.push(line);
      }
    });
    child.on("error", () => resolve({ lines, truncated, failed: true }));
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (pending && lines.length < limit) lines.push(pending);
      resolve({ lines, truncated, failed: !truncated && code !== 0 && code !== 1 });
    });
  });
}
