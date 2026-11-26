import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { loadAgentConfig } from "../config/settings.ts";
import { AgentLoop } from "../core/agent-loop.ts";
import { EventBus } from "../core/events.ts";
import type { PermissionMode, ProviderModelRef } from "../core/types.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { ModelRouter } from "../providers/router.ts";
import type { ModelSpec, ProviderConfig } from "../providers/types.ts";
import { initStarterAgentsMd, loadProjectMemory } from "../session/project-memory.ts";
import { SessionStore } from "../session/store.ts";
import { renderSessionTree } from "../session/tree.ts";
import { CheckpointManager } from "../tools/checkpoints.ts";
import { PermissionEngine } from "../tools/permissions.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { askLine, runFuzzyPicker } from "./interactive-picker.ts";
import { ANSI, formatTokenCount, renderStatusHeader, TerminalRenderer } from "./renderer.ts";

export interface ReplOptions {
  workspaceRoot: string;
  sessionId?: string;
  continueLast?: boolean;
  providerOverride?: string;
  modelOverride?: string;
  permissionModeOverride?: PermissionMode;
}

function resolveSession(workspaceRoot: string, opts: ReplOptions): SessionStore {
  if (opts.sessionId) {
    return new SessionStore(workspaceRoot, opts.sessionId);
  }
  if (opts.continueLast) {
    const existing = SessionStore.listSessions(workspaceRoot);
    if (existing[0]) {
      return new SessionStore(workspaceRoot, existing[0].sessionId);
    }
  }
  return new SessionStore(workspaceRoot);
}

export async function runInteractiveRepl(opts: ReplOptions): Promise<void> {
  const config = loadAgentConfig(opts.workspaceRoot);
  if (opts.permissionModeOverride) config.permissionMode = opts.permissionModeOverride;

  const events = new EventBus();
  const renderer = new TerminalRenderer();
  events.subscribe((ev) => renderer.handleEvent(ev));

  const registry = new ProviderRegistry();
  const router = new ModelRouter(registry, events);
  const tools = new ToolRegistry();
  let store = resolveSession(opts.workspaceRoot, opts);
  let checkpoints = new CheckpointManager(store.sessionId);

  const permissions = new PermissionEngine(config, async (req) => {
    console.log(`\n${ANSI.yellow}Permission required:${ANSI.reset} ${ANSI.bold}${req.summary}${ANSI.reset}`);
    const ans = (await askLine(`  [y] Allow once  [a] Always this session  [n] Deny > `)).trim().toLowerCase();
    if (ans === "a" || ans === "always") return "session";
    if (ans === "y" || ans === "yes") return "once";
    return "deny";
  });

  const initialRef: ProviderModelRef = {
    providerId: opts.providerOverride ?? registry.getPrimaryRef().providerId,
    modelId: opts.modelOverride ?? registry.getPrimaryRef().modelId,
  };

  let agent = new AgentLoop(
    { config, events, registry, router, tools, permissions, store, checkpoints },
    initialRef
  );

  const printBanner = () => {
    const stats = agent.getContextStats();
    const spec = registry.getModelSpec(agent.getActiveModelRef().providerId, agent.getActiveModelRef().modelId);
    renderStatusHeader({
      modelRef: agent.getActiveModelRef(),
      isFree: spec.isFreeTier,
      mode: permissions.getMode(),
      contextTokens: stats.tokens,
      contextWindow: stats.contextWindow,
      sessionId: store.sessionId,
    });
  };

  printBanner();
  console.log(`${ANSI.dim}Commands: /model  /provider  /compact  /context  /tree  /fork  /rewind  /mode  /init  /help  /exit${ANSI.reset}\n`);

  const handleModelPicker = async () => {
    const models = registry.listAllModels();
    const res = await runFuzzyPicker<ModelSpec>({
      title: "Select LLM Model (/model)",
      hint: "Type to filter · ↑/↓ move · Enter: Primary · c: Compaction · f: Favorite · r: Refresh /v1/models · Esc: Cancel",
      enableModelActions: true,
      items: models.map((m) => {
        const star = m.isFavorite ? "★ " : "  ";
        const cfg = registry.getProviderConfig(m.providerId);
        const ready = cfg && registry.isConfigured(cfg) ? "ready" : "needs key";
        const badges = [
          formatTokenCount(m.contextWindow),
          m.supportsTools ? "tools" : "no-tools",
          m.supportsReasoning ? "reason" : "",
          m.isLocal ? "local" : m.isFreeTier ? "free" : "",
          ready,
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          label: `${star}${m.providerId}/${m.id}`,
          detail: `[${badges}]`,
          searchText: `${m.providerId} ${m.id} ${m.displayName} ${badges}`,
          value: m,
        };
      }),
    });

    if (!res) return;
    const picked = res.item.value;
    if (res.action === "favorite") {
      const fav = registry.toggleFavorite(picked.providerId, picked.id);
      console.log(`${ANSI.cyan}${fav ? "Pinned" : "Unpinned"} favorite: ${picked.providerId}/${picked.id}${ANSI.reset}`);
      return;
    }
    if (res.action === "compaction") {
      registry.setCompactionRef({ providerId: picked.providerId, modelId: picked.id });
      console.log(`${ANSI.green}Compaction model set to ${picked.providerId}/${picked.id}${ANSI.reset}`);
      return;
    }
    if (res.action === "refresh") {
      console.log(`${ANSI.dim}Refreshing /v1/models from configured providers...${ANSI.reset}`);
      const r = await registry.refreshModels();
      console.log(`${ANSI.green}Discovered ${r.updated} models.${ANSI.reset}`);
      if (r.errors.length > 0) console.log(`${ANSI.yellow}Errors: ${r.errors.join("; ")}${ANSI.reset}`);
      return;
    }

    const nextRef = { providerId: picked.providerId, modelId: picked.id };
    registry.setPrimaryRef(nextRef);
    agent.setActiveModelRef(nextRef);
    console.log(`${ANSI.green}Active model switched to ${picked.providerId}/${picked.id}${ANSI.reset}`);
  };

  const handleProviderCommand = async (args: string[]) => {
    const sub = args[0] ?? "list";
    if (sub === "list") {
      console.log(`\n${ANSI.bold}Configured Providers:${ANSI.reset}`);
      for (const p of registry.getProviders()) {
        const ready = registry.isConfigured(p)
          ? `${ANSI.green}ready${ANSI.reset}`
          : `${ANSI.yellow}missing ${p.apiKeyEnv ?? "key"}${ANSI.reset}`;
        const tag = p.local ? "[local]" : p.freeTier ? "[free]" : "";
        console.log(`  • ${ANSI.bold}${p.id}${ANSI.reset} (${p.name}) ${tag} — ${p.baseUrl} [${ready}]`);
      }
      console.log("");
      return;
    }

    if (sub === "add") {
      const id = (await askLine("Provider ID (e.g. cerebras, together, custom-gw): ")).trim();
      if (!id) return;
      const name = (await askLine("Display Name: ")).trim() || id;
      const baseUrl = (await askLine("OpenAI-Compatible Base URL (e.g. https://api.example.com/v1): ")).trim();
      if (!baseUrl) return;
      const apiKeyEnv = (await askLine("Env var name for API key (optional, e.g. CEREBRAS_API_KEY): ")).trim() || undefined;
      const rawKey = (await askLine("Or paste API key to save locally (0600, leave blank to skip): ")).trim() || undefined;
      const freeAns = (await askLine("Is this a free-tier or local provider? [Y/n]: ")).trim().toLowerCase();

      const cfg: ProviderConfig = {
        id,
        name,
        type: "openai-compatible",
        baseUrl,
        apiKeyEnv,
        apiKeyRequired: Boolean(apiKeyEnv || rawKey),
        freeTier: freeAns !== "n",
        enabled: true,
        quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
      };
      registry.addOrUpdateProvider(cfg, rawKey);
      console.log(`${ANSI.green}Saved provider "${id}". Testing /models discovery...${ANSI.reset}`);
      const res = await registry.refreshModels(id);
      if (res.errors.length > 0) {
        console.log(`${ANSI.yellow}Saved, but /models check returned: ${res.errors.join("; ")}${ANSI.reset}`);
      } else {
        console.log(`${ANSI.green}Connected! Discovered ${res.updated} models from "${id}".${ANSI.reset}`);
      }
      return;
    }

    if (sub === "test") {
      const targetId = args[1];
      const res = await registry.refreshModels(targetId);
      console.log(`${ANSI.green}Discovered ${res.updated} models.${ANSI.reset}`);
      if (res.errors.length > 0) console.log(`${ANSI.yellow}Errors: ${res.errors.join("\n  ")}${ANSI.reset}`);
      return;
    }

    if (sub === "remove" && args[1]) {
      const ok = registry.removeProvider(args[1]);
      console.log(ok ? `${ANSI.green}Removed provider "${args[1]}".${ANSI.reset}` : `Provider "${args[1]}" not found.`);
      return;
    }

    console.log("Usage: /provider [list | add | test [id] | remove <id>]");
  };

  while (true) {
    const input = await askLine(`${ANSI.bold}${ANSI.cyan}>${ANSI.reset} `);
    const trimmed = input.trim();
    if (!trimmed) continue;

    if (trimmed === "/exit" || trimmed === "/quit") {
      console.log(`${ANSI.dim}Session saved: ${store.sessionId}${ANSI.reset}`);
      break;
    }

    if (trimmed.startsWith("/")) {
      const [cmd, ...rest] = trimmed.split(/\s+/);
      if (cmd === "/help") {
        console.log(`
  /model                 Open fuzzy model selector (primary, compaction, favorites, refresh)
  /provider [list|add|test|remove]  Manage OpenAI-compatible & free-tier providers
  /compact [focus]       Run structured context compaction now
  /context               Inspect token usage & effective context window
  /tree                  Browse & switch branches in the JSONL session tree
  /fork                  Fork current session into a new session file
  /resume                Pick and resume a previous session for this directory
  /rewind [nodeId]       Restore pre-edit file snapshots from a turn
  /mode [plan|manual|accept-edits|auto]  Switch or cycle permission mode
  /memory                Show loaded AGENTS.md and MEMORY.md paths & summary
  /init                  Create a starter AGENTS.md in this workspace
  /clear                 Start a fresh session
  /exit                  Exit forge
`);
        continue;
      }

      if (cmd === "/model") {
        await handleModelPicker();
        printBanner();
        continue;
      }
      if (cmd === "/provider") {
        await handleProviderCommand(rest);
        continue;
      }
      if (cmd === "/compact") {
        const msg = await agent.manualCompact(rest.join(" ") || undefined);
        console.log(`${ANSI.magenta}${msg}${ANSI.reset}`);
        continue;
      }
      if (cmd === "/context") {
        const stats = agent.getContextStats();
        console.log(
          `Context: ${formatTokenCount(stats.tokens)} / ${formatTokenCount(stats.contextWindow)} ` +
            `(effective: ${formatTokenCount(stats.effectiveWindow)}, ${Math.round(stats.ratio * 100)}%, ` +
            `session total: ${formatTokenCount(stats.totalTokens)})`
        );
        continue;
      }
      if (cmd === "/mode") {
        const target = rest[0] as PermissionMode | undefined;
        if (target && ["plan", "manual", "accept-edits", "auto"].includes(target)) {
          permissions.setMode(target);
        } else {
          permissions.cycleMode();
        }
        console.log(`${ANSI.yellow}Permission mode: ${permissions.getMode()}${ANSI.reset}`);
        continue;
      }
      if (cmd === "/tree") {
        const lines = renderSessionTree(store);
        const picked = await runFuzzyPicker({
          title: "Session Tree Navigator (/tree)",
          hint: "Select any node to jump HEAD there (non-destructive branching)",
          items: lines.map((l) => ({ label: l.label, searchText: l.label, value: l.nodeId })),
        });
        if (picked) {
          store.setLeafId(picked.item.value);
          console.log(`${ANSI.green}Switched session HEAD to node ${picked.item.value}${ANSI.reset}`);
        }
        continue;
      }
      if (cmd === "/fork") {
        store = store.forkToNewSession(opts.workspaceRoot);
        checkpoints = new CheckpointManager(store.sessionId);
        agent = new AgentLoop(
          { config, events, registry, router, tools, permissions, store, checkpoints },
          agent.getActiveModelRef()
        );
        console.log(`${ANSI.green}Forked into new session: ${store.sessionId}${ANSI.reset}`);
        continue;
      }
      if (cmd === "/resume") {
        const sessions = SessionStore.listSessions(opts.workspaceRoot);
        const picked = await runFuzzyPicker({
          title: "Resume Session (/resume)",
          items: sessions.map((s) => ({
            label: `${s.sessionId} (${s.entryCount} entries)`,
            detail: s.preview,
            searchText: `${s.sessionId} ${s.preview}`,
            value: s.sessionId,
          })),
        });
        if (picked) {
          store = new SessionStore(opts.workspaceRoot, picked.item.value);
          checkpoints = new CheckpointManager(store.sessionId);
          agent = new AgentLoop(
            { config, events, registry, router, tools, permissions, store, checkpoints },
            agent.getActiveModelRef()
          );
          printBanner();
        }
        continue;
      }
      if (cmd === "/rewind") {
        const targetNode = rest[0] ?? store.getAncestors().reverse().find((e) => e.type === "assistant_message")?.id;
        if (!targetNode) {
          console.log("No assistant turn found to rewind.");
          continue;
        }
        const res = checkpoints.rewindNode(targetNode);
        console.log(
          `${ANSI.green}Rewound node ${targetNode}: restored ${res.restored.length} file(s), deleted ${res.deleted.length} new file(s).${ANSI.reset}`
        );
        continue;
      }
      if (cmd === "/memory") {
        const mem = loadProjectMemory(opts.workspaceRoot);
        console.log(`Repo Instructions: ${mem.repoInstructionsPath ?? "(none)"}`);
        console.log(`Auto Memory:       ${mem.autoMemoryPath}`);
        if (existsSync(mem.autoMemoryPath)) {
          console.log(`\n${readFileSync(mem.autoMemoryPath, "utf8").slice(0, 1500)}`);
        }
        continue;
      }
      if (cmd === "/init") {
        const res = initStarterAgentsMd(opts.workspaceRoot);
        agent.reloadProjectMemory();
        console.log(res.created ? `${ANSI.green}Created ${res.path}${ANSI.reset}` : `${res.path} already exists.`);
        continue;
      }
      if (cmd === "/clear") {
        store = new SessionStore(opts.workspaceRoot);
        checkpoints = new CheckpointManager(store.sessionId);
        agent = new AgentLoop(
          { config, events, registry, router, tools, permissions, store, checkpoints },
          agent.getActiveModelRef()
        );
        printBanner();
        continue;
      }

      console.log(`${ANSI.yellow}Unknown command "${cmd}". Type /help for available commands.${ANSI.reset}`);
      continue;
    }

    try {
      await agent.runTurn(trimmed);
    } catch (err) {
      console.log(`\n${ANSI.red}✗ ${(err as Error).message}${ANSI.reset}`);
    }
  }
}

export async function runHeadlessPrompt(params: {
  workspaceRoot: string;
  prompt: string;
  outputFormat: "text" | "json" | "stream-json";
  providerOverride?: string;
  modelOverride?: string;
  permissionModeOverride?: PermissionMode;
}): Promise<number> {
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
