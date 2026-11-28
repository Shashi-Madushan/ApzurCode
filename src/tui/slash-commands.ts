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

export const HELP_TEXT = [
  "Shortcuts: Esc (cancel stream) · Shift+Tab (cycle mode) · Ctrl+P (/model) · Ctrl+O (toggle thinking/tool details) · PgUp/PgDn or Wheel (scroll; moves the list in / and @ popups) · Click (choose in panels, fill suggestions) · Alt+Enter (newline)",
  "Mentions: Type @ anywhere to fuzzy-search files & folders in your current directory and attach them directly to your prompt.",
  "Commands: /model  /provider  /router  /mode  /compact  /context  /tree  /fork  /resume  /rewind  /memory  /init  /agents  /aidlc  /clear  /exit",
].join("\n");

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
  host.say({ kind: "system", text: "Usage: /provider [list | add | test [id] | remove <id>]" });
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
      host.openProvidersManager();
      return false;
    case "/provider":
      await runProviderCommand(rest, host);
      return false;
    case "/router":
      await runRouterCommand(rest, host);
      return false;
    case "/mode": {
      const target = rest[0] as PermissionMode | undefined;
      if (target && MODES.includes(target)) host.permissions.setMode(target);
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
      const store = host.getStore();
      const target = rest[0] ?? store.getAncestors().reverse().find((e) => e.type === "assistant_message")?.id;
      if (!target) {
        say("No assistant turn found to rewind.");
        return false;
      }
      const res = host.getCheckpoints().rewindNode(target);
      say(`Rewound ${target}: restored ${res.restored.length} file(s), deleted ${res.deleted.length} new file(s).`);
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
      say(HELP_TEXT);
      return false;
    default:
      say(`Unknown command "${cmd}". Type /help to see available commands.`, "error");
      return false;
  }
}
