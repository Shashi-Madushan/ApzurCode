import { spawn, type ChildProcess } from "node:child_process";
import type { SpawnSpec } from "./sandbox.ts";
import { scrubbedEnv } from "./shell-env.ts";
import type { ToolDefinition } from "./types.ts";

interface BackgroundProcess {
  child: ChildProcess;
  command: string;
  output: string;
  readOffset: number;
  exitCode: number | null;
  startedAt: number;
}

const MAX_BUFFER_CHARS = 200_000;
const processes = new Map<string, BackgroundProcess>();
let counter = 0;

/** `spec` is what runs (normally sandboxed); `command` is the text shown to the user. */
export function startBackground(spec: SpawnSpec, command: string, cwd: string): string {
  const id = `bg_${++counter}`;
  const child = spawn(spec.command, spec.args, { cwd, env: scrubbedEnv(), detached: true });
  const entry: BackgroundProcess = { child, command, output: "", readOffset: 0, exitCode: null, startedAt: Date.now() };
  const onData = (chunk: Buffer) => {
    entry.output += chunk.toString("utf8");
    if (entry.output.length > MAX_BUFFER_CHARS) {
      const drop = entry.output.length - MAX_BUFFER_CHARS;
      entry.output = entry.output.slice(drop);
      entry.readOffset = Math.max(0, entry.readOffset - drop);
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.on("close", (code) => {
    entry.exitCode = code ?? 1;
  });
  child.on("error", (err) => {
    entry.output += `\n[spawn error: ${err.message}]`;
    entry.exitCode = 1;
  });
  processes.set(id, entry);
  return id;
}

function killEntry(entry: BackgroundProcess): void {
  try {
    if (entry.child.pid) process.kill(-entry.child.pid, "SIGKILL");
  } catch {
    entry.child.kill("SIGKILL");
  }
}

export interface BackgroundInfo {
  id: string;
  command: string;
  running: boolean;
  startedAt: number;
}

/** The background commands of this process, oldest first. */
export function listBackground(): BackgroundInfo[] {
  return Array.from(processes, ([id, p]) => ({ id, command: p.command, running: p.exitCode === null, startedAt: p.startedAt }));
}

export function killAllBackground(): void {
  for (const entry of processes.values()) {
    if (entry.exitCode === null) killEntry(entry);
  }
}

process.on("exit", killAllBackground);

export const bashOutputTool: ToolDefinition = {
  name: "bash_output",
  description: "Read new output from a background process started with bash run_in_background.",
  mutating: false,
  parameters: {
    type: "object",
    properties: { id: { type: "string", description: "Background process id (bg_N)" } },
    required: ["id"],
  },
  async execute(args) {
    const entry = processes.get(String(args.id ?? ""));
    if (!entry) return { ok: false, output: `Error: no background process "${String(args.id)}".` };
    const fresh = entry.output.slice(entry.readOffset);
    entry.readOffset = entry.output.length;
    const status = entry.exitCode === null ? "running" : `exited with code ${entry.exitCode}`;
    return { ok: true, output: `${fresh || "(no new output)"}\n[${entry.command.slice(0, 80)}: ${status}]` };
  },
};

export const bashKillTool: ToolDefinition = {
  name: "bash_kill",
  description: "Stop a background process started with bash run_in_background.",
  mutating: true,
  parameters: {
    type: "object",
    properties: { id: { type: "string", description: "Background process id (bg_N)" } },
    required: ["id"],
  },
  async execute(args) {
    const entry = processes.get(String(args.id ?? ""));
    if (!entry) return { ok: false, output: `Error: no background process "${String(args.id)}".` };
    if (entry.exitCode === null) killEntry(entry);
    return { ok: true, output: `Killed ${String(args.id)}.` };
  },
};
