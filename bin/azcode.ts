#!/usr/bin/env bun
import { resolve } from "node:path";
import { BRAND } from "../src/config/branding.ts";
import { runHeadlessPrompt } from "../src/core/headless.ts";
import type { PermissionMode } from "../src/core/types.ts";
import { EventBus } from "../src/core/events.ts";
import { ProviderRegistry } from "../src/providers/registry.ts";
import { ModelRouter } from "../src/providers/router.ts";
import { formatRouterStatus } from "../src/providers/status.ts";
import { SessionStore } from "../src/session/store.ts";
import { runTuiApp } from "../src/tui/app.ts";

const PERMISSION_MODES: PermissionMode[] = ["plan", "manual", "accept-edits", "auto"];

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const VALUE_OPTIONS = ["--output-format", "--session", "--provider", "-m", "--model", "--permission-mode", "--allow", "--max-steps"];

function usageError(message: string): never {
  console.error(message);
  process.exit(2);
}

function printHelp(): void {
  console.log(`${BRAND.displayName} v${BRAND.version} by ${BRAND.company} — Local-first multi-provider CLI coding agent

Usage:
  ${BRAND.commandName} [options]
  ${BRAND.commandName} -p "<prompt>" [--output-format text|json|stream-json]
  ${BRAND.commandName} providers [list|refresh]

Options:
  -p, --prompt <text>           Run a single non-interactive prompt
  --output-format <fmt>         Output format for -p: text | json | stream-json (default: text)
  -c, --continue                Resume the most recent session for this directory
  --session <id>                Resume a specific session ID
  --provider <id>               Override LLM provider (e.g. gemini, groq, openrouter, ollama)
  -m, --model <id>              Override model ID
  --permission-mode <mode>      plan | manual | accept-edits | auto
  --allow <rule>                Extra allow rule for -p mode, e.g. "bash(npm test*)" (repeatable)
  --max-steps <n>               Step limit for -p mode (default 200, 0 = no limit)
  (-p reads the prompt from stdin when piped and no text is given)
  -v, --version                 Print version
  --aidlc                       With -p: run the AI-DLC workflow on the prompt (needs --auto-approve)
  --auto-approve                Answer AI-DLC questions and approve every gate automatically (logged in the audit)
  -h, --help                    Show help
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const workspaceRoot = resolve(process.cwd());

  if (argv[0] === "router") {
    const registry = new ProviderRegistry();
    const router = new ModelRouter(registry, new EventBus());
    if (argv[1] === "probe") {
      const wanted = argv[2];
      const models = new Map<string, { provider: string; model: string }>();
      for (const row of router.status()) {
        if (wanted && !row.id.startsWith(wanted)) continue;
        models.set(`${row.provider}/${row.model}`, { provider: row.provider, model: row.model });
      }
      for (const m of models.values()) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 30_000);
        try {
          console.log(`${m.provider}/${m.model}: ${await router.probeTools(m.provider, m.model, 0, ctl.signal)}`);
        } catch (err) {
          console.log(`${m.provider}/${m.model}: failed (${err instanceof Error ? err.message.slice(0, 80) : "error"})`);
        } finally {
          clearTimeout(timer);
        }
      }
      router.getLedger().flush();
      return;
    }
    if (argv[1] === "reset") {
      router.getLedger().clearCooldowns();
      router.getLedger().flush();
      console.log("Cleared route cooldowns.");
      return;
    }
    console.log(formatRouterStatus(router.status()));
    return;
  }

  if (argv[0] === "providers") {
    const registry = new ProviderRegistry();
    if (argv[1] === "refresh") {
      const res = await registry.refreshModels(argv[2]);
      console.log(`Discovered ${res.updated} models.`);
      if (res.errors.length > 0) console.error(res.errors.join("\n"));
      return;
    }
    for (const p of registry.getProviders()) {
      const keys = registry.getKeyCount(p);
      const status = registry.isConfigured(p) ? (p.apiKeyRequired ? `ready, ${keys} key${keys === 1 ? "" : "s"}` : "ready") : `needs ${p.apiKeyEnv ?? "key"}`;
      console.log(`${p.id.padEnd(14)} ${p.baseUrl.padEnd(55)} [${status}]${p.signupUrl && !registry.isConfigured(p) ? `  ${p.signupUrl}` : ""}`);
    }
    return;
  }

  let prompt: string | undefined;
  let promptRequested = false;
  let outputFormat: "text" | "json" | "stream-json" = "text";
  let continueLast = false;
  let sessionId: string | undefined;
  let providerOverride: string | undefined;
  let modelOverride: string | undefined;
  let permissionModeOverride: PermissionMode | undefined;
  const allowRules: string[] = [];
  let maxSteps: number | undefined;
  let aidlc = false;
  let autoApprove = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-v" || arg === "--version") {
      console.log(`${BRAND.commandName} v${BRAND.version}`);
      return;
    }
    if (arg === "-h" || arg === "--help") {
      printHelp();
      return;
    }
    if (arg === "-p" || arg === "--prompt") {
      promptRequested = true;
      if (argv[i + 1] && !argv[i + 1]!.startsWith("--")) prompt = argv[++i];
    } else if (arg === "--output-format" && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== "text" && val !== "json" && val !== "stream-json") usageError(`Invalid --output-format "${val}". Use: text | json | stream-json`);
      outputFormat = val;
    } else if (arg === "-c" || arg === "--continue") {
      continueLast = true;
    } else if (arg === "--session" && argv[i + 1]) {
      sessionId = argv[++i];
    } else if (arg === "--provider" && argv[i + 1]) {
      providerOverride = argv[++i];
    } else if ((arg === "-m" || arg === "--model") && argv[i + 1]) {
      modelOverride = argv[++i];
    } else if (arg === "--permission-mode" && argv[i + 1]) {
      const mode = argv[++i]!;
      if (!PERMISSION_MODES.includes(mode as PermissionMode)) {
        console.error(`Invalid --permission-mode "${mode}". Use: ${PERMISSION_MODES.join(" | ")}`);
        process.exit(2);
      }
      permissionModeOverride = mode as PermissionMode;
    } else if (arg === "--aidlc") {
      aidlc = true;
    } else if (arg === "--auto-approve") {
      autoApprove = true;
    } else if (arg === "--allow" && argv[i + 1]) {
      allowRules.push(argv[++i]!);
    } else if (arg === "--max-steps" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) usageError(`Invalid --max-steps "${argv[i]}". Give a whole number (0 means no limit).`);
      maxSteps = n;
    } else if (VALUE_OPTIONS.includes(arg)) {
      usageError(`Option ${arg} needs a value.`);
    } else if (arg.startsWith("-")) {
      usageError(`Unknown option "${arg}". Run ${BRAND.commandName} --help to see the options.`);
    } else {
      usageError(`Unexpected argument "${arg}". To run a prompt, use: ${BRAND.commandName} -p "${arg}"`);
    }
  }

  if (promptRequested && !process.stdin.isTTY) {
    const piped = (await readStdin()).trim();
    if (piped) prompt = prompt ? `${prompt}\n\n${piped}` : piped;
  }

  if (promptRequested && !prompt) {
    console.error("No prompt given. Pass -p \"<prompt>\" or pipe text on stdin.");
    process.exit(2);
  }

  if (aidlc && !prompt) {
    console.error("--aidlc needs a prompt: pass -p \"<request>\".");
    process.exit(2);
  }
  if (aidlc && !autoApprove) {
    console.error("--aidlc in headless mode needs --auto-approve, because nobody can answer questions or approve gates.");
    process.exit(2);
  }

  if (sessionId && !SessionStore.listSessions(workspaceRoot).some((s) => s.sessionId === sessionId)) {
    usageError(`No session "${sessionId}" in this folder. Use -c to resume the latest one, or /sessions in the TUI to see them all.`);
  }

  if (prompt) {
    const code = await runHeadlessPrompt({
      workspaceRoot,
      prompt,
      outputFormat,
      providerOverride,
      modelOverride,
      permissionModeOverride,
      sessionId,
      continueLast,
      allowRules,
      maxSteps,
      aidlc,
      autoApprove,
    });
    process.exit(code);
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(`Interactive TUI requires a TTY. For scripts/pipes, use: ${BRAND.commandName} -p "<prompt>"`);
    process.exit(1);
  }

  await runTuiApp({
    workspaceRoot,
    sessionId,
    continueLast,
    providerOverride,
    modelOverride,
    permissionModeOverride,
  });
  // A child process or open request must not keep the closed app alive.
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
