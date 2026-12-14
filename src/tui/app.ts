import { BRAND } from "../config/branding.ts";
import { loadAgentConfig } from "../config/settings.ts";
import { Agent } from "../core/agent.ts";
import { errorMessage, onProblem, recentProblems, reportProblem, type Problem } from "../core/problems.ts";
import { getProblemLogPath } from "../config/paths.ts";
import { createExitGuard } from "./exit-guard.ts";
import { expandCustomCommand, loadCustomCommands } from "../core/custom-commands.ts";
import { killAllBackground } from "../tools/background.ts";
import { abortAllBackgroundTasks } from "../tools/task.ts";
import { connectMcpServers, type McpClient } from "../mcp/client.ts";
import { EventBus, type AgentEvent } from "../core/events.ts";
import type { PermissionMode, ProviderModelRef } from "../core/types.ts";
import { ProviderRegistry } from "../providers/registry.ts";
import { ModelRouter } from "../providers/router.ts";
import type { ModelSpec } from "../providers/types.ts";
import { SharedMemory } from "../memory/shared-memory.ts";
import { loadProjectMemory } from "../session/project-memory.ts";
import { SessionStore } from "../session/store.ts";
import { renderSessionTree } from "../session/tree.ts";
import { CheckpointManager } from "../tools/checkpoints.ts";
import { PermissionEngine, type PermissionRequest } from "../tools/permissions.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { formatTokenCount } from "../context/token-counter.ts";
import { applyChatEvent, replaySessionBlocks, type ChatBlock, type SubagentTracker } from "./chat-model.ts";
import { highlightMentions, renderChatLines, SPINNER_FRAMES } from "./chat-render.ts";
import { getGitBranchSafe, shortenPath } from "./format.ts";
import { renderTopHeader } from "./header.ts";
import {
  buildPermissionBox,
  buildPickerBox,
  buildSessionsBox,
  filterPickerItems,
  filterSessions,
  type ActiveModal,
} from "./modal-views.ts";
import { runSlashCommand, type SlashHost } from "./slash-commands.ts";
import { buildSuggestionPopup } from "./suggestion-popup.ts";
import { runAidlc, type AidlcHost } from "../aidlc/driver.ts";
import { applyAnswers, openQuestions } from "../aidlc/questions.ts";
import { buildAgentsBox, createAgentsModal, handleAgentsKey, SubagentRoster } from "./agents-panel.ts";
import { buildAidlcBox, createGateModal, createQuestionsModal, handleAidlcKey } from "./aidlc-panel.ts";
import { existsSync as fileExists, readFileSync as readTextFile, writeFileSync as writeTextFile } from "node:fs";
import { join as joinPath } from "node:path";
import { parseRawInput, type KeyEvent } from "./keyparser.ts";
import { dockOverlay, hitAt, PANEL_CHROME_ROWS, panelGeometry, type OverlayBox, type PanelGeometry } from "./modals.ts";
import {
  createProviderManagerState,
  handleProviderManagerKey,
  renderProviderManagerModal,
  type ProviderManagerState,
} from "./provider-modal.ts";
import { padRightVisible, STYLE, TerminalScreen, truncateVisible, visibleWidth } from "./screen.ts";
import {
  BUILTIN_SLASH_NAMES,
  expandFileMentions,
  getSuggestionsForInput,
  WorkspacePathIndex,
  type SuggestionItem,
} from "./suggestions.ts";

const SAFE_WHILE_BUSY = new Set(["/help", "/context", "/memory", "/agents", "/mode", "/router", "/exit", "/quit"]);

export interface TuiOptions {
  workspaceRoot: string;
  sessionId?: string;
  continueLast?: boolean;
  providerOverride?: string;
  modelOverride?: string;
  permissionModeOverride?: PermissionMode;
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
  let shared = new SharedMemory(store, config.limits.memory);

  let activeModal: ActiveModal | null = null;
  let lastPanel: { box: OverlayBox; geom: PanelGeometry } | null = null;
  let lastPopup: { top: number; windowStart: number; count: number } | null = null;
  let blocks: ChatBlock[] = [
    {
      kind: "system",
      text: BRAND.welcomeMessage,
    },
  ];
  if (store.getAllEntries().some((e) => e.type === "user_message")) blocks = replaySessionBlocks(store);
  let input = "";
  let cursorPos = 0;
  let promptHistory: string[] = [];
  let historyIdx = -1;
  let suggestions: SuggestionItem[] = [];
  let suggestionIdx = 0;
  let scrollOffset = 0; // 0 = pinned to bottom
  let showDetails = false; // Ctrl+O toggles thinking & verbose tool output
  let isStreaming = false;
  let aidlcRunning = false;
  let cancelAidlcAsk: (() => void) | null = null;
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

  const permissionQueue: Array<{ req: PermissionRequest; resolve: (ans: "once" | "session" | "deny") => void }> = [];

  let coveredModal: ActiveModal | null = null;
  const showNextPermission = () => {
    if (activeModal && activeModal.kind === "permission") return;
    const next = permissionQueue.shift();
    if (!next) {
      if (coveredModal && !activeModal) activeModal = coveredModal;
      coveredModal = null;
      scheduleRender();
      return;
    }
    if (activeModal) coveredModal = activeModal;
    activeModal = { kind: "permission", req: next.req, selectedIdx: 0, resolve: next.resolve };
    scheduleRender();
  };

  const cancelPendingPermissions = () => {
    if (activeModal && activeModal.kind === "permission") {
      const r = activeModal.resolve;
      activeModal = null;
      r("deny");
    }
    while (permissionQueue.length > 0) {
      const queued = permissionQueue.shift()!;
      queued.resolve("deny");
    }
    showNextPermission();
  };

  const permissions = new PermissionEngine(config, (req) => {
    return new Promise((resolve) => {
      permissionQueue.push({ req, resolve });
      showNextPermission();
    });
  });

  const initialRef: ProviderModelRef = {
    providerId: opts.providerOverride ?? registry.getPrimaryRef().providerId,
    modelId: opts.modelOverride ?? registry.getPrimaryRef().modelId,
  };

  let pendingAnswer: ((answer: string) => void) | null = null;
  const askUser = (question: string): Promise<string> =>
    new Promise((resolve) => {
      blocks.push({ kind: "system", text: `? ${question}\n(type your answer and press Enter)` });
      pendingAnswer = resolve;
      scheduleRender();
    });

  const runningAgents = new Map<string, Agent>();
  const roster = new SubagentRoster();
  const makeAgent = (ref?: ProviderModelRef): Agent =>
    new Agent({ config, events, registry, router, tools, permissions, store, checkpoints, shared, askUser, running: runningAgents }, ref);

  let agent = makeAgent(initialRef);
  const subagentBlocks: SubagentTracker = new Map();
  let mcpClients: McpClient[] = [];
  const showProblem = (p: Problem) => {
    blocks.push({ kind: "system", text: `Warning [${p.scope}]: ${p.message}` });
    scheduleRender();
  };
  const exitGuard = createExitGuard();
  const customCommands = loadCustomCommands(opts.workspaceRoot);
  const customCommandSpecs = Array.from(customCommands, ([name, template]) => ({ name: `/${name}`, description: template.split("\n")[0]!.replace(/^#+\s*/, "").slice(0, 80) }));
  const shadowed = customCommandSpecs.filter((c) => BUILTIN_SLASH_NAMES.has(c.name)).map((c) => c.name);
  if (shadowed.length > 0) {
    blocks.push({ kind: "system", text: `Command files ${shadowed.join(", ")} have the same name as built-in commands and are ignored. Rename them to use them.` });
  }
  for (const p of recentProblems()) showProblem(p);
  const stopProblems = onProblem(showProblem);
  SessionStore.pruneOlderThan(opts.workspaceRoot, config.sessionRetentionDays);
  if (config.ignoredProjectSettings.length > 0) {
    blocks.push({
      kind: "system",
      text: `Ignored project-level settings for safety: ${config.ignoredProjectSettings.join(", ")}. Set them in ~/.apzur/settings.json to enable.`,
    });
  }

  if (Object.keys(config.mcpServers).length > 0) {
    void connectMcpServers(config.mcpServers, opts.workspaceRoot).then((res) => {
      mcpClients = res.clients;
      for (const t of res.tools) tools.register(t);
      const note = `MCP: ${res.tools.length} tool(s) from ${res.clients.length} server(s)${res.errors.length ? `; failed: ${res.errors.join("; ")}` : ""}`;
      blocks.push({ kind: "system", text: note });
      scheduleRender();
    });
  }

  events.subscribe((ev: AgentEvent) => {
    roster.apply(ev);
    const effect = applyChatEvent(blocks, subagentBlocks, ev, config.limits.tui.toolStreamBufferChars);
    if (effect.streaming !== undefined) isStreaming = effect.streaming;
    if (ev.type === "turn_start") scrollOffset = 0;
    if (effect.turnEnded) pendingAnswer = null;
    if (effect.toolEnded && agent.getCwd() !== lastCwdForBranch) {
      lastCwdForBranch = agent.getCwd();
      gitBranch = getGitBranchSafe(lastCwdForBranch);
    }
    scheduleRender();
  });

  const refreshSuggestions = () => {
    suggestions = getSuggestionsForInput(input, cursorPos, agent.getCwd(), pathIndex, config.limits.tui.maxSuggestions, customCommandSpecs);
    if (suggestionIdx >= suggestions.length) suggestionIdx = Math.max(0, suggestions.length - 1);
  };

  const applySuggestion = (item: SuggestionItem) => {
    input = input.slice(0, item.replaceStart) + item.insertText + input.slice(item.replaceEnd);
    cursorPos = item.replaceStart + item.insertText.length;
    refreshSuggestions();
  };

  const openModelPicker = (initialFilter = "") => {
    const models = registry.listAllModels();
    activeModal = {
      kind: "picker",
      title: "Select LLM Model (/model)",
      subtitle: "Type to filter · ↑/↓ move · Enter: Primary · c: Compaction · f: Favorite · r: Refresh /v1/models",
      footer: "Esc: Close",
      query: initialFilter,
      selectedIdx: 0,
      enableModelActions: true,
      items: models.map((m) => {
        const star = m.isFavorite ? "★ " : "  ";
        const cfg = registry.getProviderConfig(m.providerId);
        const anyReady = registry.getProviders().some((p) => p.enabled !== false && !p.local && registry.isConfigured(p));
        const ready = m.providerId === "auto" ? (anyReady ? "ready" : "needs key") : cfg && registry.isConfigured(cfg) ? "ready" : "needs key";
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
        agent.resetContextMetrics();
        agent.reloadSharedMemory();
        blocks.push({ kind: "system", text: `Switched session HEAD to node ${nodeId}.` });
        activeModal = null;
      },
    };
    scheduleRender();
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

  const openProvidersManager = (initialSubmode: ProviderManagerState["submode"] = null, tab: "providers" | "fallback" = "providers") => {
    const state = createProviderManagerState(initialSubmode);
    state.tab = tab;
    activeModal = { kind: "providers", state };
    scheduleRender();
  };

  const openAddFallbackModelPicker = () => {
    const models = registry.listAllModels();
    activeModal = {
      kind: "picker",
      title: "Add Model to 429 Fallback Chain",
      subtitle: "Choose a model to append to automatic failover order",
      footer: "Enter: Add to Fallback Chain · Esc: Back to Provider Manager",
      query: "",
      selectedIdx: 0,
      items: models.map((m) => ({
        label: `${m.providerId}/${m.id}`,
        detail: `[${formatTokenCount(m.contextWindow)}${m.isLocal ? " · local" : m.isFreeTier ? " · free" : ""}]`,
        searchText: `${m.providerId} ${m.id} ${m.displayName}`,
        value: m,
      })),
      onAction: (val) => {
        const picked = val as ModelSpec;
        const added = registry.addToFallbackChain({ providerId: picked.providerId, modelId: picked.id });
        const state = createProviderManagerState(null);
        state.tab = "fallback";
        state.statusMessage = added
          ? `Added ${picked.providerId}/${picked.id} to 429 fallback chain.`
          : `${picked.providerId}/${picked.id} is already in the fallback chain.`;
        activeModal = { kind: "providers", state };
      },
    };
    scheduleRender();
  };

  const slashHost: SlashHost = {
    workspaceRoot: opts.workspaceRoot,
    permissions,
    registry,
    customCommands,
    getAgent: () => agent,
    getStore: () => store,
    getCheckpoints: () => checkpoints,
    say: (block) => blocks.push(block),
    render: scheduleRender,
    openModelPicker: () => openModelPicker(),
    openTreePicker,
    openSessionsManager,
    openAgentsPanel: () => {
      activeModal = createAgentsModal();
      scheduleRender();
    },
    openProvidersManager: (submode) => openProvidersManager(submode),
    router,
    forkSession: () => {
      store = store.forkToNewSession(opts.workspaceRoot);
      checkpoints = new CheckpointManager(store.sessionId);
      shared = new SharedMemory(store, config.limits.memory);
      agent = makeAgent(agent.getActiveModelRef());
      blocks.push({ kind: "system", text: `Forked into new session: ${store.sessionId}` });
    },
    clearSession: () => {
      store = new SessionStore(opts.workspaceRoot);
      checkpoints = new CheckpointManager(store.sessionId);
      shared = new SharedMemory(store, config.limits.memory);
      agent = makeAgent(agent.getActiveModelRef());
      blocks = [{ kind: "system", text: `Started fresh session ${store.sessionId}.` }];
      scrollOffset = 0;
    },
    onAgentsMdCreated: () => {
      hasAgentsMd = true;
    },
    startAidlc: (request) => {
      if (aidlcRunning) {
        blocks.push({ kind: "system", text: "An AI-DLC run is already in progress." });
        return;
      }
      aidlcRunning = true;
      blocks.push({ kind: "user", text: request ? `/aidlc ${request}` : "/aidlc resume" });
      const host: AidlcHost = {
        root: opts.workspaceRoot,
        runStage: (prompt) => agent.runTurn(prompt),
        setWriteScope: (scope, bashReadOnly) => agent.setWriteScope(scope, bashReadOnly),
        ask: (question, info) =>
          new Promise<string | null>((resolve) => {
            const close = (reply: string | null, echo?: string) => {
              activeModal = null;
              if (reply === null) blocks.push({ kind: "system", text: "AI-DLC run cancelled." });
              else blocks.push({ kind: "user", text: echo ?? reply });
              resolve(reply);
              scheduleRender();
            };
            if (info?.type === "gate") {
              blocks.push({ kind: "system", text: `? ${question.split("\n")[0]}` });
              activeModal = createGateModal(info.title, [`${info.title} is ready for review`, info.file], (reply) => close(reply));
              scheduleRender();
              return;
            }
            if (info?.type === "questions") {
              const file = joinPath(opts.workspaceRoot, info.file);
              const open = fileExists(file) ? openQuestions(readTextFile(file, "utf8")) : [];
              if (open.length > 0) {
                activeModal = createQuestionsModal(info.title, info.file, open, (reply, answers) => {
                  if (reply !== null && answers) writeTextFile(file, applyAnswers(readTextFile(file, "utf8"), answers));
                  close(reply, reply === null ? undefined : `answered ${open.length} question(s) in ${info.file}`);
                });
                scheduleRender();
                return;
              }
            }
            blocks.push({ kind: "system", text: `? ${question}` });
            pendingAnswer = resolve;
            cancelAidlcAsk = () => resolve(null);
            scheduleRender();
          }),
        say: (text) => {
          blocks.push({ kind: "system", text });
          scheduleRender();
        },
      };
      void runAidlc(host, request || undefined)
        .catch((err) => blocks.push({ kind: "error", text: (err as Error).message }))
        .finally(() => {
          aidlcRunning = false;
          scheduleRender();
        });
    },
  };
  const handleSlashCommand = (raw: string): Promise<boolean> => runSlashCommand(raw, slashHost);

  const renderFrame = () => {
    const cols = screen.cols;
    const rows = screen.rows;
    const frame: string[] = [];

    // 1. 3-column minimal top header (Logo | Name & Workspace | Model, Mode & Context)
    const stats = agent.getContextStats();
    const ref = agent.getActiveModelRef();
    const spec = agent.getModelSpec();
    const mode = permissions.getMode();
    const cwdShort = shortenPath(agent.getCwd());
    const readyProvidersCount = registry.getProviders().filter((p) => p.enabled !== false && registry.isConfigured(p)).length;

    const headerLines = renderTopHeader({
      cols,
      rows,
      brand: BRAND,
      modelRef: ref,
      modelDisplayName: ref.providerId === "auto" ? `auto → ${spec.displayName}` : spec.displayName,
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
    const isSlashSuggestions =
      suggestions.length > 0 && (suggestions[0]?.kind === "command" || suggestions[0]?.kind === "subcommand");
    const minViewportRows = isSlashSuggestions ? 1 : 3;
    const availableForPopup = Math.max(0, rows - headerRows - composerRows - footerRows - minViewportRows - 2);
    const maxSuggestionItems = Math.max(0, Math.min(suggestions.length, availableForPopup));
    let suggestionWindowStart = 0;
    if (maxSuggestionItems > 0 && suggestions.length > maxSuggestionItems) {
      const half = Math.floor(maxSuggestionItems / 2);
      suggestionWindowStart = Math.max(
        0,
        Math.min(suggestions.length - maxSuggestionItems, suggestionIdx - half)
      );
    }
    const visibleSuggestions =
      !activeModal && maxSuggestionItems > 0
        ? suggestions.slice(suggestionWindowStart, suggestionWindowStart + maxSuggestionItems)
        : [];
    const suggestionRows = visibleSuggestions.length > 0 ? visibleSuggestions.length + 2 : 0;
    const viewportHeight = Math.max(minViewportRows, rows - headerRows - suggestionRows - composerRows - footerRows);

    // 3. Scrollable Conversation Viewport
    const allLines = renderChatLines(blocks, { cols, showDetails, spinnerIdx });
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

    lastPopup = visibleSuggestions.length > 0 ? { top: frame.length, windowStart: suggestionWindowStart, count: visibleSuggestions.length } : null;
    frame.push(
      ...buildSuggestionPopup({
        visible: visibleSuggestions,
        windowStart: suggestionWindowStart,
        selectedIdx: suggestionIdx,
        total: suggestions.length,
        cols,
        cwdShort: shortenPath(agent.getCwd()),
      })
    );

    // 5. Docked Input Composer (clean, no duplicated model/mode text)
    const borderCol = isStreaming ? STYLE.yellow : STYLE.cyan;
    const rawComposerTitle = isStreaming
      ? ` Streaming — type to steer · Esc to cancel `
      : pendingAnswer
        ? cancelAidlcAsk
          ? ` AI-DLC — type your reply · Esc cancels the run `
          : ` Answer — type your reply and press Enter `
        : ` Prompt `;
    const agentCounts = roster.counts();
    const agentsActive = agentCounts.running + agentCounts.queued;
    const fullTag = ` ⧉ ${agentCounts.running} subagent${agentCounts.running === 1 ? "" : "s"} running${agentCounts.queued ? ` · ${agentCounts.queued} queued` : ""} · /agents `;
    const shortTag = ` ⧉ ${agentCounts.running}${agentCounts.queued ? `+${agentCounts.queued}` : ""} agents `;
    const composerTitle = truncateVisible(rawComposerTitle, Math.max(10, cols - 6));
    const agentsTag = !agentsActive ? "" : [fullTag, shortTag].find((t) => visibleWidth(composerTitle) + visibleWidth(t) + 5 <= cols) ?? "";
    const composerFill = Math.max(1, cols - visibleWidth(composerTitle) - visibleWidth(agentsTag) - 4);
    frame.push(
      `${borderCol}╭─${STYLE.bold}${composerTitle}${STYLE.reset}${borderCol}${"─".repeat(composerFill)}${agentsTag ? `${STYLE.reset}${STYLE.magenta}${STYLE.bold}${agentsTag}${STYLE.reset}${borderCol}─` : "─"}╮${STYLE.reset}`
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
    const footerOptions = [
      ` Esc: cancel │ Shift+Tab: cycle mode │ Ctrl+P: switch model │ Ctrl+O: ${showDetails ? "hide" : "show"} details │ @: files │ /: commands │ Ctrl+C twice: exit`,
      ` Esc: cancel │ Shift+Tab: mode │ Ctrl+P: model │ Ctrl+O: details │ @: files │ /: commands │ Ctrl+C twice: exit`,
      ` Esc cancel │ ⇧Tab mode │ ^P model │ @ files │ / commands │ ^C^C exit`,
      ` Esc │ ⇧Tab │ ^P │ / │ ^C`,
    ];
    const footer = footerOptions.find((f) => visibleWidth(f) <= cols) ?? footerOptions[footerOptions.length - 1]!;
    frame.push(`${STYLE.dim}${truncateVisible(footer, cols)}${STYLE.reset}`);

    // 7. Composite Active Floating Modal if open
    let finalFrame = frame;
    let showCursor: { row: number; col: number } | undefined = activeModal ? undefined : { row: cursorRow, col: cursorCol };

    lastPanel = null;
    if (activeModal) {
      const dockEnd = rows - footerRows - composerRows;
      const maxBody = Math.max(3, dockEnd - headerRows - 2 - PANEL_CHROME_ROWS);
      let box: OverlayBox | undefined;
      if (activeModal.kind === "picker") box = buildPickerBox(activeModal, maxBody);
      else if (activeModal.kind === "permission") box = buildPermissionBox(activeModal, cols, permissions.getMode());
      else if (activeModal.kind === "providers") box = renderProviderManagerModal(activeModal.state, registry, maxBody);
      else if (activeModal.kind === "sessions") box = buildSessionsBox(activeModal, maxBody, store.sessionId);
      else if (activeModal.kind === "aidlc") box = buildAidlcBox(activeModal, cols);
      else if (activeModal.kind === "agents") {
        const profiles = agent.getProfiles().filter((p) => p.name !== "main").map((p) => p.name);
        box = buildAgentsBox(activeModal, roster, profiles, cols, maxBody);
      }
      if (box) {
        lastPanel = { box, geom: panelGeometry(box, dockEnd, maxBody) };
        finalFrame = dockOverlay(frame, cols, dockEnd, maxBody, box);
      }
    }

    screen.flushFrame(finalFrame, showCursor);
  };

  // Spinner timer
  let agentsTick = 0;
  const spinnerTimer = setInterval(() => {
    if (isStreaming) {
      spinnerIdx = (spinnerIdx + 1) % SPINNER_FRAMES.length;
      scheduleRender();
    } else if (activeModal?.kind === "agents" && ++agentsTick % 11 === 0) scheduleRender();
  }, 90);

  return new Promise<void>((resolveExit) => {
    const crash = (err: unknown) => {
      screen.exit();
      reportProblem("crash", "The app stopped because of an unexpected error", err);
      console.error(`Unexpected error: ${errorMessage(err)}\nDetails are in ${getProblemLogPath()}`);
      process.exit(1);
    };
    const lateRejection = (err: unknown) => reportProblem("async", "A background task failed", err);
    process.on("uncaughtException", crash);
    process.on("unhandledRejection", lateRejection);

    const shutdown = () => {
      stopProblems();
      process.off("uncaughtException", crash);
      process.off("unhandledRejection", lateRejection);
      clearInterval(spinnerTimer);
      agent.abort();
      abortAllBackgroundTasks();
      killAllBackground();
      process.stdin.removeListener("data", onStdin);
      process.stdout.removeListener("resize", onResize);
      for (const c of mcpClients) c.stop();
      router.getLedger().flush();
      screen.exit();
      console.log(`Session saved: ${store.sessionId}`);
      resolveExit();
    };

    const onResize = () => scheduleRender();
    process.stdout.on("resize", onResize);

    const handleModalKey = async (ev: KeyEvent) => {
      if (!activeModal) return;

      if (activeModal.kind === "agents") {
        const closed = handleAgentsKey(activeModal, ev, roster, (id) => {
          if (runningAgents.has(id)) {
            runningAgents.get(id)!.abort();
            blocks.push({ kind: "system", text: `Stopping ${runningAgents.get(id)!.name}.` });
          }
        });
        if (closed) activeModal = null;
        scheduleRender();
        return;
      }
      if (activeModal.kind === "aidlc") {
        if (handleAidlcKey(activeModal, ev) === "closed") activeModal = null;
        scheduleRender();
        return;
      }

      if (activeModal.kind === "permission") {
        const outcomes: Array<"once" | "session" | "deny"> = ["once", "session", "deny"];
        const settlePermission = (choice: "once" | "session" | "deny") => {
          const r = activeModal && activeModal.kind === "permission" ? activeModal.resolve : null;
          activeModal = null;
          r?.(choice);
          showNextPermission();
        };
        if (ev.type === "left" || ev.type === "up" || (ev.type === "tab" && ev.shift)) {
          activeModal.selectedIdx = (activeModal.selectedIdx + 2) % 3;
        } else if (ev.type === "right" || ev.type === "down" || ev.type === "tab") {
          activeModal.selectedIdx = (activeModal.selectedIdx + 1) % 3;
        } else if (ev.type === "enter") {
          settlePermission(outcomes[activeModal.selectedIdx] ?? "deny");
        } else if (ev.type === "escape" || (ev.type === "char" && (ev.text.toLowerCase() === "n" || ev.text === "3"))) {
          settlePermission("deny");
        } else if (ev.type === "char" && (ev.text.toLowerCase() === "y" || ev.text === "1")) {
          settlePermission("once");
        } else if (ev.type === "char" && (ev.text.toLowerCase() === "a" || ev.text === "2")) {
          settlePermission("session");
        }
        scheduleRender();
        return;
      }

      if (activeModal.kind === "sessions") {
        const filtered = filterSessions(activeModal);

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
              shared = new SharedMemory(store, config.limits.memory);
              agent = makeAgent(agent.getActiveModelRef());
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
          const markedSet = activeModal.markedIds;
          const allMarked = selectable.length > 0 && selectable.every((s) => markedSet.has(s.sessionId));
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
            shared = new SharedMemory(store, config.limits.memory);
            agent = makeAgent(agent.getActiveModelRef());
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

      if (activeModal.kind === "providers") {
        await handleProviderManagerKey(ev, activeModal.state, registry, {
          close: () => {
            activeModal = null;
            scheduleRender();
          },
          scheduleRender,
          openModelsForProvider: (providerId) => openModelPicker(providerId),
          openAddFallbackModelPicker,
          logSystem: (msg) => blocks.push({ kind: "system", text: msg }),
        });
        return;
      }

      if (activeModal.kind === "picker") {
        const filtered = filterPickerItems(activeModal);
        if (ev.type === "escape") {
          activeModal = null;
        } else if (ev.type === "up" || (ev.type === "wheel" && ev.direction === "up")) {
          activeModal.selectedIdx = Math.max(0, activeModal.selectedIdx - 1);
        } else if (ev.type === "down" || (ev.type === "wheel" && ev.direction === "down")) {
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

      if (pendingAnswer) {
        const answer = pendingAnswer;
        pendingAnswer = null;
        cancelAidlcAsk = null;
        blocks.push({ kind: "user", text: raw });
        answer(raw);
        scheduleRender();
        return;
      }

      const slashName = raw.startsWith("/") ? raw.split(/\s+/)[0]! : "";
      const isBuiltin = BUILTIN_SLASH_NAMES.has(slashName);
      if ((isStreaming || aidlcRunning) && slashName && !(isBuiltin && SAFE_WHILE_BUSY.has(slashName))) {
        blocks.push({ kind: "system", text: `${slashName} has to wait until the current ${aidlcRunning ? "AI-DLC run" : "turn"} ends. Press Esc to cancel it.` });
        scheduleRender();
        return;
      }

      if (isStreaming && !slashName) {
        agent.queueSteering(raw);
        blocks.push({ kind: "user", text: `[steering] ${raw}` });
        scheduleRender();
        return;
      }

      if (aidlcRunning && !raw.startsWith("/")) {
        blocks.push({ kind: "system", text: "An AI-DLC run is in progress. Wait for the next prompt." });
        scheduleRender();
        return;
      }

      const customPrompt = slashName && !isBuiltin ? expandCustomCommand(raw, customCommands) : null;
      if (customPrompt === null && slashName) {
        const shouldExit = await handleSlashCommand(raw);
        if (shouldExit) {
          shutdown();
          return;
        }
        scheduleRender();
        return;
      }

      // Expand PWD-aware @file / @folder mentions
      const { expandedPrompt, attachedPaths, readFiles } = expandFileMentions(customPrompt ?? raw, agent.getCwd());
      for (const f of readFiles) agent.noteRead(f.path, f.content);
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
        for (const b of blocks) {
          if (b.running) b.running = false;
        }
        blocks.push({ kind: "error", text: (err as Error).message });
        scheduleRender();
      });
    };

    const handleClick = async (col: number, row: number) => {
      if (activeModal) {
        const hit = lastPanel ? hitAt(lastPanel.box, lastPanel.geom, row, col) : null;
        if (!hit) return;
        if (activeModal.kind === "permission" && hit.action) {
          await handleModalKey({ type: "char", text: hit.action === "once" ? "y" : hit.action === "session" ? "a" : "n" });
        } else if (activeModal.kind === "aidlc" && !activeModal.typing) {
          activeModal.selectedIdx = hit.index;
          await handleModalKey({ type: "enter" });
        } else if (activeModal.kind === "picker") {
          activeModal.selectedIdx = hit.index;
          await handleModalKey({ type: "enter" });
        } else if (activeModal.kind === "sessions" && !activeModal.confirmDelete) {
          if (activeModal.selectedIdx === hit.index) await handleModalKey({ type: "enter" });
          else activeModal.selectedIdx = hit.index;
        } else if (activeModal.kind === "agents" && !activeModal.viewId) {
          if (activeModal.selectedIdx === hit.index) await handleModalKey({ type: "enter" });
          else activeModal.selectedIdx = hit.index;
        } else if (activeModal.kind === "providers" && !activeModal.state.submode) {
          if (activeModal.state.tab === "providers") activeModal.state.selectedIdx = hit.index;
          else activeModal.state.fallbackIdx = hit.index;
        }
        scheduleRender();
        return;
      }
      if (lastPopup && suggestions.length > 0) {
        const line = row - lastPopup.top - 1;
        if (line >= 0 && line < lastPopup.count) {
          suggestionIdx = lastPopup.windowStart + line;
          applySuggestion(suggestions[suggestionIdx]!);
          scheduleRender();
        }
      }
    };

    const onStdin = async (buf: Buffer) => {
      const keyEvents = parseRawInput(buf);
      for (const ev of keyEvents) {
        if (ev.type === "click") {
          await handleClick(ev.x - 1, ev.y - 1);
          continue;
        }
        if (ev.type === "ctrl" && ev.key === "c") {
          if (isStreaming) {
            cancelPendingPermissions();
            agent.abort();
            scheduleRender();
          } else if (exitGuard.press() === "exit") {
            shutdown();
            return;
          } else {
            blocks.push({ kind: "system", text: "Press Ctrl+C again to exit." });
            scheduleRender();
          }
          continue;
        }
        exitGuard.reset();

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
          } else if (pendingAnswer && cancelAidlcAsk) {
            pendingAnswer = null;
            cancelAidlcAsk();
            cancelAidlcAsk = null;
            blocks.push({ kind: "system", text: "AI-DLC run cancelled." });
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
        if (ev.type === "wheel" && suggestions.length > 0) {
          suggestionIdx = Math.max(0, Math.min(suggestions.length - 1, suggestionIdx + (ev.direction === "up" ? -1 : 1)));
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
    process.on("SIGHUP", shutdown);

    screen.enter();
    renderFrame();
  });
}
