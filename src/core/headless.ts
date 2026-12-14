import { onProblem, recentProblems } from "./problems.ts";
import { loadAgentConfig } from "../config/settings.ts";
import { connectMcpServers } from "../mcp/client.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { ModelRouter } from "../providers/router.ts";
import { SessionStore } from "../session/store.ts";
import { CheckpointManager } from "../tools/checkpoints.ts";
import { PermissionEngine } from "../tools/permissions.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { runAidlc, type AidlcResult, type AskInfo } from "../aidlc/driver.ts";
import { Agent } from "./agent.ts";
import { expandCustomCommand, loadCustomCommands } from "./custom-commands.ts";
import { EventBus } from "./events.ts";
import type { PermissionMode, ProviderModelRef } from "./types.ts";

const HEADLESS_DEFAULT_MAX_STEPS = 200;

export interface HeadlessPromptOptions {
  workspaceRoot: string;
  prompt: string;
  outputFormat: "text" | "json" | "stream-json";
  providerOverride?: string;
  modelOverride?: string;
  permissionModeOverride?: PermissionMode;
  sessionId?: string;
  continueLast?: boolean;
  allowRules?: string[];
  maxSteps?: number;
  aidlc?: boolean;
  autoApprove?: boolean;
}

export const AUTO_ANSWER =
  "Nobody is available to answer. For every open question choose the most reasonable option yourself, write it after its [Answer]: tag, and list each assumption in your output.";

export function autoReply(info?: AskInfo): string {
  return info?.type === "questions" ? AUTO_ANSWER : "approve";
}

export async function runHeadlessPrompt(params: HeadlessPromptOptions): Promise<number> {
  const config = loadAgentConfig(params.workspaceRoot);
  config.permissionMode = params.permissionModeOverride ?? "accept-edits";
  if (params.allowRules) config.permissions.allow.push(...params.allowRules);
  config.limits.agent.maxStepsPerTurn = params.maxSteps ?? (config.limits.agent.maxStepsPerTurn || HEADLESS_DEFAULT_MAX_STEPS);

  if (config.ignoredProjectSettings.length > 0) {
    process.stderr.write(`Warning: ignored project-level settings: ${config.ignoredProjectSettings.join(", ")}\n`);
  }
  for (const p of recentProblems()) process.stderr.write(`Warning [${p.scope}]: ${p.message}\n`);
  onProblem((p) => process.stderr.write(`Warning [${p.scope}]: ${p.message}\n`));
  SessionStore.pruneOlderThan(params.workspaceRoot, config.sessionRetentionDays);

  const events = new EventBus();
  let hadError = false;
  let textPrinted = false;
  let textBreak = false;
  let midLine = false;
  const endLine = () => {
    if (midLine) process.stdout.write("\n");
    midLine = false;
  };
  let cachedTokens = 0;
  let totalTokens = 0;
  const warnings: string[] = [];
  const toolLog: Array<{ name: string; ok: boolean; durationMs: number }> = [];

  events.subscribe((ev) => {
    if (ev.type === "error") hadError = true;
    if (ev.type === "warning") warnings.push(ev.message);
    if (ev.type === "usage") {
      totalTokens += ev.usage.promptTokens + ev.usage.completionTokens;
      cachedTokens += ev.usage.cachedTokens ?? 0;
    }
    if (ev.type === "tool_call_end") toolLog.push({ name: ev.toolCall.name, ok: ev.ok, durationMs: ev.durationMs });
    if (params.outputFormat === "stream-json") {
      process.stdout.write(JSON.stringify(ev) + "\n");
    } else if (params.outputFormat === "text") {
      if (ev.type === "text_delta") {
        process.stdout.write(textBreak ? `\n${ev.text}` : ev.text);
        textBreak = false;
        textPrinted = true;
        midLine = !ev.text.endsWith("\n");
      }
      if (ev.type === "error" || ev.type === "warning" || ev.type === "info" || ev.type === "failover") endLine();
      if ((ev.type === "tool_call_start" || ev.type === "info" || ev.type === "warning") && textPrinted) textBreak = true;
      if (ev.type === "error") process.stderr.write(`Error: ${ev.message}\n`);
      if (ev.type === "warning") process.stderr.write(`Warning: ${ev.message}\n`);
      if (ev.type === "info") process.stderr.write(`${ev.message}\n`);
      if (ev.type === "failover") process.stderr.write(`Switched from ${ev.from} to ${ev.to} (${ev.reason})\n`);
    }
  });

  const registry = new ProviderRegistry();
  const router = new ModelRouter(registry, events);
  const tools = new ToolRegistry();
  tools.unregister("ask_user");
  tools.unregister("exit_plan_mode");

  const mcp = await connectMcpServers(config.mcpServers, params.workspaceRoot);
  for (const t of mcp.tools) tools.register(t);
  for (const e of mcp.errors) process.stderr.write(`Warning [mcp]: server ${e}\n`);

  let sessionId = params.sessionId;
  if (!sessionId && params.continueLast) sessionId = SessionStore.listSessions(params.workspaceRoot)[0]?.sessionId;
  const store = new SessionStore(params.workspaceRoot, sessionId);
  const checkpoints = new CheckpointManager(store.sessionId);
  const permissions = new PermissionEngine(config);

  const primary = registry.getPrimaryRef();
  const ref: ProviderModelRef = {
    providerId: params.providerOverride ?? primary.providerId,
    modelId: params.modelOverride ?? primary.modelId,
  };

  const agent = new Agent({ config, events, registry, router, tools, permissions, store, checkpoints }, ref);
  const abort = () => agent.abort();
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);

  let result: { finalText: string; steps: number; aborted: boolean };
  let aidlcOutcome: AidlcResult | undefined;
  try {
    if (params.aidlc) {
      aidlcOutcome = await runAidlc(
        {
          root: params.workspaceRoot,
          auto: true,
          runStage: (prompt) => agent.runTurn(prompt),
          setWriteScope: (scope, bashReadOnly) => agent.setWriteScope(scope, bashReadOnly),
          ask: async (_question, info) => autoReply(info),
          say: (text) => process.stderr.write(`${text}\n`),
        },
        params.prompt
      );
      if (!aidlcOutcome.completed) hadError = true;
      result = { finalText: aidlcOutcome.completed ? "AI-DLC complete" : `AI-DLC stopped at ${aidlcOutcome.stoppedAt ?? "start"}`, steps: 0, aborted: false };
    } else {
      result = await agent.runTurn(expandCustomCommand(params.prompt, loadCustomCommands(params.workspaceRoot)) ?? params.prompt);
    }
  } catch (err) {
    hadError = true;
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    result = { finalText: "", steps: 0, aborted: false };
  } finally {
    for (const c of mcp.clients) c.stop();
    router.getLedger().flush();
  }

  if (params.outputFormat === "json") {
    process.stdout.write(
      JSON.stringify(
        { sessionId: store.sessionId, finalText: result.finalText, steps: result.steps, totalTokens, cachedTokens, tools: toolLog, routes: router.getTrace(), error: hadError, warnings, ...(aidlcOutcome ? { aidlc: aidlcOutcome } : {}) },
        null,
        2
      ) + "\n"
    );
  } else if (params.outputFormat === "text") {
    endLine();
  }
  if (result.aborted) return 130;
  return hadError ? 1 : 0;
}
