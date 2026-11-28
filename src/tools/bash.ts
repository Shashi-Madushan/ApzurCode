import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { beginBashCheckpoint } from "./bash-checkpoint.ts";
import { startBackground } from "./background.ts";
import { resolveWorkspacePath } from "./path-guard.ts";
import { sandboxAvailable, toolCacheRoots, wrapInSandbox } from "./sandbox.ts";
import { scrubbedEnv } from "./shell-env.ts";
import type { ToolDefinition } from "./types.ts";

const CWD_SENTINEL = "__APZUR_CWD_SENTINEL__";

function truncateHeadTail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const headBytes = Math.floor(maxBytes * 0.25);
  const tailBytes = maxBytes - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = buf.subarray(buf.length - tailBytes).toString("utf8");
  return `${head}\n\n... [Truncated ${buf.length - maxBytes} bytes; showing head + tail] ...\n\n${tail}`;
}

export const bashTool: ToolDefinition = {
  name: "bash",
  description:
    "Execute a shell command in the persistent working directory. Captures stdout/stderr with head+tail truncation and exit code.",
  mutating: true,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute" },
      timeout_ms: { type: "integer", description: "Optional timeout in ms (default 120000)" },
      cwd: { type: "string", description: "Optional working directory override" },
      run_in_background: {
        type: "boolean",
        description: "Start a long-running process (dev server, watcher) and return an id for bash_output / bash_kill",
      },
    },
    required: ["command"],
  },
  async execute(args, ctx) {
    const command = String(args.command ?? "").trim();
    if (!command) return { ok: false, output: "Error: command is required." };

    const { bashDefaultTimeoutMs, bashMaxTimeoutMs } = ctx.config.limits.tools;
    const timeoutMs = Math.max(
      1000,
      Math.min(bashMaxTimeoutMs, Number(args.timeout_ms ?? bashDefaultTimeoutMs) || bashDefaultTimeoutMs)
    );
    const guardedCwd = resolveWorkspacePath(ctx, String(args.cwd ?? "."));
    if (!guardedCwd.ok) return { ok: false, output: guardedCwd.error };
    const runCwd = args.cwd ? guardedCwd.path : ctx.cwd;

    if (args.run_in_background) {
      const id = startBackground(command, runCwd);
      return { ok: true, output: `Started background process ${id}. Use bash_output with id "${id}" to read output, bash_kill to stop it.` };
    }

    const finishCheckpoint = beginBashCheckpoint(ctx);
    const wrapped = `${command}\n__apzur_exit=$?\nprintf "\\n${CWD_SENTINEL}%s\\n" "$PWD"\nexit $__apzur_exit`;

    return new Promise((resolvePromise) => {
      const inner = { command: "/bin/bash", args: ["-lc", wrapped] };
      const boxed =
        ctx.config.sandbox && sandboxAvailable()
          ? wrapInSandbox(inner, [ctx.workspaceRoot, ...ctx.config.allowedDirs, ...toolCacheRoots()])
          : null;
      const spec = boxed ?? inner;
      const child = spawn(spec.command, spec.args, {
        cwd: runCwd,
        env: scrubbedEnv(),
        detached: true,
      });

      let combined = "";
      let timedOut = false;
      let aborted = false;

      const terminateChild = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      const onData = (chunk: Buffer) => {
        const str = chunk.toString("utf8");
        combined += str;
        if (!str.includes(CWD_SENTINEL)) {
          ctx.onOutputDelta?.(str);
        }
      };

      child.stdout.on("data", onData);
      child.stderr.on("data", onData);

      child.on("close", (code) => {
        finishCheckpoint();
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);

        // Extract persistent cwd sentinel
        const sentinelIdx = combined.lastIndexOf(CWD_SENTINEL);
        if (sentinelIdx !== -1) {
          const after = combined.slice(sentinelIdx + CWD_SENTINEL.length).trim();
          const nextDir = after.split(/\r?\n/)[0]?.trim();
          if (nextDir && existsSync(nextDir) && !args.cwd && resolveWorkspacePath(ctx, nextDir).ok) {
            ctx.setCwd(nextDir);
          }
          combined = combined.slice(0, sentinelIdx).trimEnd();
        }

        const capped = truncateHeadTail(combined, ctx.config.bash.maxOutputBytes);
        if (aborted) {
          resolvePromise({ ok: false, output: `${capped}\n[Command cancelled by user]` });
          return;
        }
        if (timedOut) {
          resolvePromise({ ok: false, output: `${capped}\n[Command timed out after ${timeoutMs}ms]` });
          return;
        }
        const exitCode = code ?? 1;
        resolvePromise({
          ok: exitCode === 0,
          output: `${capped || "(no output)"}\n[exit code: ${exitCode}]`,
          metadata: { exitCode, cwd: ctx.cwd },
        });
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", onAbort);
        resolvePromise({ ok: false, output: `Error spawning shell: ${err.message}` });
      });
    });
  },
};
