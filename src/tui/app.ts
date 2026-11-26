import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { BRAND } from "../config/branding.ts";
import { loadAgentConfig } from "../config/settings.ts";
import { AgentLoop } from "../core/agent-loop.ts";
import { EventBus, type AgentEvent } from "../core/events.ts";
import type { PermissionMode, ProviderModelRef } from "../core/types.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { ModelRouter } from "../providers/router.ts";
import type { ModelSpec, ProviderConfig } from "../providers/types.ts";
import { initStarterAgentsMd, loadProjectMemory } from "../session/project-memory.ts";
import { SessionStore, type SessionSummary } from "../session/store.ts";
import { reconstructActiveMessages, renderSessionTree } from "../session/tree.ts";
import { CheckpointManager } from "../tools/checkpoints.ts";
import { PermissionEngine, type PermissionRequest } from "../tools/permissions.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { formatTokenCount } from "../context/token-counter.ts";
import { renderTopHeader } from "./header.ts";
import { parseRawInput, type KeyEvent } from "./keyparser.ts";
import { compositeOverlay, type OverlayBox } from "./modals.ts";
import { padRightVisible, STYLE, TerminalScreen, truncateVisible, visibleWidth, wrapLine } from "./screen.ts";
import {
  expandFileMentions,
  getSuggestionsForInput,
  WorkspacePathIndex,
  type SuggestionItem,
} from "./suggestions.ts";

export interface TuiOptions {
  workspaceRoot: string;
  sessionId?: string;
  continueLast?: boolean;
  providerOverride?: string;
  modelOverride?: string;
  permissionModeOverride?: PermissionMode;
}

interface ChatBlock {
  kind: "user" | "assistant" | "tool" | "system" | "compaction" | "error";
  title?: string;
  text: string;
  thinking?: string;
  diff?: string;
  ok?: boolean;
  durationMs?: number;
  running?: boolean;
  toolCallId?: string;
}

type ActiveModal =
  | {
      kind: "picker";
      title: string;
      subtitle: string;
      footer: string;
      query: string;
      selectedIdx: number;
      enableModelActions?: boolean;
      items: Array<{ label: string; detail: string; searchText: string; value: unknown }>;
      onAction: (value: unknown, action: "select" | "favorite" | "compaction" | "refresh") => void | Promise<void>;
    }
  | {
      kind: "permission";
      req: PermissionRequest;
      selectedIdx: number;
      resolve: (ans: "once" | "session" | "deny") => void;
    }
  | {
      kind: "provider_add";
      step: number;
      fields: Array<{ key: string; label: string; placeholder: string; value: string; mask?: boolean }>;
    }
  | {
      kind: "sessions";
      sessions: SessionSummary[];
      query: string;
      selectedIdx: number;
      markedIds: Set<string>;
      confirmDelete: boolean;
    };

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function shortenPath(p: string): string {
  const home = homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function getGitBranchSafe(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 800,
    }).trim();
  } catch {
    return "";
  }
}

function highlightMentions(text: string): string {
  return text.replace(/(^|\s)(@[^\s]+)/g, `$1${STYLE.cyan}${STYLE.bold}$2${STYLE.reset}`);
}

function styleMarkdownLine(line: string, inCodeBlock: boolean): string {
  if (inCodeBlock) {
    return `${STYLE.bgDark}${STYLE.white}  ${line}${STYLE.reset}`;
  }
  if (line.startsWith("### ")) return `${STYLE.bold}${STYLE.cyan}${line.slice(4)}${STYLE.reset}`;
  if (line.startsWith("## ")) return `${STYLE.bold}${STYLE.cyan}${line.slice(3)}${STYLE.reset}`;
  if (line.startsWith("# ")) return `${STYLE.bold}${STYLE.magenta}${line.slice(2)}${STYLE.reset}`;
  return line
    .replace(/\*\*([^*]+)\*\*/g, `${STYLE.bold}$1${STYLE.reset}`)
    .replace(/`([^`]+)`/g, `${STYLE.cyan}$1${STYLE.reset}`);
}

export async function runTuiApp(opts: TuiOptions): Promise<void> {
  const config = loadAgentConfig(opts.workspaceRoot);
  if (opts.permissionModeOverride) config.permissionMode = opts.permissionModeOverride;

  const screen = new TerminalScreen();
  const events = new EventBus();
  const registry = new ProviderRegistry();
  const router = new ModelRouter(registry, events);
  const tools = new ToolRegistry();
  const pathIndex = new WorkspacePathIndex();

  const resolveInitialSession = (): SessionStore => {
    if (opts.sessionId) return new SessionStore(opts.workspaceRoot, opts.sessionId);
    if (opts.continueLast) {
      const existing = SessionStore.listSessions(opts.workspaceRoot);
      if (existing[0]) return new SessionStore(opts.workspaceRoot, existing[0].sessionId);
    }
    return new SessionStore(opts.workspaceRoot);
  };

  let store = resolveInitialSession();
  let checkpoints = new CheckpointManager(store.sessionId);

  let activeModal: ActiveModal | null = null;
  let blocks: ChatBlock[] = [
    {
      kind: "system",
      text: BRAND.welcomeMessage,
    },
  ];
  let input = "";
  let cursorPos = 0;
  let promptHistory: string[] = [];
  let historyIdx = -1;
  let suggestions: SuggestionItem[] = [];
  let suggestionIdx = 0;
  let scrollOffset = 0; // 0 = pinned to bottom
  let showDetails = false; // Ctrl+O toggles thinking & verbose tool output
  let isStreaming = false;
  let spinnerIdx = 0;
  let gitBranch = getGitBranchSafe(opts.workspaceRoot);
  let lastCwdForBranch = opts.workspaceRoot;
  let hasAgentsMd = Boolean(loadProjectMemory(opts.workspaceRoot).repoInstructionsPath);

  let renderScheduled = false;
  const scheduleRender = () => {
    if (renderScheduled) return;
    renderScheduled = true;
    setTimeout(() => {
      renderScheduled = false;
      renderFrame();
    }, 16);
  };

  const permissions = new PermissionEngine(config, (req) => {
    return new Promise((resolve) => {
      activeModal = { kind: "permission", req, selectedIdx: 0, resolve };
      scheduleRender();
    });
  });

  const initialRef: ProviderModelRef = {
    providerId: opts.providerOverride ?? registry.getPrimaryRef().providerId,
    modelId: opts.modelOverride ?? registry.getPrimaryRef().modelId,
  };

  let agent = new AgentLoop(
    { config, events, registry, router, tools, permissions, store, checkpoints },
    initialRef
  );

  // Subscribe to AgentLoop events
  events.subscribe((ev: AgentEvent) => {
    switch (ev.type) {
      case "turn_start":
        isStreaming = true;
        blocks.push({ kind: "assistant", text: "", thinking: "", running: true });
        scrollOffset = 0;
        break;
      case "thinking_delta": {
        const last = blocks[blocks.length - 1];
        if (last && last.kind === "assistant") {
          last.thinking = (last.thinking ?? "") + ev.text;
        }
        break;
      }
      case "text_delta": {
        let last = blocks[blocks.length - 1];
        if (!last || last.kind !== "assistant") {
          last = { kind: "assistant", text: "", running: true };
          blocks.push(last);
        }
        last.text += ev.text;
        break;
      }
      case "tool_call_start": {
        const last = blocks[blocks.length - 1];
        if (last && last.kind === "assistant") last.running = false;
        const preview = ev.toolCall.arguments.replace(/\s+/g, " ").slice(0, 90);
        blocks.push({
          kind: "tool",
          toolCallId: ev.toolCall.id,
          title: `${ev.toolCall.name} ${preview}`,
          text: "",
          running: true,
        });
        break;
      }
      case "tool_output_delta": {
        const toolBlock = [...blocks].reverse().find((b) => b.kind === "tool" && b.toolCallId === ev.toolCallId);
        if (toolBlock) {
          toolBlock.text = (toolBlock.text + ev.chunk).slice(-config.limits.tui.toolStreamBufferChars);
        }
        break;
      }
      case "tool_call_end": {
        const toolBlock = [...blocks].reverse().find((b) => b.kind === "tool" && b.toolCallId === ev.toolCallId);
        if (toolBlock) {
          toolBlock.running = false;
          toolBlock.ok = ev.ok;
          toolBlock.durationMs = ev.durationMs;
          toolBlock.diff = ev.diff;
          toolBlock.text = ev.output;
        }
        if (agent.getCwd() !== lastCwdForBranch) {
          lastCwdForBranch = agent.getCwd();
          gitBranch = getGitBranchSafe(lastCwdForBranch);
        }
        break;
      }
      case "compaction_start":
        blocks.push({
          kind: "compaction",
          text: `Compacting context (${ev.reason}, ${formatTokenCount(ev.currentTokens)} tokens)...`,
        });
        break;
      case "compaction_end":
        blocks.push({
          kind: "compaction",
          text: `Context compacted: ${formatTokenCount(ev.preTokens)} → ${formatTokenCount(ev.postTokens)} tokens.`,
        });
        break;
      case "failover":
        blocks.push({
          kind: "system",
          text: `⇄ Failover: ${ev.from} → ${ev.to} (${ev.reason})`,
        });
        break;
      case "warning":
        blocks.push({ kind: "system", text: `⚠ ${ev.message}` });
        break;
      case "error":
        blocks.push({ kind: "error", text: ev.message });
        break;
      case "turn_end": {
        isStreaming = false;
        const last = blocks[blocks.length - 1];
        if (last && last.kind === "assistant") last.running = false;
        if (ev.aborted) blocks.push({ kind: "system", text: "[Turn cancelled by user]" });
        break;
      }
    }
    scheduleRender();
  });

  const refreshSuggestions = () => {
    suggestions = getSuggestionsForInput(input, cursorPos, agent.getCwd(), pathIndex, config.limits.tui.maxSuggestions);
    if (suggestionIdx >= suggestions.length) suggestionIdx = Math.max(0, suggestions.length - 1);
  };

  const applySuggestion = (item: SuggestionItem) => {
    input = input.slice(0, item.replaceStart) + item.insertText + input.slice(item.replaceEnd);
    cursorPos = item.replaceStart + item.insertText.length;
    refreshSuggestions();
  };

  const openModelPicker = () => {
    const models = registry.listAllModels();
    activeModal = {
      kind: "picker",
      title: "Select LLM Model (/model)",
      subtitle: "Type to filter · ↑/↓ move · Enter: Primary · c: Compaction · f: Favorite · r: Refresh /v1/models",
      footer: "Esc: Close",
      query: "",
      selectedIdx: 0,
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
      onAction: async (val, action) => {
        const picked = val as ModelSpec;
        if (action === "favorite") {
          const fav = registry.toggleFavorite(picked.providerId, picked.id);
          blocks.push({
            kind: "system",
            text: `${fav ? "Pinned" : "Unpinned"} favorite: ${picked.providerId}/${picked.id}`,
          });
          openModelPicker();
          return;
        }
        if (action === "compaction") {
          registry.setCompactionRef({ providerId: picked.providerId, modelId: picked.id });
          blocks.push({
            kind: "system",
            text: `Compaction model set to ${picked.providerId}/${picked.id}`,
          });
          activeModal = null;
          return;
        }
        if (action === "refresh") {
          activeModal = null;
          blocks.push({ kind: "system", text: "Refreshing /v1/models from configured providers..." });
          scheduleRender();
          const r = await registry.refreshModels();
          blocks.push({
            kind: "system",
            text: `Discovered ${r.updated} models.${r.errors.length ? ` Errors: ${r.errors.join("; ")}` : ""}`,
          });
          scheduleRender();
          return;
        }
        const nextRef = { providerId: picked.providerId, modelId: picked.id };
        registry.setPrimaryRef(nextRef);
        agent.setActiveModelRef(nextRef);
        blocks.push({ kind: "system", text: `Switched active model to ${picked.providerId}/${picked.id}` });
        activeModal = null;
      },
    };
    scheduleRender();
  };

  const openTreePicker = () => {
    const lines = renderSessionTree(store);
    activeModal = {
      kind: "picker",
      title: "Session Tree Navigator (/tree)",
      subtitle: "Jump HEAD to any node non-destructively (including before compaction)",
      footer: "Enter: Switch HEAD · Esc: Close",
      query: "",
      selectedIdx: Math.max(0, lines.findIndex((l) => l.isLeaf)),
      items: lines.map((l) => ({
        label: l.label,
        detail: "",
        searchText: l.label,
        value: l.nodeId,
      })),
      onAction: (val) => {
        const nodeId = String(val);
        store.setLeafId(nodeId);
        blocks.push({ kind: "system", text: `Switched session HEAD to node ${nodeId}.` });
        activeModal = null;
      },
    };
    scheduleRender();
  };

  const formatRelativeAge = (ms: number): string => {
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  };

  const replaySessionBlocks = (targetStore: SessionStore): ChatBlock[] => {
    const restored = reconstructActiveMessages(targetStore);
    const out: ChatBlock[] = [{ kind: "system", text: `Resumed session ${targetStore.sessionId} (${restored.length} active messages).` }];
    for (const msg of restored) {
      if (msg.role === "user") {
        const clean = msg.content.replace(/^<env[^>]*\/>\n?/, "");
        out.push({ kind: msg.metadata?.isCompactionSummary ? "compaction" : "user", text: clean });
      } else if (msg.role === "assistant") {
        out.push({ kind: "assistant", text: msg.content, thinking: msg.thinking });
      } else if (msg.role === "tool") {
        out.push({
          kind: "tool",
          title: msg.toolName ?? "tool",
          text: msg.content,
          ok: !msg.isError,
        });
      }
    }
    return out;
  };

  const openSessionsManager = () => {
    const sessions = SessionStore.listSessions(opts.workspaceRoot);
    activeModal = {
      kind: "sessions",
      sessions,
      query: "",
      selectedIdx: 0,
      markedIds: new Set<string>(),
      confirmDelete: false,
    };
    scheduleRender();
  };

  const openProviderAddModal = () => {
    activeModal = {
      kind: "provider_add",
      step: 0,
      fields: [
        { key: "id", label: "Provider ID", placeholder: "e.g. cerebras, together, custom", value: "" },
        { key: "name", label: "Display Name", placeholder: "e.g. Cerebras Free", value: "" },
        { key: "baseUrl", label: "OpenAI-Compatible Base URL", placeholder: "e.g. https://api.example.com/v1", value: "" },
        { key: "apiKeyEnv", label: "API Key Env Var (optional)", placeholder: "e.g. CEREBRAS_API_KEY", value: "" },
        { key: "rawKey", label: "Or API Key to save locally (optional)", placeholder: "Stored with 0600 permissions", value: "", mask: true },
      ],
    };
    scheduleRender();
  };

  const handleSlashCommand = async (raw: string): Promise<boolean> => {
    const [cmd, ...rest] = raw.trim().split(/\s+/);
    if (cmd === "/exit" || cmd === "/quit") return true;

    if (cmd === "/model") {
      openModelPicker();
      return false;
    }
    if (cmd === "/tree") {
      openTreePicker();
      return false;
    }
    if (cmd === "/resume" || cmd === "/sessions") {
      openSessionsManager();
      return false;
    }
    if (cmd === "/mode") {
      const target = rest[0] as PermissionMode | undefined;
      if (target && ["plan", "manual", "accept-edits", "auto"].includes(target)) {
        permissions.setMode(target);
      } else {
        permissions.cycleMode();
      }
      blocks.push({ kind: "system", text: `Permission mode set to: ${permissions.getMode()}` });
      return false;
    }
    if (cmd === "/provider") {
      const sub = rest[0] ?? "list";
      if (sub === "add") {
        openProviderAddModal();
        return false;
      }
      if (sub === "list") {
        const lines = registry.getProviders().map((p) => {
          const ready = registry.isConfigured(p) ? "ready" : `needs ${p.apiKeyEnv ?? "key"}`;
          return `• ${p.id} (${p.name}) — ${p.baseUrl} [${ready}]`;
        });
        blocks.push({ kind: "system", text: `Configured Providers:\n${lines.join("\n")}` });
        return false;
      }
      if (sub === "test") {
        blocks.push({ kind: "system", text: "Testing provider /v1/models discovery..." });
        scheduleRender();
        const r = await registry.refreshModels(rest[1]);
        blocks.push({
          kind: "system",
          text: `Discovered ${r.updated} models.${r.errors.length ? `\nErrors: ${r.errors.join("\n")}` : ""}`,
        });
        return false;
      }
      if (sub === "remove" && rest[1]) {
        const ok = registry.removeProvider(rest[1]);
        blocks.push({ kind: "system", text: ok ? `Removed provider "${rest[1]}".` : `Provider "${rest[1]}" not found.` });
        return false;
      }
      blocks.push({ kind: "system", text: "Usage: /provider [list | add | test [id] | remove <id>]" });
      return false;
    }
    if (cmd === "/compact") {
      const msg = await agent.manualCompact(rest.join(" ") || undefined);
      blocks.push({ kind: "compaction", text: msg });
      return false;
    }
    if (cmd === "/context") {
      const s = agent.getContextStats();
      blocks.push({
        kind: "system",
        text: `Context: ${formatTokenCount(s.tokens)} / ${formatTokenCount(s.contextWindow)} (effective ${formatTokenCount(s.effectiveWindow)}, ${Math.round(s.ratio * 100)}%, total session tokens: ${formatTokenCount(s.totalTokens)})`,
      });
      return false;
    }
    if (cmd === "/fork") {
      store = store.forkToNewSession(opts.workspaceRoot);
      checkpoints = new CheckpointManager(store.sessionId);
      agent = new AgentLoop(
        { config, events, registry, router, tools, permissions, store, checkpoints },
        agent.getActiveModelRef()
      );
      blocks.push({ kind: "system", text: `Forked into new session: ${store.sessionId}` });
      return false;
    }
    if (cmd === "/rewind") {
      const targetNode = rest[0] ?? store.getAncestors().reverse().find((e) => e.type === "assistant_message")?.id;
      if (!targetNode) {
        blocks.push({ kind: "system", text: "No assistant turn found to rewind." });
        return false;
      }
      const res = checkpoints.rewindNode(targetNode);
      blocks.push({
        kind: "system",
        text: `Rewound ${targetNode}: restored ${res.restored.length} file(s), deleted ${res.deleted.length} new file(s).`,
      });
      return false;
    }
    if (cmd === "/memory") {
      const mem = loadProjectMemory(opts.workspaceRoot);
      const body = existsSync(mem.autoMemoryPath) ? readFileSync(mem.autoMemoryPath, "utf8").slice(0, 1200) : "(empty)";
      blocks.push({
        kind: "system",
        text: `Repo instructions: ${mem.repoInstructionsPath ?? "(none)"}\nMEMORY.md: ${mem.autoMemoryPath}\n\n${body}`,
      });
      return false;
    }
    if (cmd === "/init") {
      const res = initStarterAgentsMd(opts.workspaceRoot);
      hasAgentsMd = true;
      agent.reloadProjectMemory();
      blocks.push({ kind: "system", text: res.created ? `Created ${res.path}` : `${res.path} already exists.` });
      return false;
    }
    if (cmd === "/clear") {
      store = new SessionStore(opts.workspaceRoot);
      checkpoints = new CheckpointManager(store.sessionId);
      agent = new AgentLoop(
        { config, events, registry, router, tools, permissions, store, checkpoints },
        agent.getActiveModelRef()
      );
      blocks = [{ kind: "system", text: `Started fresh session ${store.sessionId}.` }];
      scrollOffset = 0;
      return false;
    }
    if (cmd === "/help") {
      blocks.push({
        kind: "system",
        text: [
          "Shortcuts: Esc (cancel stream) · Shift+Tab (cycle mode) · Ctrl+P (/model) · Ctrl+O (toggle thinking/tool details) · PgUp/PgDn or Wheel (scroll) · Alt+Enter (newline)",
          "Mentions: Type @ anywhere to fuzzy-search files & folders in your current directory and attach them directly to your prompt.",
          "Commands: /model  /provider  /mode  /compact  /context  /tree  /fork  /resume  /rewind  /memory  /init  /clear  /exit",
        ].join("\n"),
      });
      return false;
    }

    blocks.push({ kind: "error", text: `Unknown command "${cmd}". Type /help to see available commands.` });
    return false;
  };

  const buildViewportLines = (cols: number): string[] => {
    const contentWidth = Math.max(20, cols - 4);
    const lines: string[] = [];

    for (const block of blocks) {
      if (block.kind === "user") {
        const highlighted = highlightMentions(block.text);
        const wrapped = highlighted.split(/\r?\n/).flatMap((l) => wrapLine(l, contentWidth - 2));
        wrapped.forEach((wl, idx) => {
          const prefix = idx === 0 ? `${STYLE.cyan}${STYLE.bold}❯ ${STYLE.reset}` : "  ";
          lines.push(`${prefix}${wl}`);
        });
        lines.push("");
        continue;
      }

      if (block.kind === "assistant") {
        if (block.thinking) {
          const thinkLines = block.thinking.split(/\r?\n/);
          if (showDetails) {
            lines.push(`${STYLE.dim}${STYLE.italic}▾ [thinking · ${thinkLines.length} lines · Ctrl+O to collapse]${STYLE.reset}`);
            for (const tl of thinkLines) {
              for (const wl of wrapLine(tl, contentWidth - 2)) {
                lines.push(`  ${STYLE.dim}${STYLE.italic}${wl}${STYLE.reset}`);
              }
            }
          } else {
            lines.push(
              `${STYLE.dim}${STYLE.italic}▸ [thinking · ${block.thinking.length} chars · press Ctrl+O to expand]${STYLE.reset}`
            );
          }
        }

        let inCode = false;
        for (const rawLine of block.text.split(/\r?\n/)) {
          if (rawLine.trim().startsWith("```")) {
            inCode = !inCode;
            lines.push(`${STYLE.dim}${rawLine}${STYLE.reset}`);
            continue;
          }
          const styled = styleMarkdownLine(rawLine, inCode);
          for (const wl of wrapLine(styled, contentWidth)) {
            lines.push(wl);
          }
        }
        if (block.running) {
          lines.push(`${STYLE.cyan}${SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length]} streaming...${STYLE.reset}`);
        }
        lines.push("");
        continue;
      }

      if (block.kind === "tool") {
        const icon = block.running
          ? `${STYLE.cyan}${SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length]}${STYLE.reset}`
          : block.ok
            ? `${STYLE.green}✓${STYLE.reset}`
            : `${STYLE.red}✗${STYLE.reset}`;
        const dur = block.durationMs !== undefined ? ` ${STYLE.dim}(${(block.durationMs / 1000).toFixed(2)}s)${STYLE.reset}` : "";
        lines.push(`${icon} ${STYLE.bold}${truncateVisible(block.title ?? "tool", contentWidth - 12)}${STYLE.reset}${dur}`);

        if (block.diff) {
          for (const dl of block.diff.split(/\r?\n/).slice(0, showDetails ? 80 : 14)) {
            const color =
              dl.startsWith("+") && !dl.startsWith("+++")
                ? STYLE.green
                : dl.startsWith("-") && !dl.startsWith("---")
                  ? STYLE.red
                  : dl.startsWith("@@")
                    ? STYLE.cyan
                    : STYLE.dim;
            lines.push(`  ${color}${truncateVisible(dl, contentWidth - 2)}${STYLE.reset}`);
          }
        } else if (showDetails && block.text) {
          for (const ol of block.text.split(/\r?\n/).slice(0, 20)) {
            lines.push(`  ${STYLE.dim}${truncateVisible(ol, contentWidth - 2)}${STYLE.reset}`);
          }
        } else if (!block.running && block.ok === false && block.text) {
          const firstErr = block.text.split(/\r?\n/)[0] ?? "";
          lines.push(`  ${STYLE.red}${truncateVisible(firstErr, contentWidth - 2)}${STYLE.reset}`);
        }
        continue;
      }

      if (block.kind === "compaction") {
        for (const wl of wrapLine(block.text, contentWidth)) {
          lines.push(`${STYLE.magenta}⟳ ${wl}${STYLE.reset}`);
        }
        lines.push("");
        continue;
      }

      if (block.kind === "error") {
        for (const wl of wrapLine(block.text, contentWidth)) {
          lines.push(`${STYLE.red}✗ ${wl}${STYLE.reset}`);
        }
        lines.push("");
        continue;
      }

      // system info block
      for (const rawLine of block.text.split(/\r?\n/)) {
        for (const wl of wrapLine(rawLine, contentWidth)) {
          lines.push(`${STYLE.dim}${wl}${STYLE.reset}`);
        }
      }
      lines.push("");
    }

    return lines;
  };

  const renderFrame = () => {
    const cols = screen.cols;
    const rows = screen.rows;
    const frame: string[] = [];

    // 1. 3-column minimal top header (Logo | Name & Workspace | Model, Mode & Context)
    const stats = agent.getContextStats();
    const ref = agent.getActiveModelRef();
    const spec = registry.getModelSpec(ref.providerId, ref.modelId);
    const mode = permissions.getMode();
    const cwdShort = shortenPath(agent.getCwd());
    const readyProvidersCount = registry.getProviders().filter((p) => p.enabled !== false && registry.isConfigured(p)).length;

    const headerLines = renderTopHeader({
      cols,
      rows,
      brand: BRAND,
      modelRef: ref,
      modelDisplayName: spec.displayName,
      compactionRef: registry.getCompactionRef(),
      isFree: spec.isFreeTier,
      isLocal: Boolean(spec.isLocal),
      mode,
      contextTokens: stats.tokens,
      contextWindow: stats.contextWindow,
      contextRatio: stats.ratio,
      cwdShort,
      gitBranch,
      sessionId: store.sessionId,
      readyProvidersCount,
      hasAgentsMd,
      spinnerGlyph: isStreaming ? SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length] : undefined,
    });
    frame.push(...headerLines);

    // 2. Compute exact vertical layout so everything fits strictly within `rows`
    const headerRows = headerLines.length;
    const inputLines = input.split("\n");
    const visibleInputLines = inputLines.slice(-3);
    const composerRows = visibleInputLines.length + 2;
    const footerRows = 1;
    const maxSuggestionItems = Math.max(0, Math.min(suggestions.length, rows - headerRows - composerRows - footerRows - 6));
    const visibleSuggestions = !activeModal && maxSuggestionItems > 0 ? suggestions.slice(0, maxSuggestionItems) : [];
    const suggestionRows = visibleSuggestions.length > 0 ? visibleSuggestions.length + 2 : 0;
    const viewportHeight = Math.max(3, rows - headerRows - suggestionRows - composerRows - footerRows);

    // 3. Scrollable Conversation Viewport
    const allLines = buildViewportLines(cols);
    const maxScroll = Math.max(0, allLines.length - viewportHeight);
    if (scrollOffset > maxScroll) scrollOffset = maxScroll;
    const endIdx = allLines.length - scrollOffset;
    const startIdx = Math.max(0, endIdx - viewportHeight);
    const visible = allLines.slice(startIdx, endIdx);

    while (visible.length < viewportHeight) {
      visible.push("");
    }
    if (scrollOffset > 0) {
      visible[viewportHeight - 1] = `${STYLE.yellow}${STYLE.dim}↓ Scrolled up (${scrollOffset} lines below) — press End or scroll down${STYLE.reset}`;
    }
    frame.push(...visible);

    // 4. Floating PWD-Aware Suggestion Popup (docked directly above composer)
    if (suggestionRows > 0) {
      const boxW = Math.max(30, Math.min(cols - 2, 96));
      const isMention = visibleSuggestions[0]?.kind === "file" || visibleSuggestions[0]?.kind === "dir";
      const rawPopTitle = isMention
        ? ` PWD Mentions (${shortenPath(agent.getCwd())}) — Tab/Enter `
        : ` Slash Commands — Enter to run · Tab to complete `;
      const popTitle = truncateVisible(rawPopTitle, Math.max(10, boxW - 6));
      const ruleFill = Math.max(1, boxW - visibleWidth(popTitle) - 3);
      frame.push(` ${STYLE.dim}╭─${STYLE.cyan}${popTitle}${STYLE.reset}${STYLE.dim}${"─".repeat(ruleFill)}╮${STYLE.reset}`);

      const labelColW = Math.min(34, Math.max(16, Math.floor((boxW - 6) * 0.45)));
      const descColW = Math.max(8, boxW - labelColW - 6);

      visibleSuggestions.forEach((s, idx) => {
        const selected = idx === suggestionIdx;
        const prefix = selected ? "▸" : " ";
        const icon =
          s.kind === "dir" ? " [dir] " : s.kind === "file" ? " " : s.kind === "subcommand" ? " ↳ " : " ";
        const labelCol = padRightVisible(`${prefix}${icon}${s.label}`, labelColW);
        const descCol = truncateVisible(s.description, descColW);
        if (selected) {
          const rowPlain = padRightVisible(`${labelCol} ${descCol}`, boxW - 4, STYLE.bgSelect);
          frame.push(` ${STYLE.dim}│${STYLE.reset} ${STYLE.bgSelect}${STYLE.bold}${rowPlain}${STYLE.reset} ${STYLE.dim}│${STYLE.reset}`);
        } else {
          const rowBody = padRightVisible(`${labelCol} ${STYLE.dim}${descCol}${STYLE.reset}`, boxW - 4);
          frame.push(` ${STYLE.dim}│${STYLE.reset} ${rowBody} ${STYLE.dim}│${STYLE.reset}`);
        }
      });

      frame.push(` ${STYLE.dim}╰${"─".repeat(boxW - 2)}╯${STYLE.reset}`);
    }

    // 5. Docked Input Composer (clean, no duplicated model/mode text)
    const borderCol = isStreaming ? STYLE.yellow : STYLE.cyan;
    const rawComposerTitle = isStreaming
      ? ` Streaming — type to steer · Esc to cancel `
      : ` Prompt `;
    const composerTitle = truncateVisible(rawComposerTitle, Math.max(10, cols - 6));
    const composerFill = Math.max(1, cols - visibleWidth(composerTitle) - 3);
    frame.push(
      `${borderCol}╭─${STYLE.bold}${composerTitle}${STYLE.reset}${borderCol}${"─".repeat(composerFill)}╮${STYLE.reset}`
    );

    const cursorRowBase = frame.length + 1;
    let cursorRow = cursorRowBase;
    let cursorCol = 5;
    const innerInputW = Math.max(10, cols - 6);

    visibleInputLines.forEach((il, idx) => {
      const promptGlyph = idx === 0 ? `${STYLE.cyan}${STYLE.bold}❯ ${STYLE.reset}` : "  ";
      const styledInput = highlightMentions(il);
      frame.push(
        `${borderCol}│${STYLE.reset} ${promptGlyph}${padRightVisible(styledInput, innerInputW)} ${borderCol}│${STYLE.reset}`
      );
    });

    const beforeCursorLines = input.slice(0, cursorPos).split("\n");
    const offsetLineIdx = Math.max(0, beforeCursorLines.length - 1 - Math.max(0, inputLines.length - 3));
    cursorRow = cursorRowBase + Math.min(visibleInputLines.length - 1, offsetLineIdx);
    cursorCol = Math.min(cols - 2, 5 + (beforeCursorLines[beforeCursorLines.length - 1]?.length ?? 0));

    frame.push(`${borderCol}╰${"─".repeat(Math.max(0, cols - 2))}╯${STYLE.reset}`);

    // 6. Adaptive Footer Keybinding Bar (shortcuts only, zero duplication)
    const footerFull = ` Esc: cancel │ Shift+Tab: cycle mode │ Ctrl+P: switch model │ Ctrl+O: ${showDetails ? "hide" : "show"} details │ @: files │ /: commands │ Ctrl+C: exit`;
    frame.push(`${STYLE.dim}${truncateVisible(footerFull, cols)}${STYLE.reset}`);

    // 7. Composite Active Floating Modal if open
    let finalFrame = frame;
    let showCursor: { row: number; col: number } | undefined = activeModal ? undefined : { row: cursorRow, col: cursorCol };

    if (activeModal) {
      if (activeModal.kind === "picker") {
        const q = activeModal.query.toLowerCase();
        const filtered = activeModal.items.filter((it) => !q || it.searchText.toLowerCase().includes(q));
        if (activeModal.selectedIdx >= filtered.length) {
          activeModal.selectedIdx = Math.max(0, filtered.length - 1);
        }
        const maxRows = Math.max(5, rows - 12);
        const start = Math.max(0, activeModal.selectedIdx - Math.floor(maxRows / 2));
        const slice = filtered.slice(start, start + maxRows);

        const bodyLines: string[] = [
          `${STYLE.yellow}Search:${STYLE.reset} ${activeModal.query}${STYLE.dim}▌${STYLE.reset}`,
          "",
          ...(slice.length === 0
            ? [`${STYLE.dim}(no matching items)${STYLE.reset}`]
            : slice.map((it, i) => {
                const isSel = start + i === activeModal.selectedIdx;
                const line = `${isSel ? "❯ " : "  "}${it.label} ${STYLE.dim}${it.detail}${STYLE.reset}`;
                return isSel ? `${STYLE.bgSelect}${STYLE.bold}${line}${STYLE.reset}` : line;
              })),
        ];

        const box: OverlayBox = {
          title: activeModal.title,
          subtitle: activeModal.subtitle,
          lines: bodyLines,
          footer: activeModal.footer,
        };
        finalFrame = compositeOverlay(frame, cols, rows, box);
      } else if (activeModal.kind === "permission") {
        const permChoices = [
          { key: "y", label: "[y] Allow once", color: STYLE.green },
          { key: "a", label: "[a] Always this session", color: STYLE.cyan },
          { key: "n", label: "[n] Deny", color: STYLE.red },
        ];
        const choiceRow = permChoices
          .map((c, idx) =>
            idx === activeModal.selectedIdx
              ? `${STYLE.bgSelect}${STYLE.bold} ❯ ${c.label} ${STYLE.reset}`
              : `  ${c.color}${c.label}${STYLE.reset}`
          )
          .join("   ");
        const box: OverlayBox = {
          title: "Permission Required",
          subtitle: `Tool: ${activeModal.req.toolName} · Mode: ${permissions.getMode()}`,
          lines: [
            "",
            `${STYLE.bold}${activeModal.req.summary}${STYLE.reset}`,
            "",
            choiceRow,
          ],
          footer: "←/→ or ↑/↓ + Enter · or press y / a / n · Esc to deny",
        };
        finalFrame = compositeOverlay(frame, cols, rows, box);
      } else if (activeModal.kind === "provider_add") {
        const bodyLines = activeModal.fields.map((f, idx) => {
          const isCur = idx === activeModal.step;
          const displayVal = f.value ? (f.mask ? "*".repeat(f.value.length) : f.value) : `${STYLE.dim}${f.placeholder}${STYLE.reset}`;
          const prefix = isCur ? `${STYLE.cyan}❯ ${STYLE.bold}` : "  ";
          const caret = isCur ? `${STYLE.cyan}▌${STYLE.reset}` : "";
          return `${prefix}${f.label}:${STYLE.reset} ${displayVal}${caret}`;
        });
        const box: OverlayBox = {
          title: "Add OpenAI-Compatible Provider (/provider add)",
          subtitle: "Fill each field and press Enter (Tab/↑/↓ to move between fields)",
          lines: ["", ...bodyLines, ""],
          footer: "Enter: Next / Save · Esc: Cancel",
        };
        finalFrame = compositeOverlay(frame, cols, rows, box);
      } else if (activeModal.kind === "sessions") {
        const q = activeModal.query.toLowerCase();
        const filtered = activeModal.sessions.filter(
          (s) => !q || s.sessionId.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q)
        );
        if (activeModal.selectedIdx >= filtered.length) {
          activeModal.selectedIdx = Math.max(0, filtered.length - 1);
        }
        const maxRows = Math.max(5, rows - 13);
        const start = Math.max(0, activeModal.selectedIdx - Math.floor(maxRows / 2));
        const slice = filtered.slice(start, start + maxRows);
        const markedCount = activeModal.markedIds.size;

        const bodyLines: string[] = [
          `${STYLE.yellow}Filter:${STYLE.reset} ${activeModal.query}${STYLE.dim}▌${STYLE.reset}` +
            (markedCount > 0 ? `   ${STYLE.cyan}${STYLE.bold}${markedCount} selected${STYLE.reset}` : ""),
          "",
          ...(slice.length === 0
            ? [`${STYLE.dim}(no saved sessions found)${STYLE.reset}`]
            : slice.map((s, i) => {
                const isSel = start + i === activeModal.selectedIdx;
                const isMarked = activeModal.markedIds.has(s.sessionId);
                const isCur = s.sessionId === store.sessionId;
                const check = isMarked ? `${STYLE.red}[x]${STYLE.reset}` : `${STYLE.dim}[ ]${STYLE.reset}`;
                const curTag = isCur ? ` ${STYLE.green}(current)${STYLE.reset}` : "";
                const meta = `${formatRelativeAge(s.updatedAt)} · ${s.entryCount} entries`;
                const row = `${isSel ? "▸ " : "  "}${check} ${s.sessionId.slice(0, 14)}${curTag}  ${STYLE.dim}${meta} · ${s.preview}${STYLE.reset}`;
                return isSel ? `${STYLE.bgSelect}${STYLE.bold}${row}${STYLE.reset}` : row;
              })),
        ];

        if (activeModal.confirmDelete) {
          const targetCount = markedCount > 0 ? markedCount : filtered[activeModal.selectedIdx] ? 1 : 0;
          bodyLines.push("");
          bodyLines.push(
            `${STYLE.red}${STYLE.bold}Confirm delete ${targetCount} session${targetCount === 1 ? "" : "s"}? Press [y] to delete permanently, or any other key to cancel.${STYLE.reset}`
          );
        }

        const box: OverlayBox = {
          title: `Session History Manager (${activeModal.sessions.length} saved)`,
          subtitle: "↑/↓ move · Space: toggle select · a: select all · d/Del: delete selected · Enter: resume",
          lines: bodyLines,
          footer: "Type to filter · Space: multi-select · d: delete · Enter: resume · Esc: close",
        };
        finalFrame = compositeOverlay(frame, cols, rows, box);
      }
    }

    screen.flushFrame(finalFrame, showCursor);
  };

  // Spinner timer
  const spinnerTimer = setInterval(() => {
    if (isStreaming) {
      spinnerIdx = (spinnerIdx + 1) % SPINNER_FRAMES.length;
      scheduleRender();
    }
  }, 90);

  return new Promise<void>((resolveExit) => {
    const shutdown = () => {
      clearInterval(spinnerTimer);
      process.stdin.removeListener("data", onStdin);
      process.stdout.removeListener("resize", onResize);
      screen.exit();
      console.log(`Session saved: ${store.sessionId}`);
      resolveExit();
    };

    const onResize = () => scheduleRender();
    process.stdout.on("resize", onResize);

    const handleModalKey = async (ev: KeyEvent) => {
      if (!activeModal) return;

      if (activeModal.kind === "permission") {
        const outcomes: Array<"once" | "session" | "deny"> = ["once", "session", "deny"];
        if (ev.type === "left" || ev.type === "up" || (ev.type === "tab" && ev.shift)) {
          activeModal.selectedIdx = (activeModal.selectedIdx + 2) % 3;
        } else if (ev.type === "right" || ev.type === "down" || ev.type === "tab") {
          activeModal.selectedIdx = (activeModal.selectedIdx + 1) % 3;
        } else if (ev.type === "enter") {
          const r = activeModal.resolve;
          const choice = outcomes[activeModal.selectedIdx] ?? "deny";
          activeModal = null;
          r(choice);
        } else if (ev.type === "escape" || (ev.type === "char" && (ev.text.toLowerCase() === "n" || ev.text === "3"))) {
          const r = activeModal.resolve;
          activeModal = null;
          r("deny");
        } else if (ev.type === "char" && (ev.text.toLowerCase() === "y" || ev.text === "1")) {
          const r = activeModal.resolve;
          activeModal = null;
          r("once");
        } else if (ev.type === "char" && (ev.text.toLowerCase() === "a" || ev.text === "2")) {
          const r = activeModal.resolve;
          activeModal = null;
          r("session");
        }
        scheduleRender();
        return;
      }

      if (activeModal.kind === "sessions") {
        const q = activeModal.query.toLowerCase();
        const filtered = activeModal.sessions.filter(
          (s) => !q || s.sessionId.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q)
        );

        if (activeModal.confirmDelete) {
          if (ev.type === "char" && ev.text.toLowerCase() === "y") {
            const targets =
              activeModal.markedIds.size > 0
                ? Array.from(activeModal.markedIds)
                : filtered[activeModal.selectedIdx]
                  ? [filtered[activeModal.selectedIdx]!.sessionId]
                  : [];
            const res = SessionStore.deleteSessions(opts.workspaceRoot, targets);
            for (const id of res.deleted) activeModal.markedIds.delete(id);
            if (res.deleted.includes(store.sessionId)) {
              store = new SessionStore(opts.workspaceRoot);
              checkpoints = new CheckpointManager(store.sessionId);
              agent = new AgentLoop(
                { config, events, registry, router, tools, permissions, store, checkpoints },
                agent.getActiveModelRef()
              );
              blocks = [{ kind: "system", text: `Active session deleted. Started fresh session ${store.sessionId}.` }];
            } else if (res.deleted.length > 0) {
              blocks.push({ kind: "system", text: `Deleted ${res.deleted.length} session(s) from history.` });
            }
            activeModal.sessions = SessionStore.listSessions(opts.workspaceRoot);
            activeModal.confirmDelete = false;
            activeModal.selectedIdx = Math.min(activeModal.selectedIdx, Math.max(0, activeModal.sessions.length - 1));
          } else {
            activeModal.confirmDelete = false;
          }
          scheduleRender();
          return;
        }

        if (ev.type === "escape") {
          activeModal = null;
        } else if (ev.type === "up" || (ev.type === "wheel" && ev.direction === "up")) {
          activeModal.selectedIdx = Math.max(0, activeModal.selectedIdx - 1);
        } else if (ev.type === "down" || (ev.type === "wheel" && ev.direction === "down")) {
          activeModal.selectedIdx = Math.min(Math.max(0, filtered.length - 1), activeModal.selectedIdx + 1);
        } else if (ev.type === "char" && ev.text === " ") {
          const cur = filtered[activeModal.selectedIdx];
          if (cur) {
            if (activeModal.markedIds.has(cur.sessionId)) activeModal.markedIds.delete(cur.sessionId);
            else activeModal.markedIds.add(cur.sessionId);
          }
        } else if (ev.type === "char" && ev.text === "a" && activeModal.query.length === 0) {
          const selectable = filtered.filter((s) => s.sessionId !== store.sessionId);
          const allMarked = selectable.length > 0 && selectable.every((s) => activeModal.markedIds.has(s.sessionId));
          if (allMarked) {
            for (const s of selectable) activeModal.markedIds.delete(s.sessionId);
          } else {
            for (const s of selectable) activeModal.markedIds.add(s.sessionId);
          }
        } else if (
          ev.type === "delete" ||
          (ev.type === "char" && ev.text.toLowerCase() === "d" && activeModal.query.length === 0)
        ) {
          if (activeModal.markedIds.size > 0 || filtered[activeModal.selectedIdx]) {
            activeModal.confirmDelete = true;
          }
        } else if (ev.type === "enter") {
          const picked = filtered[activeModal.selectedIdx];
          if (picked) {
            store = new SessionStore(opts.workspaceRoot, picked.sessionId);
            checkpoints = new CheckpointManager(store.sessionId);
            agent = new AgentLoop(
              { config, events, registry, router, tools, permissions, store, checkpoints },
              agent.getActiveModelRef()
            );
            blocks = replaySessionBlocks(store);
            scrollOffset = 0;
            activeModal = null;
          }
        } else if (ev.type === "backspace") {
          activeModal.query = activeModal.query.slice(0, -1);
          activeModal.selectedIdx = 0;
        } else if (ev.type === "char" || ev.type === "paste") {
          activeModal.query += ev.text.replace(/\r?\n/g, "");
          activeModal.selectedIdx = 0;
        }
        scheduleRender();
        return;
      }

      if (activeModal.kind === "provider_add") {
        const curField = activeModal.fields[activeModal.step]!;
        if (ev.type === "escape") {
          activeModal = null;
        } else if (ev.type === "up" || (ev.type === "tab" && ev.shift)) {
          activeModal.step = Math.max(0, activeModal.step - 1);
        } else if (ev.type === "down" || ev.type === "tab") {
          activeModal.step = Math.min(activeModal.fields.length - 1, activeModal.step + 1);
        } else if (ev.type === "backspace") {
          curField.value = curField.value.slice(0, -1);
        } else if (ev.type === "char" || ev.type === "paste") {
          curField.value += ev.text.replace(/\r?\n/g, "");
        } else if (ev.type === "enter") {
          if (activeModal.step < activeModal.fields.length - 1) {
            activeModal.step++;
          } else {
            const map = Object.fromEntries(activeModal.fields.map((f) => [f.key, f.value.trim()]));
            activeModal = null;
            if (map.id && map.baseUrl) {
              const cfg: ProviderConfig = {
                id: map.id,
                name: map.name || map.id,
                type: "openai-compatible",
                baseUrl: map.baseUrl,
                apiKeyEnv: map.apiKeyEnv || undefined,
                apiKeyRequired: Boolean(map.apiKeyEnv || map.rawKey),
                freeTier: true,
                enabled: true,
                quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
              };
              registry.addOrUpdateProvider(cfg, map.rawKey || undefined);
              blocks.push({ kind: "system", text: `Saved provider "${map.id}". Discovering /v1/models...` });
              scheduleRender();
              const res = await registry.refreshModels(map.id);
              blocks.push({
                kind: "system",
                text:
                  res.errors.length > 0
                    ? `Provider "${map.id}" saved, but /models check returned: ${res.errors.join("; ")}`
                    : `Connected! Discovered ${res.updated} models from "${map.id}".`,
              });
            }
          }
        }
        scheduleRender();
        return;
      }

      if (activeModal.kind === "picker") {
        const q = activeModal.query.toLowerCase();
        const filtered = activeModal.items.filter((it) => !q || it.searchText.toLowerCase().includes(q));
        if (ev.type === "escape") {
          activeModal = null;
        } else if (ev.type === "up") {
          activeModal.selectedIdx = Math.max(0, activeModal.selectedIdx - 1);
        } else if (ev.type === "down") {
          activeModal.selectedIdx = Math.min(Math.max(0, filtered.length - 1), activeModal.selectedIdx + 1);
        } else if (ev.type === "backspace") {
          activeModal.query = activeModal.query.slice(0, -1);
          activeModal.selectedIdx = 0;
        } else if (ev.type === "enter") {
          const picked = filtered[activeModal.selectedIdx];
          if (picked) await activeModal.onAction(picked.value, "select");
        } else if (
          activeModal.enableModelActions &&
          activeModal.query.length === 0 &&
          ev.type === "char" &&
          filtered[activeModal.selectedIdx]
        ) {
          const picked = filtered[activeModal.selectedIdx]!;
          if (ev.text === "f") await activeModal.onAction(picked.value, "favorite");
          else if (ev.text === "c") await activeModal.onAction(picked.value, "compaction");
          else if (ev.text === "r") await activeModal.onAction(picked.value, "refresh");
          else {
            activeModal.query += ev.text;
            activeModal.selectedIdx = 0;
          }
        } else if (ev.type === "char" || ev.type === "paste") {
          activeModal.query += ev.text.replace(/\r?\n/g, "");
          activeModal.selectedIdx = 0;
        }
        scheduleRender();
      }
    };

    const submitInput = async () => {
      const raw = input.trim();
      if (!raw) return;

      input = "";
      cursorPos = 0;
      suggestions = [];
      suggestionIdx = 0;
      promptHistory.push(raw);
      historyIdx = -1;

      if (isStreaming) {
        agent.queueSteering(raw);
        blocks.push({ kind: "user", text: `[steering] ${raw}` });
        scheduleRender();
        return;
      }

      if (raw.startsWith("/")) {
        const shouldExit = await handleSlashCommand(raw);
        if (shouldExit) {
          shutdown();
          return;
        }
        scheduleRender();
        return;
      }

      // Expand PWD-aware @file / @folder mentions
      const { expandedPrompt, attachedPaths } = expandFileMentions(raw, agent.getCwd());
      blocks.push({ kind: "user", text: raw });
      if (attachedPaths.length > 0) {
        blocks.push({
          kind: "system",
          text: `Attached context from PWD: ${attachedPaths.map((p) => `@${p}`).join(", ")}`,
        });
      }
      scheduleRender();

      // Run agent turn asynchronously so keyboard stays responsive (Esc / steering / scroll)
      agent.runTurn(expandedPrompt).catch((err) => {
        isStreaming = false;
        blocks.push({ kind: "error", text: (err as Error).message });
        scheduleRender();
      });
    };

    const onStdin = async (buf: Buffer) => {
      const keyEvents = parseRawInput(buf);
      for (const ev of keyEvents) {
        if (ev.type === "ctrl" && ev.key === "c") {
          if (isStreaming) {
            agent.abort();
          } else {
            shutdown();
            return;
          }
          continue;
        }

        if (activeModal) {
          await handleModalKey(ev);
          continue;
        }

        // Global TUI hotkeys
        if (ev.type === "escape") {
          if (suggestions.length > 0) {
            suggestions = [];
          } else if (isStreaming) {
            agent.abort();
          }
          scheduleRender();
          continue;
        }
        if (ev.type === "tab" && ev.shift) {
          permissions.cycleMode();
          scheduleRender();
          continue;
        }
        if (ev.type === "ctrl" && ev.key === "p") {
          openModelPicker();
          continue;
        }
        if (ev.type === "ctrl" && ev.key === "o") {
          showDetails = !showDetails;
          scheduleRender();
          continue;
        }
        if (ev.type === "ctrl" && ev.key === "l") {
          scheduleRender();
          continue;
        }
        if (ev.type === "pageup" || (ev.type === "wheel" && ev.direction === "up")) {
          scrollOffset += ev.type === "pageup" ? 10 : 3;
          scheduleRender();
          continue;
        }
        if (ev.type === "pagedown" || (ev.type === "wheel" && ev.direction === "down")) {
          scrollOffset = Math.max(0, scrollOffset - (ev.type === "pagedown" ? 10 : 3));
          scheduleRender();
          continue;
        }
        if (ev.type === "end" && input.length === 0) {
          scrollOffset = 0;
          scheduleRender();
          continue;
        }

        // Suggestion navigation & Tab autocomplete
        if (suggestions.length > 0) {
          if (ev.type === "up") {
            suggestionIdx = (suggestionIdx - 1 + suggestions.length) % suggestions.length;
            scheduleRender();
            continue;
          }
          if (ev.type === "down") {
            suggestionIdx = (suggestionIdx + 1) % suggestions.length;
            scheduleRender();
            continue;
          }
          if (ev.type === "tab") {
            applySuggestion(suggestions[suggestionIdx]!);
            scheduleRender();
            continue;
          }
          if (ev.type === "enter" && !ev.shift) {
            const chosen = suggestions[suggestionIdx]!;
            if (chosen.kind === "file" || chosen.kind === "dir") {
              // Insert @file or @folder mention into prompt
              applySuggestion(chosen);
              scheduleRender();
              continue;
            }
            if (chosen.kind === "command" && chosen.hasSubcommands) {
              // Expand parent command (e.g. /mode -> '/mode ') to reveal subcommands
              applySuggestion(chosen);
              scheduleRender();
              continue;
            }
            // Leaf slash command (e.g. /model, /help) or subcommand (e.g. /mode auto, /provider list):
            // Complete AND execute immediately on Enter!
            applySuggestion(chosen);
            await submitInput();
            continue;
          }
        }

        // Composer editing & prompt history
        if (ev.type === "enter") {
          if (ev.shift) {
            input = input.slice(0, cursorPos) + "\n" + input.slice(cursorPos);
            cursorPos++;
            refreshSuggestions();
            scheduleRender();
          } else {
            await submitInput();
          }
          continue;
        }
        if (ev.type === "backspace") {
          if (cursorPos > 0) {
            input = input.slice(0, cursorPos - 1) + input.slice(cursorPos);
            cursorPos--;
            refreshSuggestions();
          }
          scheduleRender();
          continue;
        }
        if (ev.type === "delete") {
          if (cursorPos < input.length) {
            input = input.slice(0, cursorPos) + input.slice(cursorPos + 1);
            refreshSuggestions();
          }
          scheduleRender();
          continue;
        }
        if (ev.type === "left") {
          cursorPos = Math.max(0, cursorPos - 1);
          refreshSuggestions();
          scheduleRender();
          continue;
        }
        if (ev.type === "right") {
          cursorPos = Math.min(input.length, cursorPos + 1);
          refreshSuggestions();
          scheduleRender();
          continue;
        }
        if (ev.type === "home") {
          cursorPos = 0;
          scheduleRender();
          continue;
        }
        if (ev.type === "end") {
          cursorPos = input.length;
          scheduleRender();
          continue;
        }
        if (ev.type === "up" && promptHistory.length > 0) {
          historyIdx = historyIdx === -1 ? promptHistory.length - 1 : Math.max(0, historyIdx - 1);
          input = promptHistory[historyIdx] ?? "";
          cursorPos = input.length;
          refreshSuggestions();
          scheduleRender();
          continue;
        }
        if (ev.type === "down" && historyIdx !== -1) {
          if (historyIdx < promptHistory.length - 1) {
            historyIdx++;
            input = promptHistory[historyIdx] ?? "";
          } else {
            historyIdx = -1;
            input = "";
          }
          cursorPos = input.length;
          refreshSuggestions();
          scheduleRender();
          continue;
        }
        if (ev.type === "ctrl" && ev.key === "u") {
          input = "";
          cursorPos = 0;
          suggestions = [];
          scheduleRender();
          continue;
        }
        if (ev.type === "char" || ev.type === "paste") {
          input = input.slice(0, cursorPos) + ev.text + input.slice(cursorPos);
          cursorPos += ev.text.length;
          refreshSuggestions();
          scheduleRender();
        }
      }
    };

    process.stdin.on("data", onStdin);
    process.on("SIGTERM", shutdown);

    screen.enter();
    renderFrame();
  });
}
