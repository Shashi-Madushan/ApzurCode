import { existsSync, readFileSync } from "node:fs";
import { formatTokenCount } from "../context/token-counter.ts";
import type { Agent } from "../core/agent.ts";
import type { PermissionMode } from "../core/types.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ModelRouter } from "../providers/router.ts";
import { formatRouterStatus } from "../providers/status.ts";
import { initStarterAgentsMd, loadProjectMemory } from "../session/project-memory.ts";
import type { SessionStore } from "../session/store.ts";
import type { CheckpointManager } from "../tools/checkpoints.ts";
import type { PermissionEngine } from "../tools/permissions.ts";
import type { ChatBlock } from "./chat-model.ts";
import type { ProviderManagerState } from "./provider-modal.ts";
import { BUILTIN_SLASH_NAMES, SLASH_COMMANDS } from "./suggestions.ts";

export interface SlashHost {
  workspaceRoot: string;
  permissions: PermissionEngine;
  registry: ProviderRegistry;
  router: ModelRouter;
  customCommands: Map<string, string>;
  getAgent(): Agent;
  getStore(): SessionStore;
  getCheckpoints(): CheckpointManager;
  say(block: ChatBlock): void;
  render(): void;
  openModelPicker(): void;
  openTreePicker(): void;
  openSessionsManager(): void;
  openProvidersManager(submode?: ProviderManagerState["submode"]): void;
  forkSession(): void;
  clearSession(): void;
  onAgentsMdCreated(): void;
  startAidlc(request: string): void;
}

const MODES: PermissionMode[] = ["plan", "manual", "accept-edits", "auto"];

export function buildHelpText(customCommands: Map<string, string>): string {
  const width = Math.max(...SLASH_COMMANDS.map((c) => c.name.length)) + 2;
  const custom = Array.from(customCommands.keys()).filter((n) => !BUILTIN_SLASH_NAMES.has(`/${n}`));
  return [
    "Commands:",
    ...SLASH_COMMANDS.map((c) => `  ${c.name.padEnd(width)}${c.description}`),
    `Prompt commands (run as a turn): ${custom.map((n) => `/${n}`).join("  ") || "(none)"}. Add your own as .md files in .apzur/commands/.`,
    "Mentions: type @ to attach files and folders to your prompt.",
    "Keys: Enter send · Alt+Enter newline · Esc cancel the turn · Shift+Tab cycle mode · Ctrl+P model · Ctrl+O details · PgUp/PgDn or wheel scroll · Ctrl+C twice exit",
    "While a turn runs, type to steer it; slash commands that change the session wait until it ends.",
  ].join("\n");
}

function lastTurnNodeIds(store: SessionStore): string[] {
  const ids: string[] = [];
  for (const e of store.getAncestors().reverse()) {
    if (e.type === "assistant_message") ids.push(e.id);
    else if (e.type === "user_message" && String((e.payload as { content?: unknown })?.content ?? "").startsWith("<env ")) break;
  }
  return ids;
}

async function runRouterCommand(rest: string[], host: SlashHost): Promise<void> {
  const { router, registry } = host;
  const sub = rest[0] ?? "status";
  if (sub === "status") {
    host.say({ kind: "system", text: formatRouterStatus(router.status()) });
    return;
  }
  if (sub === "reset") {
    router.getLedger().clearCooldowns();
    host.say({ kind: "system", text: "Cleared all route cooldowns." });
    return;
  }
  if (sub === "pool") {
    const name = rest[1];
    if (!name) {
      host.say({ kind: "system", text: "Usage: /router pool <name> <provider/model>... | /router pool <name> clear" });
      return;
    }
    if (rest[2] === "clear") {
      host.say({ kind: "system", text: registry.removePool(name) ? `Removed pool "${name}".` : `No custom pool "${name}".` });
      return;
    }
    const refs = rest.slice(2).map((r) => {
      const i = r.indexOf("/");
      return i > 0 ? { providerId: r.slice(0, i), modelId: r.slice(i + 1) } : null;
    });
    if (refs.length === 0 || refs.some((r) => r === null)) {
      host.say({ kind: "system", text: "Give models as provider/model, in priority order." });
      return;
    }
    registry.setPool(name, refs as Array<{ providerId: string; modelId: string }>);
    host.say({ kind: "system", text: `Pool "${name}" set (${refs.length} models). Select it with /model → auto:${name}.` });
    return;
  }
  if (sub === "pools") {
    const custom = Object.entries(registry.getPools()).map(([n, refs]) => `auto:${n} = ${refs.map((r) => `${r.providerId}/${r.modelId}`).join(", ") || "(empty)"}`);
    host.say({ kind: "system", text: ["auto = best available, sticky", "auto:fast = fast/small models (subagents)", "auto:long = 200k+ context models", ...custom].join("\n") });
    return;
  }
  if (sub === "probe") {
    const wanted = rest[1];
    const models = new Map<string, { provider: string; model: string }>();
    for (const row of router.status()) {
      if (wanted && !row.id.startsWith(wanted)) continue;
      models.set(`${row.provider}/${row.model}`, { provider: row.provider, model: row.model });
    }
    if (models.size === 0) {
      host.say({ kind: "system", text: "No matching routes to probe." });
      return;
    }
    host.say({ kind: "system", text: `Probing tool support on ${models.size} model(s)...` });
    host.render();
    const results: string[] = [];
    for (const m of models.values()) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 30_000);
      try {
        results.push(`${m.provider}/${m.model}: ${await router.probeTools(m.provider, m.model, 0, ctl.signal)}`);
      } catch (err) {
        results.push(`${m.provider}/${m.model}: failed (${err instanceof Error ? err.message.slice(0, 80) : "error"})`);
      } finally {
        clearTimeout(timer);
      }
    }
    host.say({ kind: "system", text: results.join("\n") });
    return;
  }
  host.say({ kind: "system", text: "Usage: /router [status | pools | pool <name> <provider/model>... | probe [provider/model] | reset]" });
}

async function runProviderCommand(rest: string[], host: SlashHost): Promise<void> {
  const { registry } = host;
  const sub = rest[0] ?? "manage";
  if (sub === "manage") return host.openProvidersManager();
  if (sub === "add") return host.openProvidersManager({ kind: "add_preset", selectedIdx: 0 });
  if (sub === "list") {
    const lines = registry.getProviders().map((p) => {
      const ready = registry.isConfigured(p) ? "ready" : `needs ${p.apiKeyEnv ?? "key"}`;
      return `• ${p.id} (${p.name}) — ${p.baseUrl} [${ready}]`;
    });
    host.say({ kind: "system", text: `Configured Providers:\n${lines.join("\n")}` });
    return;
  }
  if (sub === "test") {
    host.say({ kind: "system", text: "Testing provider /v1/models discovery..." });
    host.render();
    const r = await registry.refreshModels(rest[1]);
    host.say({
      kind: "system",
      text: `Discovered ${r.updated} models.${r.errors.length ? `\nErrors: ${r.errors.join("\n")}` : ""}`,
    });
    return;
  }
  if (sub === "remove" && rest[1]) {
    const ok = registry.removeProvider(rest[1]);
    host.say({ kind: "system", text: ok ? `Removed provider "${rest[1]}".` : `Provider "${rest[1]}" not found.` });
    return;
  }
  host.say({ kind: "system", text: "Usage: /providers [manage | add | list | test [id] | remove <id>]" });
}

export async function runSlashCommand(raw: string, host: SlashHost): Promise<boolean> {
  const [cmd, ...rest] = raw.trim().split(/\s+/);
  const say = (text: string, kind: ChatBlock["kind"] = "system") => host.say({ kind, text });

  switch (cmd) {
    case "/exit":
    case "/quit":
      return true;
    case "/model":
      host.openModelPicker();
      return false;
    case "/tree":
      host.openTreePicker();
      return false;
    case "/resume":
    case "/sessions":
      host.openSessionsManager();
      return false;
    case "/providers":
    case "/provider":
      await runProviderCommand(rest, host);
      return false;
    case "/router":
      await runRouterCommand(rest, host);
      return false;
    case "/mode": {
      const target = rest[0] as PermissionMode | undefined;
      if (target && !MODES.includes(target)) {
        say(`Unknown mode "${target}". Use one of: ${MODES.join(", ")}.`, "error");
        return false;
      }
      if (target) host.permissions.setMode(target);
      else host.permissions.cycleMode();
      say(`Permission mode set to: ${host.permissions.getMode()}`);
      return false;
    }
    case "/compact":
      say(await host.getAgent().manualCompact(rest.join(" ") || undefined), "compaction");
      return false;
    case "/context": {
      const s = host.getAgent().getContextStats();
      say(
        `Context: ${formatTokenCount(s.tokens)} / ${formatTokenCount(s.contextWindow)} (effective ${formatTokenCount(s.effectiveWindow)}, ${Math.round(s.ratio * 100)}%, total session tokens: ${formatTokenCount(s.totalTokens)})`
      );
      return false;
    }
    case "/fork":
      host.forkSession();
      return false;
    case "/clear":
      host.clearSession();
      return false;
    case "/rewind": {
      const targets = rest[0] ? [rest[0]] : lastTurnNodeIds(host.getStore());
      if (targets.length === 0) {
        say("No assistant turn found to rewind.");
        return false;
      }
      const restored = new Set<string>();
      const deleted = new Set<string>();
      for (const id of targets) {
        const res = host.getCheckpoints().rewindNode(id);
        res.restored.forEach((f) => restored.add(f));
        res.deleted.forEach((f) => deleted.add(f));
      }
      for (const f of deleted) restored.delete(f);
      const what = rest[0] ? rest[0] : "the last turn";
      say(
        restored.size + deleted.size === 0
          ? `Nothing to rewind: ${what} changed no files.`
          : `Rewound ${what}: restored ${restored.size} file(s), deleted ${deleted.size} new file(s). The conversation is unchanged.`
      );
      return false;
    }
    case "/memory": {
      const mem = loadProjectMemory(host.workspaceRoot);
      const projectBody = existsSync(mem.autoMemoryPath) ? readFileSync(mem.autoMemoryPath, "utf8").slice(0, 1200) : "(empty)";
      const userBody = existsSync(mem.userMemoryPath) ? readFileSync(mem.userMemoryPath, "utf8").slice(0, 1200) : "(empty)";
      say(
        `Repo instructions: ${mem.repoInstructionsPath ?? "(none)"}\n` +
          `USER.md: ${mem.userMemoryPath}\n${userBody}\n` +
          `MEMORY.md: ${mem.autoMemoryPath}\n${projectBody}`
      );
      return false;
    }
    case "/init": {
      const res = initStarterAgentsMd(host.workspaceRoot);
      host.onAgentsMdCreated();
      host.getAgent().reloadProjectMemory();
      say(res.created ? `Created ${res.path}` : `${res.path} already exists.`);
      return false;
    }
    case "/agents": {
      const lines = host
        .getAgent()
        .getProfiles()
        .filter((p) => p.name !== "main")
        .map((p) => `${p.name.padEnd(14)} ${p.description}`);
      const custom = Array.from(host.customCommands.keys()).map((n) => `/${n}`).join(" ") || "(none)";
      say(`Subagent profiles (used by the task tool):\n${lines.join("\n")}\nCustom commands: ${custom}`);
      return false;
    }
    case "/aidlc":
      host.startAidlc(rest.join(" ").replace(/^resume$/i, "").trim());
      return false;
    case "/help":
      say(buildHelpText(host.customCommands));
      return false;
    default:
      say(`Unknown command "${cmd}". Type /help to see available commands.`, "error");
      return false;
  }
}
