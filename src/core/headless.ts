import { loadAgentConfig } from "../config/settings.ts";
import { connectMcpServers } from "../mcp/client.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { ModelRouter } from "../providers/router.ts";
import { SessionStore } from "../session/store.ts";
import { CheckpointManager } from "../tools/checkpoints.ts";
import { PermissionEngine } from "../tools/permissions.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { Agent } from "./agent.ts";
import { EventBus } from "./events.ts";
import type { PermissionMode, ProviderModelRef } from "./types.ts";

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
}

export async function runHeadlessPrompt(params: HeadlessPromptOptions): Promise<number> {
  const config = loadAgentConfig(params.workspaceRoot);
  config.permissionMode = params.permissionModeOverride ?? "accept-edits";
  if (params.allowRules) config.permissions.allow.push(...params.allowRules);
  if (params.maxSteps) config.limits.agent.maxStepsPerTurn = params.maxSteps;

  if (config.ignoredProjectSettings.length > 0) {
    process.stderr.write(`Warning: ignored project-level settings: ${config.ignoredProjectSettings.join(", ")}\n`);
  }
  SessionStore.pruneOlderThan(params.workspaceRoot, config.sessionRetentionDays);

  const events = new EventBus();
  let hadError = false;
  let cachedTokens = 0;
  let totalTokens = 0;
  const toolLog: Array<{ name: string; ok: boolean; durationMs: number }> = [];

  events.subscribe((ev) => {
    if (ev.type === "error") hadError = true;
    if (ev.type === "usage") {
      totalTokens += ev.usage.promptTokens + ev.usage.completionTokens;
      cachedTokens += ev.usage.cachedTokens ?? 0;
    }
    if (ev.type === "tool_call_end") toolLog.push({ name: ev.toolCall.name, ok: ev.ok, durationMs: ev.durationMs });
    if (params.outputFormat === "stream-json") {
      process.stdout.write(JSON.stringify(ev) + "\n");
    } else if (params.outputFormat === "text") {
      if (ev.type === "text_delta") process.stdout.write(ev.text);
      if (ev.type === "error") process.stderr.write(`Error: ${ev.message}\n`);
      if (ev.type === "warning") process.stderr.write(`Warning: ${ev.message}\n`);
    }
  });

  const registry = new ProviderRegistry();
  const router = new ModelRouter(registry, events);
  const tools = new ToolRegistry();
  tools.unregister("ask_user");
  tools.unregister("exit_plan_mode");

  const mcp = await connectMcpServers(config.mcpServers, params.workspaceRoot);
  for (const t of mcp.tools) tools.register(t);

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
  try {
    result = await agent.runTurn(params.prompt);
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
        { sessionId: store.sessionId, finalText: result.finalText, steps: result.steps, totalTokens, cachedTokens, tools: toolLog, routes: router.getTrace(), error: hadError },
        null,
        2
      ) + "\n"
    );
  } else if (params.outputFormat === "text") {
    process.stdout.write("\n");
  }
  if (result.aborted) return 130;
  return hadError ? 1 : 0;
}
