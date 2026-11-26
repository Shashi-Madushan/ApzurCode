import { loadAgentConfig } from "../config/settings.ts";
import { AgentLoop } from "./agent-loop.ts";
import { EventBus } from "./events.ts";
import type { PermissionMode, ProviderModelRef } from "./types.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { ModelRouter } from "../providers/router.ts";
import { SessionStore } from "../session/store.ts";
import { CheckpointManager } from "../tools/checkpoints.ts";
import { PermissionEngine } from "../tools/permissions.ts";
import { ToolRegistry } from "../tools/registry.ts";

export interface HeadlessPromptOptions {
  workspaceRoot: string;
  prompt: string;
  outputFormat: "text" | "json" | "stream-json";
  providerOverride?: string;
  modelOverride?: string;
  permissionModeOverride?: PermissionMode;
}

export async function runHeadlessPrompt(params: HeadlessPromptOptions): Promise<number> {
  const config = loadAgentConfig(params.workspaceRoot);
  config.permissionMode = params.permissionModeOverride ?? "accept-edits";

  const events = new EventBus();
  if (params.outputFormat === "stream-json") {
    events.subscribe((ev) => {
      process.stdout.write(JSON.stringify(ev) + "\n");
    });
  } else if (params.outputFormat === "text") {
    events.subscribe((ev) => {
      if (ev.type === "text_delta") process.stdout.write(ev.text);
      if (ev.type === "error") process.stderr.write(`Error: ${ev.message}\n`);
    });
  }

  const registry = new ProviderRegistry();
  const router = new ModelRouter(registry, events);
  const tools = new ToolRegistry();
  const store = new SessionStore(params.workspaceRoot);
  const checkpoints = new CheckpointManager(store.sessionId);
  const permissions = new PermissionEngine(config);

  const ref: ProviderModelRef = {
    providerId: params.providerOverride ?? registry.getPrimaryRef().providerId,
    modelId: params.modelOverride ?? registry.getPrimaryRef().modelId,
  };

  const agent = new AgentLoop({ config, events, registry, router, tools, permissions, store, checkpoints }, ref);
  const result = await agent.runTurn(params.prompt);

  if (params.outputFormat === "json") {
    process.stdout.write(
      JSON.stringify({ sessionId: store.sessionId, finalText: result.finalText, steps: result.steps }, null, 2) + "\n"
    );
  } else if (params.outputFormat === "text") {
    process.stdout.write("\n");
  }
  return result.aborted ? 130 : 0;
}
