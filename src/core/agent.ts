import { recordUsage } from "./usage-ledger.ts";
import { runHookEvent } from "../tools/hooks.ts";
import { createWorktree, finishWorktree, type Worktree } from "./worktree.ts";
import { LoopDetector } from "./loop-detector.ts";
import { reportProblem } from "./problems.ts";
import { recordFileState } from "../tools/path-guard.ts";
import { resolveVerifyCommands, runVerify, scriptsChangedByAgent } from "./verify.ts";
import { sandboxCommand } from "../tools/sandbox.ts";
import { ContextManager, type ContextStats } from "../context/context-manager.ts";
import { estimateToolSchemaTokens } from "../context/token-counter.ts";
import { updateMemory } from "../memory/memory-store.ts";
import { SharedMemory } from "../memory/shared-memory.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ModelSpec } from "../providers/types.ts";
import type { ModelRouter } from "../providers/router.ts";
import { ProviderHttpError } from "../providers/types.ts";
import { loadProjectMemory } from "../session/project-memory.ts";
import { getSubagentLogsDir } from "../config/paths.ts";
import { SessionStore } from "../session/store.ts";
import { reconstructActiveMessages } from "../session/tree.ts";
import type { CheckpointManager } from "../tools/checkpoints.ts";
import type { PermissionEngine } from "../tools/permissions.ts";
import type { ToolGateResult, ToolRegistry } from "../tools/registry.ts";
import type { SubAgentOutcome, ToolDefinition, ToolExecutionContext, ToolResult } from "../tools/types.ts";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventBus } from "./events.ts";
import { streamModelResponse, type StreamedResponse } from "./model-stream.ts";
import { buildDynamicTurnContext, buildSystemPrompt } from "./prompt-builder.ts";
import { buildProjectState } from "../session/project-state.ts";
import { progressLine, progressMarker, type TurnOutcome } from "../session/progress.ts";
import { threadOf } from "../session/threads.ts";
import { recordProgress } from "../memory/memory-store.ts";
import { listBackground } from "../tools/background.ts";
import { loadProfiles, MAIN_PROFILE, type AgentProfile, type ToolScope } from "./profiles.ts";
import { Semaphore } from "./semaphore.ts";
import type { AgentConfig, ChatMessage, ProviderModelRef, ToolCall } from "./types.ts";

export interface AgentDeps {
  config: AgentConfig;
  events: EventBus;
  registry: ProviderRegistry;
  router: ModelRouter;
  tools: ToolRegistry;
  permissions: PermissionEngine;
  store: SessionStore;
  checkpoints: CheckpointManager;
  profiles?: Map<string, AgentProfile>;
  limiter?: Semaphore;
  /** Shared task board; created from the root store when omitted and inherited by children. */
  shared?: SharedMemory;
  /** Subagents queued or running anywhere in the tree, by id; shared with children. */
  running?: Map<string, Agent>;
  askUser?: (question: string) => Promise<string>;
}

export interface AgentOptions {
  profile?: AgentProfile;
  cwd?: string;
  depth?: number;
  attributionNodeId?: string;
  parentEvents?: EventBus;
  parent?: Agent;
  name?: string;
  description?: string;
  /** Session whose log directory receives this agent's transcript (defaults to its own store). */
  logSessionId?: string;
}

export interface AgentResult extends SubAgentOutcome {
  id: string;
  name: string;
}

export interface SpawnOverrides {
  description?: string;
  modelRef?: ProviderModelRef;
  maxSteps?: number;
  cwd?: string;
  workspaceRoot?: string;
  attributionNodeId?: string;
}

export type AgentStatus = "idle" | "running" | "done" | "failed" | "aborted";

const CHILD_EXCLUDED_TOOLS = new Set(["ask_user", "exit_plan_mode"]);
let agentCounter = 0;

function describeToolCall(call: { name: string; arguments: string }): string {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.arguments || "{}");
  } catch {}
  const hint = ["path", "file_path", "pattern", "command", "url", "description"].map((k) => args[k]).find((v) => typeof v === "string") as string | undefined;
  return hint ? `${call.name} ${hint.replace(/\s+/g, " ").slice(0, 60)}` : call.name;
}

function scopeAllows(scope: ToolScope, tool: ToolDefinition, isChild: boolean, canSpawn: boolean): boolean {
  if (tool.name === "task" || tool.name === "task_output") return canSpawn && (scope === "all" || (Array.isArray(scope) && scope.includes("task")));
  if (isChild && CHILD_EXCLUDED_TOOLS.has(tool.name)) return false;
  if (scope === "all") return true;
  if (scope === "readonly") return !tool.mutating;
  return scope.includes(tool.name);
}

export class Agent {
  readonly id: string;
  readonly profile: AgentProfile;
  readonly depth: number;
  readonly name: string;
  status: AgentStatus = "idle";

  private deps: AgentDeps;
  private options: AgentOptions;
  private context: ContextManager;
  private pendingNotes: string[] = [];
  private loopDetector = new LoopDetector();
  private childTokens = 0;
  private systemPrompt: string;
  private cwd: string;
  private activeModelRef: ProviderModelRef;
  private steeringQueue: string[] = [];
  private activeAbort: AbortController | null = null;
  private runAbort: AbortController | null = null;
  private totalSessionTokens = 0;
  private fileState = new Map<string, number>();
  private memoryStale = false;
  private sharedSeen = 0;
  private todoState = { current: "" };
  private writeScope: string[] | null = null;
  private bashReadOnly = false;
  private editedThisTurn = false;
  private stateBlock = "";
  private turnChecks: boolean | null = null;

  constructor(deps: AgentDeps, initialModelRef?: ProviderModelRef, opts: AgentOptions = {}) {
    this.deps = {
      ...deps,
      profiles: deps.profiles ?? loadProfiles(deps.config.workspaceRoot),
      limiter: deps.limiter ?? new Semaphore(deps.config.limits.agent.maxParallelSubAgents),
      shared: deps.shared ?? new SharedMemory(deps.store),
      running: deps.running ?? new Map(),
    };
    this.options = opts;
    this.profile = opts.profile ?? MAIN_PROFILE;
    this.depth = opts.depth ?? 0;
    this.id = this.depth === 0 ? "main" : `agent_${++agentCounter}`;
    this.name = opts.name ?? (this.depth === 0 ? "main" : `${this.profile.name}-${agentCounter}`);
    this.context = new ContextManager({
      config: this.deps.config,
      events: this.deps.events,
      registry: this.deps.registry,
      router: this.deps.router,
      store: this.deps.store,
      checkpoints: this.deps.checkpoints,
      consolidator: (notes, signal) => this.consolidateMemoryNotes(notes, signal),
    });
    this.cwd = opts.cwd ?? deps.config.workspaceRoot;
    this.activeModelRef = initialModelRef ?? deps.registry.getPrimaryRef();
    this.systemPrompt = this.buildPrompt();
  }

  private buildPrompt(): string {
    const projectCtx = loadProjectMemory(this.deps.config.workspaceRoot, this.deps.config.limits.memory);
    return buildSystemPrompt(this.profile, projectCtx, this.stateBlock);
  }

  getProfiles(): AgentProfile[] {
    return Array.from(this.deps.profiles!.values());
  }

  getActiveModelRef(): ProviderModelRef {
    return this.activeModelRef;
  }

  getModelSpec(): ModelSpec {
    return this.deps.router.specFor(this.activeModelRef, this.pinKey);
  }

  private get pinKey(): string {
    return `${this.deps.store.sessionId}:${this.id}`;
  }

  setActiveModelRef(ref: ProviderModelRef): void {
    this.deps.router.clearPin(this.pinKey);
    this.activeModelRef = ref;
    this.deps.store.append("model_change", ref);
  }

  noteRead(fullPath: string, content: string): void {
    recordFileState({ fileState: this.fileState }, fullPath, content);
  }

  getCwd(): string {
    return this.cwd;
  }

  getSystemPrompt(): string {
    return this.systemPrompt;
  }

  getTotalTokens(): number {
    return this.totalSessionTokens;
  }

  reloadProjectMemory(): void {
    this.systemPrompt = this.buildPrompt();
    this.memoryStale = false;
  }

  markMemoryStale(): void {
    this.memoryStale = true;
    this.options.parent?.markMemoryStale();
  }

  get sharedMemory(): SharedMemory {
    return this.deps.shared!;
  }

  /** Rebuilds the task board after a /tree HEAD switch, so it matches the conversation. */
  reloadSharedMemory(): void {
    this.deps.shared!.reload();
    this.sharedSeen = 0;
  }

  addTokens(n: number): void {
    this.totalSessionTokens += n;
    this.childTokens += n;
  }

  resetContextMetrics(): void {
    this.context.resetMetrics();
  }

  private toolSchemaTokens(): number {
    return estimateToolSchemaTokens(this.deps.tools.listSchemas());
  }

  getContextStats(): ContextStats {
    return this.context.getStats(this.systemPrompt, this.toolSchemaTokens(), this.activeModelRef, this.totalSessionTokens, this.pinKey);
  }

  queueSteering(message: string): void {
    if (message.trim()) {
      this.steeringQueue.push(message.trim());
    }
  }

  abort(): void {
    this.runAbort?.abort();
    this.activeAbort?.abort();
    if (this.depth === 0) for (const a of this.deps.running!.values()) a.abort();
  }

  /** Stops one queued or running subagent; false when no such agent is active. */
  stopSubagent(id: string): boolean {
    const child = this.deps.running!.get(id);
    if (!child) return false;
    child.abort();
    return true;
  }

  setWriteScope(scope: string[] | null, bashReadOnly = false): void {
    this.writeScope = scope;
    this.bashReadOnly = scope !== null && bashReadOnly;
  }

  getBashReadOnly(): boolean {
    return this.bashReadOnly || (this.options.parent?.getBashReadOnly() ?? false);
  }

  getWriteScope(): string[] | null {
    return this.writeScope ?? this.options.parent?.getWriteScope() ?? null;
  }

  spawn(profileOrName: AgentProfile | string, overrides: SpawnOverrides = {}): Agent {
    const profile =
      typeof profileOrName === "string" ? this.deps.profiles!.get(profileOrName) : profileOrName;
    if (!profile) {
      const known = Array.from(this.deps.profiles!.keys()).filter((n) => n !== "main").join(", ");
      throw new Error(`Unknown agent profile "${String(profileOrName)}". Available: ${known}`);
    }

    const limits = this.deps.config.limits.agent;
    const childDepth = this.depth + 1;
    const canSpawn = childDepth < limits.maxSubAgentDepth;
    const tools = this.deps.tools.scoped((t) => scopeAllows(profile.tools, t, true, canSpawn));

    const child = new Agent(
      {
        ...this.deps,
        events: new EventBus(),
        tools,
        config: {
          ...this.deps.config,
          workspaceRoot: overrides.workspaceRoot ?? this.deps.config.workspaceRoot,
          limits: {
            ...this.deps.config.limits,
            agent: { ...limits, maxStepsPerTurn: overrides.maxSteps ?? profile.maxSteps ?? limits.subAgentMaxSteps },
          },
        },
        store: new SessionStore(this.deps.config.workspaceRoot, undefined, { persist: false }),
      },
      overrides.modelRef ?? profile.model ?? (profile.preferFast && this.activeModelRef.providerId === "auto" ? { providerId: "auto", modelId: "fast" } : this.activeModelRef),
      {
        profile,
        depth: childDepth,
        cwd: overrides.cwd ?? this.cwd,
        attributionNodeId: overrides.attributionNodeId,
        parentEvents: this.deps.events,
        parent: this,
        description: overrides.description,
        logSessionId: this.options.logSessionId ?? this.deps.store.sessionId,
      }
    );
    if (profile.name === "reviewer") child.setWriteScope([], true);
    return child;
  }

  async run(prompt: string, signal?: AbortSignal): Promise<AgentResult> {
    if (this.status !== "idle") throw new Error(`Agent ${this.id} already ran (status: ${this.status}).`);
    const base = { id: this.id, name: this.name };
    const parentEvents = this.options.parentEvents;
    let tokens = 0;

    const fail = (error: string, aborted = false, status: AgentStatus = "failed"): AgentResult => {
      this.status = aborted ? "aborted" : status;
      return { ...base, ok: false, finalText: "", steps: 0, totalTokens: tokens, aborted, error };
    };

    const stop = new AbortController();
    this.runAbort = stop;
    const onAbort = () => this.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) stop.abort();
    this.deps.running!.set(this.id, this);
    parentEvents?.emit({ type: "subagent_queued", ...base });

    let result: AgentResult;
    let release: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      release = await this.deps.limiter!.acquire(stop.signal);
      if (stop.signal.aborted) throw new Error("aborted");
    } catch {
      release?.();
      release = undefined;
    }

    if (!release) {
      result = fail("aborted", true);
    } else {
      this.status = "running";
      parentEvents?.emit({
        type: "subagent_start",
        ...base,
        subagentType: this.profile.name,
        description: this.options.description ?? prompt.slice(0, 60),
      });
      unsubscribe = this.deps.events.subscribe((ev) => {
        if (ev.type === "tool_call_start") {
          parentEvents?.emit({ type: "subagent_progress", ...base, message: describeToolCall(ev.toolCall) });
        } else if (ev.type === "usage") {
          tokens += ev.usage.promptTokens + ev.usage.completionTokens;
        } else if (ev.type === "warning" || ev.type === "error") {
          parentEvents?.emit({ type: "warning", message: `[${this.name}] ${ev.message}` });
        }
      });
      try {
        const r = await this.runTurn(prompt);
        const hasReport = r.finalText.trim().length > 0;
        this.status = r.aborted ? "aborted" : hasReport ? "done" : "failed";
        result = {
          ...base,
          ok: !r.aborted && hasReport,
          finalText: r.finalText,
          steps: r.steps,
          totalTokens: tokens,
          aborted: r.aborted,
          error: r.aborted ? "aborted" : hasReport ? undefined : "no final report produced",
        };
      } catch (err) {
        result = fail(err instanceof Error ? err.message : String(err));
      }
    }
    signal?.removeEventListener("abort", onAbort);
    unsubscribe?.();
    release?.();
    this.deps.running!.delete(this.id);
    this.runAbort = null;

    const cap = this.deps.config.limits.agent.subAgentReportMaxChars;
    if (result.finalText.length > cap) {
      result.finalText = `${result.finalText.slice(0, cap)}\n... [report truncated: ${result.finalText.length - cap} chars omitted]`;
    }
    this.options.parent?.addTokens(tokens);
    // Keep every subagent transcript, grouped under the session that spawned it.
    const logPath = release ? this.dumpTranscript() : undefined;
    if (!result.ok && !result.aborted && logPath) {
      result.error = `${result.error ?? "failed"} (transcript: ${logPath})`;
    }

    parentEvents?.emit({
      type: "subagent_end",
      ...base,
      ok: result.ok,
      aborted: result.aborted,
      steps: result.steps,
      totalTokens: result.totalTokens,
      report: result.ok ? result.finalText : result.error,
      transcript: logPath,
    });
    return result;
  }

  private dumpTranscript(): string | undefined {
    try {
      const dir = getSubagentLogsDir(this.options.logSessionId ?? this.deps.store.sessionId);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${this.name}-${Date.now()}.jsonl`);
      writeFileSync(file, this.deps.store.getAllEntries().map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
      return file;
    } catch (err) {
      reportProblem("subagent", `The transcript of ${this.name} could not be saved`, err);
      return undefined;
    }
  }

  /**
   * Promotes durable notes extracted at compaction into project memory, through the
   * normal memory permission (prompted once per compaction outside auto mode).
   */
  private async consolidateMemoryNotes(notes: string[], signal: AbortSignal): Promise<string | null> {
    if (!this.deps.config.compaction.consolidateMemory) return "memory consolidation is disabled";
    const perm = await this.deps.permissions.check(
      {
        toolName: "memory_write",
        mutating: true,
        summary: `Persist ${notes.length} durable note(s) from compaction into project memory`,
        ruleKey: "memory_write(compaction)",
      },
      undefined,
      signal
    );
    if (!perm.allowed) return perm.reason ?? "memory consolidation was denied";
    try {
      await updateMemory("project", this.deps.config.workspaceRoot, this.deps.config.limits.memory, {
        kind: "append",
        section: "Consolidated",
        notes,
      });
    } catch {
      return "the memory file could not be written";
    }
    return null;
  }

  /** After compaction the prompt is rebuilt anyway, so it is safe to fold in memory and todos. */
  private afterCompaction(): void {
    this.reloadProjectMemory();
    if (this.todoState.current) {
      this.pendingNotes.push(`[System] Todo list carried across compaction:\n${this.todoState.current}`);
    }
  }

  /** Queues task-board entries written by other agents since this agent last looked. */
  private injectSharedMemory(): void {
    const shared = this.deps.shared!;
    const changes = shared.changesSince(this.name, this.sharedSeen);
    this.sharedSeen = shared.currentVersion();
    if (changes.length > 0) {
      const lines = changes.map((e) => `- ${e.key}: ${e.value} (by ${e.agent})`);
      this.pendingNotes.push(`[Shared task memory — notes posted by other agents on this task]\n${lines.join("\n")}`);
    }
  }

  async manualCompact(focus?: string): Promise<string> {
    if (reconstructActiveMessages(this.deps.store).length === 0) return "Nothing to compact yet.";

    const controller = new AbortController();
    this.activeAbort = controller;
    try {
      const result = await this.context.compact({
        systemPrompt: this.systemPrompt,
        toolTokens: this.toolSchemaTokens(),
        modelRef: this.activeModelRef,
        signal: controller.signal,
        pinKey: this.pinKey,
        reason: "manual",
        focus,
      });
      if (!result.compacted || !result.payload) {
        return result.thrashingError ?? result.message ?? "Session is already compact.";
      }
      this.afterCompaction();
      return `Compacted context: ${result.payload.preTokens} -> ${result.payload.postTokens} tokens.`;
    } finally {
      this.activeAbort = null;
    }
  }

  private drainSteering(): void {
    while (this.steeringQueue.length > 0) {
      const steerMsg = this.steeringQueue.shift()!;
      this.deps.store.append("user_message", { content: `[User Steering]\n${steerMsg}` });
    }
  }

  async runTurn(userPrompt: string): Promise<{ finalText: string; steps: number; aborted: boolean }> {
    if (this.activeAbort) throw new Error("Agent is already running; wait for it to finish or abort it first.");
    const controller = new AbortController();
    this.activeAbort = controller;
    const { events, config, store } = this.deps;
    // Memory written last turn is folded in here: one prompt-prefix change per turn
    // instead of one per step, so the provider cache survives the rest of the turn.
    // The project state block is built once per turn and kept for its steps, so the prompt prefix stays stable.
    if (this.depth === 0 && this.profile.projectContext) {
      this.stateBlock = this.safeProjectState();
      this.reloadProjectMemory();
    } else if (this.memoryStale) this.reloadProjectMemory();
    events.emit({ type: "turn_start", prompt: userPrompt });

    const envTag = buildDynamicTurnContext(this.cwd);
    let hookContext = "";
    if (this.depth === 0 && config.hooks?.userPromptSubmit.length) {
      const hook = await runHookEvent(config.hooks.userPromptSubmit, "userPromptSubmit", { prompt: userPrompt }, this.cwd);
      const lines = hook.blocked ? [hook.blocked, ...hook.notes] : hook.notes;
      if (lines.length) hookContext = `\n[userPromptSubmit hook]\n${lines.join("\n")}`;
    }
    store.append("user_message", { content: `${envTag}\n${userPrompt}${hookContext}` });

    this.deps.router.markCacheBreak(this.pinKey, "low");
    const maxSteps = config.limits.agent.maxStepsPerTurn;
    let steps = 0;
    let finalText = "";
    let lastErrorSignature = "";
    let identicalErrorStreak = 0;
    let emptyRetries = 0;
    let turnTokens = 0;
    this.childTokens = 0;
    let stopHookRan = false;
    let verifyRounds = 0;
    let guardHits = 0;
    this.loopDetector.reset();
    this.editedThisTurn = false;
    this.turnChecks = null;
    const todosDoneBefore = this.doneTodos();
    const tokenBudget = config.limits.agent.maxTokensPerTurn;
    let completedNaturally = false;

    try {
      while (maxSteps === 0 || steps < maxSteps) {
        if (tokenBudget > 0 && turnTokens + this.childTokens >= tokenBudget) {
          events.emit({ type: "warning", message: `Token budget for this turn reached (${turnTokens + this.childTokens}/${tokenBudget}). Send another message to continue.` });
          break;
        }
        if (controller.signal.aborted) {
          events.emit({ type: "turn_end", steps, aborted: true });
          return { finalText, steps, aborted: true };
        }
        steps++;
        this.injectSharedMemory();
        const isLastStep = steps === maxSteps;
        if (isLastStep && maxSteps > 1) {
          this.pendingNotes.push(
            "[System] Step budget reached. Do not call tools. Reply now with a final report of what is done and what remains."
          );
        }

        const modelSpec = this.deps.router.specFor(this.activeModelRef, this.pinKey);
        const toolsEnabled = !isLastStep || maxSteps === 1;
        const toolTokens = toolsEnabled ? this.toolSchemaTokens() : 0;

        const prepared = await this.context.prepare({
          systemPrompt: this.systemPrompt,
          toolTokens,
          modelRef: this.activeModelRef,
          signal: controller.signal,
          pinKey: this.pinKey,
        });
        if (prepared.error) {
          events.emit({ type: "error", message: prepared.error });
          break;
        }
        if (prepared.compacted) this.afterCompaction();

        const requestMessages: ChatMessage[] = [{ role: "system", content: this.systemPrompt }, ...prepared.messages];
        if (this.pendingNotes.length > 0) {
          requestMessages.push({ role: "user", content: this.pendingNotes.join("\n") });
          this.pendingNotes = [];
        }
        const rawEstimate = this.context.rawEstimate(this.systemPrompt, prepared.messages, toolTokens);

        const { assistantText, thinkingText, toolCalls, usage, finishReason } = await this.streamWithOverflowRecovery(
          requestMessages,
          modelSpec,
          controller.signal,
          toolsEnabled,
          toolTokens
        );

        if (usage) {
          this.context.recordUsage(usage, rawEstimate);
          this.totalSessionTokens += usage.promptTokens + usage.completionTokens;
          turnTokens += usage.promptTokens + usage.completionTokens;
          recordUsage({
            ts: Date.now(),
            sessionId: this.options.logSessionId ?? store.sessionId,
            agent: this.name,
            provider: this.activeModelRef.providerId,
            model: this.activeModelRef.modelId,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
          });
          events.emit({
            type: "usage",
            usage,
            contextTokens: usage.promptTokens,
            contextWindow: modelSpec.contextWindow,
          });
        }

        if (finishReason === "length" && toolCalls.length > 0) {
          store.append("assistant_message", { content: assistantText, thinking: thinkingText || undefined }, usage);
          this.pendingNotes.push(
            "[System Guard] Your response hit the output token limit and its tool calls were discarded. Retry with smaller steps, for example write large files in several parts."
          );
          finalText = assistantText;
          continue;
        }

        if (!assistantText.trim() && toolCalls.length === 0 && emptyRetries < 1 && !controller.signal.aborted) {
          emptyRetries++;
          this.pendingNotes.push("[System] Your last response was empty. Continue the task, or state that it is complete.");
          continue;
        }

        const assistantNode = store.append(
          "assistant_message",
          {
            content: assistantText,
            thinking: thinkingText || undefined,
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          },
          usage
        );

        finalText = assistantText;

        if (toolCalls.length === 0) {
          this.context.resetThrashingCounter();
          if (this.steeringQueue.length > 0 && !controller.signal.aborted) {
            this.drainSteering();
            continue;
          }
          if (!stopHookRan && this.depth === 0 && config.hooks?.stop.length && !controller.signal.aborted) {
            stopHookRan = true;
            const stop = await runHookEvent(config.hooks.stop, "stop", { finalText }, this.cwd);
            if (stop.blocked) {
              store.append("user_message", { content: `[stop hook] ${stop.blocked}` });
              continue;
            }
          }
          if (this.shouldVerify(verifyRounds, controller.signal)) {
            verifyRounds++;
            const failure = await this.verifyEdits(controller.signal);
            if (failure) {
              store.append("user_message", { content: `[verify] The checks failed after your edits. Fix the problems, then finish.\n${failure}` });
              continue;
            }
          }
          completedNaturally = true;
          break;
        }

        // Pending Tool-Result Invariant: if token budget was exhausted on this model turn,
        // still record an error tool_result for every pending tool call so history stays valid.
        if (tokenBudget > 0 && turnTokens + this.childTokens >= tokenBudget) {
          for (const tc of toolCalls) {
            const msg = "Not run: token budget exhausted.";
            events.emit({ type: "tool_call_start", toolCall: tc });
            store.append("tool_result", {
              toolCallId: tc.id,
              toolName: tc.name,
              content: msg,
              isError: true,
              args: {},
            });
            events.emit({ type: "tool_call_end", toolCall: tc, ok: false, output: msg, durationMs: 0 });
          }
          events.emit({ type: "warning", message: `Token budget for this turn reached (${turnTokens + this.childTokens}/${tokenBudget}). Send another message to continue.` });
          break;
        }

        let madeProgress = false;
        const attributionId = this.options.attributionNodeId ?? assistantNode.id;
        const canSpawn = this.depth < config.limits.agent.maxSubAgentDepth;

        const buildToolCtx = (tc: ToolCall): ToolExecutionContext => ({
          workspaceRoot: config.workspaceRoot,
          cwd: this.cwd,
          setCwd: (next) => {
            this.cwd = next;
          },
          config,
          checkpoints: this.deps.checkpoints,
          sessionNodeId: attributionId,
          sessionId: store.sessionId,
          toolCallId: tc.id,
          events,
          signal: controller.signal,
          onOutputDelta: (chunk) => {
            events.emit({ type: "tool_output_delta", toolCallId: tc.id, chunk });
          },
          fileState: this.fileState,
          agentName: this.depth > 0 ? this.name : undefined,
          askUser: this.depth === 0 ? this.deps.askUser : undefined,
          getPermissionMode: () => this.deps.permissions.getMode(),
          setPermissionMode: (mode) => this.deps.permissions.setMode(mode),
          sharedMemory: this.deps.shared,
          todos: this.todoState,
          writeScope: this.getWriteScope() ?? undefined,
          bashReadOnly: this.getBashReadOnly() || undefined,
          spawnSubAgent: canSpawn
            ? async (req) => {
                let wt: Worktree | undefined;
                try {
                  if (req.isolation === "worktree") {
                    wt = await createWorktree(config.workspaceRoot, `agent-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`);
                  }
                  const childType = req.subagentType ?? "explore";
                  if (!wt && childType !== "reviewer" && this.deps.profiles!.get(childType)?.tools !== "readonly") this.editedThisTurn = true;
                  const res = await this.spawn(req.subagentType ?? "explore", {
                    description: req.description,
                    attributionNodeId: attributionId,
                    ...(wt ? { workspaceRoot: wt.path, cwd: wt.path } : {}),
                  }).run(req.prompt, req.signal ?? controller.signal);
                  const outcome = wt ? await finishWorktree(wt) : undefined;
                  return outcome ? { ...res, worktree: outcome.summary } : res;
                } catch (err) {
                  if (wt) await finishWorktree(wt).catch(() => undefined);
                  return {
                    ok: false,
                    finalText: "",
                    steps: 0,
                    totalTokens: 0,
                    aborted: false,
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              }
            : undefined,
        });

        const finalizeToolCall = (tc: ToolCall, parsedArgs: Record<string, unknown>, result: ToolResult, durationMs: number) => {
          if (tc.name === "memory_write" && result.ok) this.markMemoryStale();
          if (result.ok && result.modifiedFile) {
            this.editedThisTurn = true;
            madeProgress = true;
          }

          store.append("tool_result", {
            toolCallId: tc.id,
            toolName: tc.name,
            content: result.output,
            isError: !result.ok,
            args: parsedArgs,
          });
          events.emit({
            type: "tool_call_end",
            toolCall: tc,
            ok: result.ok,
            output: result.output,
            diff: result.diff,
            durationMs,
          });

          this.loopDetector.record(tc.name, tc.arguments, parsedArgs, result.ok);
          if (!result.ok) {
            const sig = `${tc.name}::${tc.arguments}::${result.output.slice(0, 120)}`;
            if (sig === lastErrorSignature) {
              identicalErrorStreak++;
            } else {
              lastErrorSignature = sig;
              identicalErrorStreak = 1;
            }
          } else {
            identicalErrorStreak = 0;
            lastErrorSignature = "";
          }
        };

        interface GatedEntry {
          tc: ToolCall;
          ctx: ToolExecutionContext;
          start: number;
          gate: ToolGateResult;
        }
        const cancelled = (): ToolResult => ({ ok: false, output: "[Cancelled by user]" });

        const gateOne = async (tc: ToolCall): Promise<GatedEntry> => {
          const start = Date.now();
          events.emit({ type: "tool_call_start", toolCall: tc });
          const ctx = buildToolCtx(tc);
          const gate: ToolGateResult = controller.signal.aborted
            ? { ok: false, name: tc.name, parsedArgs: {}, result: cancelled() }
            : await this.deps.tools.prepareAndGate(tc.name, tc.arguments, ctx, this.deps.permissions);
          return { tc, ctx, start, gate };
        };

        const runOne = async ({ gate, ctx }: GatedEntry): Promise<ToolResult> => {
          if (!gate.ok) return gate.result;
          return controller.signal.aborted ? cancelled() : this.deps.tools.runApproved(gate, ctx);
        };

        const hasMutating = toolCalls.some((tc) => this.deps.tools.get(tc.name)?.mutating !== false);
        if (hasMutating) {
          // A mutating call can change what later calls in the batch depend on (working directory,
          // permission mode), so each call is gated only after the previous one has finished.
          for (const tc of toolCalls) {
            const entry = await gateOne(tc);
            const result = await runOne(entry);
            finalizeToolCall(tc, entry.gate.parsedArgs, result, Date.now() - entry.start);
          }
        } else {
          // Read-only batches run concurrently. Gating stays one-by-one so approval prompts never
          // race, and tool_results are recorded in call order.
          const gated: GatedEntry[] = [];
          for (const tc of toolCalls) gated.push(await gateOne(tc));
          const executed = await Promise.all(
            gated.map(async (entry) => ({ entry, result: await runOne(entry), durationMs: Date.now() - entry.start }))
          );
          for (const { entry, result, durationMs } of executed) {
            finalizeToolCall(entry.tc, entry.gate.parsedArgs, result, durationMs);
          }
        }

        const guardThreshold = config.limits.agent.identicalErrorGuardThreshold;
        if (identicalErrorStreak >= guardThreshold) {
          store.append("user_message", {
            content: `[System Guard] You repeated the same failing tool call ${guardThreshold} times. Change your approach, inspect the error carefully, or ask the user for guidance.`,
          });
          identicalErrorStreak = 0;
          guardHits++;
        }

        const loopNote = this.loopDetector.check();
        if (loopNote) {
          this.pendingNotes.push(`[System Guard] ${loopNote}`);
          guardHits++;
        }
        if (madeProgress) guardHits = 0;
        const maxGuardHits = config.limits.agent.maxGuardHitsPerTurn;
        if (maxGuardHits > 0 && guardHits >= maxGuardHits) {
          events.emit({ type: "warning", message: `Stopped after ${steps} steps: the agent kept repeating calls that make no progress. Send a message to steer it.` });
          break;
        }

        this.drainSteering();
      }

      if (!completedNaturally && !controller.signal.aborted && maxSteps > 0 && steps >= maxSteps) {
        events.emit({
          type: "warning",
          message: `Reached maximum steps per turn (${maxSteps}). Send another message to continue.`,
        });
      }

      events.emit({ type: "turn_end", steps, aborted: controller.signal.aborted });
      await this.logProgress(userPrompt, finalText, controller.signal.aborted ? "stopped" : completedNaturally ? "finished" : "failed", todosDoneBefore);
      return { finalText, steps, aborted: controller.signal.aborted };
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        events.emit({ type: "turn_end", steps, aborted: true });
        await this.logProgress(userPrompt, finalText, "stopped", todosDoneBefore);
        return { finalText, steps, aborted: true };
      }
      await this.logProgress(userPrompt, finalText, "failed", todosDoneBefore);
      throw err;
    } finally {
      this.activeAbort = null;
    }
  }

  private safeProjectState(): string {
    try {
      return buildProjectState(this.deps.config.workspaceRoot, this.deps.store.sessionId, listBackground(), Date.now());
    } catch {
      return "";
    }
  }

  private doneTodos(): number {
    return Number(/^Todos \((\d+)\//.exec(this.todoState.current)?.[1] ?? 0);
  }

  /** After a turn that changed something, refreshes this thread's line under "Recent work" in the project memory. */
  private async logProgress(userPrompt: string, answer: string, outcome: TurnOutcome, todosDoneBefore: number): Promise<void> {
    const { config, store } = this.deps;
    if (this.depth !== 0 || !this.profile.projectContext || !config.recordProgress || userPrompt.startsWith("# AI-DLC stage:")) return;
    if (!(this.editedThisTurn || this.doneTodos() > todosDoneBefore || this.turnChecks === false)) return;
    try {
      const thread = threadOf(store.sessionId, Date.now(), store.getAllEntries());
      const note = progressLine(thread, config.workspaceRoot, answer, outcome, this.turnChecks, Date.now());
      await recordProgress(config.workspaceRoot, config.limits.memory, progressMarker(store.sessionId), note);
    } catch (err) {
      reportProblem("memory", "The progress log in the project memory could not be updated", err);
    }
  }

  private shouldVerify(rounds: number, signal: AbortSignal): boolean {
    return this.depth === 0 && this.editedThisTurn && rounds < 2 && !signal.aborted && this.getWriteScope() === null;
  }

  private async verifyEdits(signal: AbortSignal): Promise<string | null> {
    const { config, events } = this.deps;
    const commands = resolveVerifyCommands(config.verify, this.cwd);
    if (commands.length === 0) return null;
    if (config.verify === "auto" && scriptsChangedByAgent(this.cwd, this.deps.checkpoints)) {
      // The checks would now run commands the model wrote, so they need the same approval as bash.
      for (const command of commands) {
        const perm = await this.deps.permissions.check(
          { toolName: "bash", mutating: true, summary: `bash(${command}) [package.json scripts were changed by the agent]`, ruleKey: `bash(${command})` },
          command,
          signal,
          { events }
        );
        if (!perm.allowed) {
          events.emit({ type: "warning", message: `Checks skipped: the agent changed the package.json scripts, so "${command}" needs your approval.` });
          return null;
        }
      }
    }
    events.emit({ type: "info", message: `Verifying: ${commands.join(", ")}` });
    const res = await runVerify(commands, this.cwd, signal, (spec) => sandboxCommand(spec, config, config.workspaceRoot));
    events.emit(res.ok ? { type: "info", message: "Verification passed." } : { type: "warning", message: "Verification failed; sending the output back to the model." });
    this.turnChecks = res.ok;
    return res.ok ? null : res.report;
  }

  private async streamWithOverflowRecovery(
    messages: ChatMessage[],
    modelSpec: { contextWindow: number; maxOutputTokens: number },
    signal: AbortSignal,
    toolsEnabled: boolean,
    toolTokens: number,
    retriedOverflow = false
  ): Promise<StreamedResponse> {
    const { events, config, store } = this.deps;
    try {
      return await streamModelResponse(
        this.deps.router,
        events,
        this.activeModelRef,
        {
          messages,
          tools: toolsEnabled ? this.deps.tools.listSchemas() : undefined,
          maxTokens: Math.min(modelSpec.maxOutputTokens, config.limits.agent.maxOutputTokensPerTurn),
        },
        signal,
        { pinKey: this.pinKey }
      );
    } catch (err) {
      if (!(err instanceof ProviderHttpError && err.isContextOverflow) || retriedOverflow) throw err;

      events.emit({
        type: "warning",
        message: "Provider reported context length overflow; triggering emergency compaction...",
      });
      const res = await this.context.compact({
        systemPrompt: this.systemPrompt,
        toolTokens,
        modelRef: this.activeModelRef,
        signal,
        pinKey: this.pinKey,
        reason: "overflow",
      });
      if (!res.compacted) throw err;
      this.afterCompaction();
      const compacted: ChatMessage[] = [{ role: "system", content: this.systemPrompt }, ...reconstructActiveMessages(store)];
      if (this.pendingNotes.length > 0) {
        compacted.push({ role: "user", content: this.pendingNotes.join("\n") });
        this.pendingNotes = [];
      }
      return this.streamWithOverflowRecovery(compacted, modelSpec, signal, toolsEnabled, toolTokens, true);
    }
  }
}
