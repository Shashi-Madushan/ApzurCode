import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import { Agent } from "../../src/core/agent.ts";
import { EventBus } from "../../src/core/events.ts";
import type { AgentConfig, ChatMessage } from "../../src/core/types.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import type { ModelSpec } from "../../src/providers/types.ts";
import { ModelRouter } from "../../src/providers/router.ts";
import { SessionStore } from "../../src/session/store.ts";
import { CheckpointManager } from "../../src/tools/checkpoints.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

export interface RecordedRequest {
  path: string;
  messages: ChatMessage[];
  tools: Array<{ function: { name: string } }>;
  system: string;
}

export interface ScriptedReply {
  text?: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> | string }>;
  finish?: string;
  usage?: { prompt: number; completion: number };
  delayMs?: number;
}

export type Script = (req: RecordedRequest, index: number) => ScriptedReply | { status: number; body?: unknown };

const enc = new TextEncoder();

function sse(reply: ScriptedReply): string {
  const out: string[] = [];
  const send = (obj: unknown) => out.push(`data: ${JSON.stringify(obj)}\n\n`);
  if (reply.text) send({ choices: [{ delta: { content: reply.text } }] });
  (reply.toolCalls ?? []).forEach((tc, i) => {
    const args = typeof tc.args === "string" ? tc.args : JSON.stringify(tc.args);
    send({ choices: [{ delta: { tool_calls: [{ index: i, id: `call_${i}_${Math.random().toString(36).slice(2, 7)}`, function: { name: tc.name, arguments: args } }] } }] });
  });
  send({ choices: [{ delta: {}, finish_reason: reply.finish ?? (reply.toolCalls?.length ? "tool_calls" : "stop") }] });
  if (reply.usage) send({ usage: { prompt_tokens: reply.usage.prompt, completion_tokens: reply.usage.completion } });
  out.push("data: [DONE]\n\n");
  return out.join("");
}

export interface FakeProvider {
  url: string;
  requests: RecordedRequest[];
  stop(): void;
}

/** A real HTTP server speaking the OpenAI streaming chat-completions protocol, driven by a script. */
export function startFakeProvider(script: Script): FakeProvider {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    // On all interfaces, the port could be one that another program already holds on 127.0.0.1.
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("{}", { status: 404 });
      const body = (await req.json()) as { messages: ChatMessage[]; tools?: RecordedRequest["tools"] };
      const system = body.messages.find((m) => m.role === "system")?.content ?? "";
      const rec: RecordedRequest = { path: url.pathname, messages: body.messages, tools: body.tools ?? [], system: String(system) };
      const index = requests.push(rec) - 1;
      const reply = script(rec, index);
      if ("status" in reply) {
        return new Response(JSON.stringify(reply.body ?? { error: "scripted" }), {
          status: reply.status,
          headers: { "Content-Type": "application/json", "Retry-After": "60" },
        });
      }
      if (reply.delayMs) await Bun.sleep(reply.delayMs);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(sse(reply)));
            c.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } }
      );
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => void server.stop(true) };
}

export interface World {
  agent: Agent;
  workspace: string;
  config: AgentConfig;
  events: EventBus;
  registry: ProviderRegistry;
  store: SessionStore;
  provider: FakeProvider;
  eventLog: string[];
  cleanup(): void;
}

export interface WorldOptions {
  script: Script;
  extraProviders?: Array<{ id: string; script: Script }>;
  contextWindow?: number;
  configure?: (config: AgentConfig) => void;
}

const saved = { apzur: process.env.APZUR_HOME, forge: process.env.FORGE_HOME };

export function createWorld(opts: WorldOptions): World {
  const workspace = mkdtempSync(join(tmpdir(), "apzur-it-"));
  process.env.APZUR_HOME = join(workspace, ".home");
  const provider = startFakeProvider(opts.script);
  const extra = (opts.extraProviders ?? []).map((p) => ({ id: p.id, server: startFakeProvider(p.script) }));

  const config = createDefaultConfig(workspace);
  opts.configure?.(config);
  const events = new EventBus();
  const eventLog: string[] = [];
  events.subscribe((e) => eventLog.push(e.type));

  const registry = new ProviderRegistry();
  for (const p of [{ id: "fake", url: provider.url }, ...extra.map((e) => ({ id: e.id, url: e.server.url }))]) {
    registry.addOrUpdateProvider({ id: p.id, name: p.id, type: "openai-compatible", baseUrl: p.url, apiKeyRequired: false, enabled: true });
  }
  registry.setFallbackChain([
    { providerId: "fake", modelId: "m" },
    ...extra.map((e) => ({ providerId: e.id, modelId: "m" })),
  ]);
  if (opts.contextWindow) {
    const spec: ModelSpec = {
      id: "m",
      providerId: "fake",
      displayName: "m",
      contextWindow: opts.contextWindow,
      maxOutputTokens: 1024,
      supportsTools: true,
      supportsReasoning: false,
      supportsVision: false,
      isFreeTier: true,
      tools: "native",
    };
    (registry as unknown as { data: { cachedModels: Record<string, ModelSpec[]> } }).data.cachedModels.fake = [spec];
  }

  const router = new ModelRouter(registry, events);
  const tools = new ToolRegistry();
  const store = new SessionStore(workspace);
  const checkpoints = new CheckpointManager(store.sessionId);
  const permissions = new PermissionEngine(config);
  const agent = new Agent({ config, events, registry, router, tools, permissions, store, checkpoints }, { providerId: "fake", modelId: "m" });

  return {
    agent,
    workspace,
    config,
    events,
    registry,
    store,
    provider,
    eventLog,
    cleanup() {
      provider.stop();
      extra.forEach((e) => e.server.stop());
      if (saved.apzur === undefined) delete process.env.APZUR_HOME;
      else process.env.APZUR_HOME = saved.apzur;
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

export const lastToolResult = (req: RecordedRequest): string => {
  const tool = [...req.messages].reverse().find((m) => m.role === "tool");
  return tool ? String(tool.content) : "";
};
