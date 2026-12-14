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

export function runRipgrep(args: string[], cwd: string, limit: number, signal: AbortSignal, mapLine: (line: string) => string | null = (l) => l): Promise<RgResult> {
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
      for (const raw of parts) {
        const line = mapLine(raw);
        if (line === null) continue;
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
      const last = pending ? mapLine(pending) : null;
      if (last !== null && lines.length < limit) lines.push(last);
      resolve({ lines, truncated, failed: !truncated && code !== 0 && code !== 1 });
    });
  });
}
