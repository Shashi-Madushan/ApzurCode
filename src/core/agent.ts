import { ContextCompactor } from "../context/compactor.ts";
import { pruneMessagesDeterministically } from "../context/pruner.ts";
import { computeEffectiveWindow, estimateConversationTokens } from "../context/token-counter.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ModelRouter } from "../providers/router.ts";
import { ProviderHttpError } from "../providers/types.ts";
import { loadProjectMemory } from "../session/project-memory.ts";
import { SessionStore } from "../session/store.ts";
import { reconstructActiveMessages } from "../session/tree.ts";
import type { CheckpointManager } from "../tools/checkpoints.ts";
import type { PermissionEngine } from "../tools/permissions.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { SubAgentOutcome, ToolDefinition } from "../tools/types.ts";
import { EventBus } from "./events.ts";
import { buildDynamicTurnContext, buildSystemPrompt } from "./prompt-builder.ts";
import { loadProfiles, MAIN_PROFILE, type AgentProfile, type ToolScope } from "./profiles.ts";
import { Semaphore } from "./semaphore.ts";
import type { AgentConfig, ChatMessage, ProviderModelRef, TokenUsage, ToolCall } from "./types.ts";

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
  askUser?: (question: string) => Promise<string>;
}

export interface AgentOptions {
  profile?: AgentProfile;
  cwd?: string;
  depth?: number;
  attributionNodeId?: string;
  parentEvents?: EventBus;
  name?: string;
  description?: string;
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
  attributionNodeId?: string;
}

export type AgentStatus = "idle" | "running" | "done" | "failed" | "aborted";

const CHILD_EXCLUDED_TOOLS = new Set(["ask_user", "exit_plan_mode"]);
let agentCounter = 0;

function scopeAllows(scope: ToolScope, tool: ToolDefinition, isChild: boolean, canSpawn: boolean): boolean {
  if (tool.name === "task") return canSpawn && (scope === "all" || (Array.isArray(scope) && scope.includes("task")));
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
  private compactor: ContextCompactor;
  private systemPrompt: string;
  private cwd: string;
  private activeModelRef: ProviderModelRef;
  private steeringQueue: string[] = [];
  private activeAbort: AbortController | null = null;
  private lastKnownPromptTokens = 0;
  private totalSessionTokens = 0;
  private fileState = new Map<string, number>();

  constructor(deps: AgentDeps, initialModelRef?: ProviderModelRef, opts: AgentOptions = {}) {
    this.deps = {
      ...deps,
      profiles: deps.profiles ?? loadProfiles(deps.config.workspaceRoot),
      limiter: deps.limiter ?? new Semaphore(deps.config.limits.agent.maxParallelSubAgents),
    };
    this.options = opts;
    this.profile = opts.profile ?? MAIN_PROFILE;
    this.depth = opts.depth ?? 0;
    this.id = this.depth === 0 ? "main" : `agent_${++agentCounter}`;
    this.name = opts.name ?? (this.depth === 0 ? "main" : `${this.profile.name}-${agentCounter}`);
    this.compactor = new ContextCompactor(deps.router, this.deps.events);
    this.cwd = opts.cwd ?? deps.config.workspaceRoot;
    this.activeModelRef = initialModelRef ?? deps.registry.getPrimaryRef();
    this.systemPrompt = this.buildPrompt();
  }

  private buildPrompt(): string {
    const projectCtx = loadProjectMemory(this.deps.config.workspaceRoot, this.deps.config.limits.memory);
    return buildSystemPrompt(this.profile, projectCtx);
  }

  getProfiles(): AgentProfile[] {
    return Array.from(this.deps.profiles!.values());
  }

  getActiveModelRef(): ProviderModelRef {
    return this.activeModelRef;
  }

  setActiveModelRef(ref: ProviderModelRef): void {
    this.activeModelRef = ref;
    this.deps.store.append("model_change", ref);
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
  }

  resetContextMetrics(): void {
    this.lastKnownPromptTokens = 0;
  }

  getContextStats(): { tokens: number; contextWindow: number; effectiveWindow: number; ratio: number; totalTokens: number } {
    const spec = this.deps.registry.getModelSpec(this.activeModelRef.providerId, this.activeModelRef.modelId);
    const messages = reconstructActiveMessages(this.deps.store);
    const estimated = estimateConversationTokens(this.systemPrompt, messages);
    const tokens = Math.max(estimated, this.lastKnownPromptTokens);
    const effectiveWindow = computeEffectiveWindow(spec.contextWindow, spec.maxOutputTokens);
    return {
      tokens,
      contextWindow: spec.contextWindow,
      effectiveWindow,
      ratio: Math.min(1, tokens / effectiveWindow),
      totalTokens: this.totalSessionTokens,
    };
  }

  queueSteering(message: string): void {
    if (message.trim()) {
      this.steeringQueue.push(message.trim());
    }
  }

  abort(): void {
    this.activeAbort?.abort();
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

    return new Agent(
      {
        ...this.deps,
        events: new EventBus(),
        tools,
        config: {
          ...this.deps.config,
          maxStepsPerTurn: overrides.maxSteps ?? profile.maxSteps ?? limits.subAgentMaxSteps,
        },
        store: new SessionStore(this.deps.config.workspaceRoot, undefined, { persist: false }),
      },
      overrides.modelRef ?? profile.model ?? this.activeModelRef,
      {
        profile,
        depth: childDepth,
        cwd: overrides.cwd ?? this.cwd,
        attributionNodeId: overrides.attributionNodeId,
        parentEvents: this.deps.events,
        description: overrides.description,
      }
    );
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

    parentEvents?.emit({ type: "subagent_queued", ...base });
    let release: () => void;
    try {
      release = await this.deps.limiter!.acquire(signal);
    } catch {
      return fail("aborted", true);
    }

    this.status = "running";
    parentEvents?.emit({
      type: "subagent_start",
      ...base,
      subagentType: this.profile.name,
      description: this.options.description ?? prompt.slice(0, 60),
    });

    const unsubscribe = this.deps.events.subscribe((ev) => {
      if (ev.type === "tool_call_start") {
        parentEvents?.emit({ type: "subagent_progress", ...base, message: ev.toolCall.name });
      } else if (ev.type === "usage") {
        tokens += ev.usage.promptTokens + ev.usage.completionTokens;
      } else if (ev.type === "warning" || ev.type === "error") {
        parentEvents?.emit({ type: "warning", message: `[${this.name}] ${ev.message}` });
      }
    });
    const onAbort = () => this.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    let result: AgentResult;
    try {
      if (signal?.aborted) {
        result = fail("aborted", true);
      } else {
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
      }
    } catch (err) {
      result = fail(err instanceof Error ? err.message : String(err));
    } finally {
      signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      release();
    }

    parentEvents?.emit({
      type: "subagent_end",
      ...base,
      ok: result.ok,
      steps: result.steps,
      totalTokens: result.totalTokens,
    });
    return result;
  }

  async manualCompact(focus?: string): Promise<string> {
    const spec = this.deps.registry.getModelSpec(this.activeModelRef.providerId, this.activeModelRef.modelId);
    const messages = reconstructActiveMessages(this.deps.store);
    if (messages.length === 0) return "Nothing to compact yet.";

    const controller = new AbortController();
    this.activeAbort = controller;
    try {
      const result = await this.compactor.compact({
        store: this.deps.store,
        messages,
        systemPrompt: this.systemPrompt,
        compactionModelRef: this.deps.registry.getCompactionRef(),
        contextWindow: spec.contextWindow,
        maxOutputTokens: spec.maxOutputTokens,
        config: this.deps.config,
        checkpoints: this.deps.checkpoints,
        reason: "manual",
        focus,
        signal: controller.signal,
      });
      if (!result.compacted || !result.payload) {
        return result.thrashingError ?? "Session is already compact.";
      }
      this.lastKnownPromptTokens = result.payload.postTokens;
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
    const controller = new AbortController();
    this.activeAbort = controller;
    const { events, config, store } = this.deps;
    events.emit({ type: "turn_start", prompt: userPrompt });

    const envTag = buildDynamicTurnContext(this.cwd);
    store.append("user_message", { content: `${envTag}\n${userPrompt}` });

    const maxSteps = config.maxStepsPerTurn;
    let steps = 0;
    let finalText = "";
    let lastErrorSignature = "";
    let identicalErrorStreak = 0;
    let emptyRetries = 0;
    let completedNaturally = false;

    try {
      while (steps < maxSteps) {
        if (controller.signal.aborted) {
          events.emit({ type: "turn_end", steps, aborted: true });
          return { finalText, steps, aborted: true };
        }
        steps++;
        const isLastStep = steps === maxSteps;
        if (isLastStep && maxSteps > 1) {
          store.append("user_message", {
            content:
              "[System] Step budget reached. Do not call tools. Reply now with a final report of what is done and what remains.",
          });
        }

        const modelSpec = this.deps.registry.getModelSpec(
          this.activeModelRef.providerId,
          this.activeModelRef.modelId
        );
        const effectiveWindow = computeEffectiveWindow(modelSpec.contextWindow, modelSpec.maxOutputTokens);

        let activeMessages = reconstructActiveMessages(store);
        let estimatedTokens = estimateConversationTokens(this.systemPrompt, activeMessages);

        if (estimatedTokens >= effectiveWindow * config.compaction.pruneThresholdRatio) {
          const cLim = config.limits.compaction;
          const pruned = pruneMessagesDeterministically(
            activeMessages,
            cLim.prunerRecentProtectCount,
            cLim.prunerAgedOutputMaxChars,
            cLim.prunerAgedOutputKeepChars
          );
          activeMessages = pruned.messages;
          estimatedTokens = estimateConversationTokens(this.systemPrompt, activeMessages);
        }

        if (config.compaction.autoCompact && estimatedTokens >= effectiveWindow * config.compaction.compactThresholdRatio) {
          const compactRes = await this.compactor.compact({
            store,
            messages: activeMessages,
            systemPrompt: this.systemPrompt,
            compactionModelRef: this.deps.registry.getCompactionRef(),
            contextWindow: modelSpec.contextWindow,
            maxOutputTokens: modelSpec.maxOutputTokens,
            config,
            checkpoints: this.deps.checkpoints,
            reason: "auto",
            signal: controller.signal,
          });
          if (compactRes.thrashingError) {
            events.emit({ type: "error", message: compactRes.thrashingError });
            break;
          }
          if (compactRes.compacted) {
            if (compactRes.payload) this.lastKnownPromptTokens = compactRes.payload.postTokens;
            this.reloadProjectMemory();
            activeMessages = reconstructActiveMessages(store);
          }
        }

        const requestMessages: ChatMessage[] = [{ role: "system", content: this.systemPrompt }, ...activeMessages];
        const { assistantText, thinkingText, toolCalls, usage, finishReason } = await this.invokeModelWithOverflowRecovery(
          requestMessages,
          modelSpec,
          controller.signal,
          !isLastStep || maxSteps === 1
        );

        if (usage) {
          this.lastKnownPromptTokens = usage.promptTokens;
          this.totalSessionTokens += usage.promptTokens + usage.completionTokens;
          events.emit({
            type: "usage",
            usage,
            contextTokens: usage.promptTokens,
            contextWindow: modelSpec.contextWindow,
          });
        }

        if (finishReason === "length" && toolCalls.length > 0) {
          store.append("assistant_message", { content: assistantText, thinking: thinkingText || undefined }, usage);
          store.append("user_message", {
            content:
              "[System Guard] Your response hit the output token limit and its tool calls were discarded. Retry with smaller steps, for example write large files in several parts.",
          });
          finalText = assistantText;
          continue;
        }

        if (!assistantText.trim() && toolCalls.length === 0 && emptyRetries < 1 && !controller.signal.aborted) {
          emptyRetries++;
          store.append("user_message", {
            content: "[System] Your last response was empty. Continue the task, or state that it is complete.",
          });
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
          this.compactor.resetThrashingCounter();
          if (this.steeringQueue.length > 0 && !controller.signal.aborted) {
            this.drainSteering();
            continue;
          }
          completedNaturally = true;
          break;
        }

        const hasMutating = toolCalls.some((tc) => this.deps.tools.get(tc.name)?.mutating !== false);

        const runOneTool = async (tc: ToolCall) => {
          const start = Date.now();
          events.emit({ type: "tool_call_start", toolCall: tc });
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = tc.arguments.trim() ? (JSON.parse(tc.arguments) as Record<string, unknown>) : {};
          } catch {
            parsedArgs = {};
          }

          if (controller.signal.aborted) {
            const cancelled = { ok: false, output: "[Cancelled by user]" };
            store.append("tool_result", {
              toolCallId: tc.id,
              toolName: tc.name,
              content: cancelled.output,
              isError: true,
              args: parsedArgs,
            });
            events.emit({ type: "tool_call_end", toolCall: tc, ok: false, output: cancelled.output, durationMs: 0 });
            return;
          }

          const attributionId = this.options.attributionNodeId ?? assistantNode.id;
          const canSpawn = this.depth < config.limits.agent.maxSubAgentDepth;
          const result = await this.deps.tools.execute(
            tc.name,
            tc.arguments,
            {
              workspaceRoot: config.workspaceRoot,
              cwd: this.cwd,
              setCwd: (next) => {
                this.cwd = next;
              },
              config,
              checkpoints: this.deps.checkpoints,
              sessionNodeId: attributionId,
              signal: controller.signal,
              onOutputDelta: (chunk) => {
                events.emit({ type: "tool_output_delta", toolCallId: tc.id, chunk });
              },
              fileState: this.fileState,
              askUser: this.depth === 0 ? this.deps.askUser : undefined,
              getPermissionMode: () => this.deps.permissions.getMode(),
              setPermissionMode: (mode) => this.deps.permissions.setMode(mode),
              spawnSubAgent: canSpawn
                ? async (req) => {
                    try {
                      return await this.spawn(req.subagentType ?? "explore", {
                        description: req.description,
                        attributionNodeId: attributionId,
                      }).run(req.prompt, controller.signal);
                    } catch (err) {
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
            },
            this.deps.permissions
          );

          const durationMs = Date.now() - start;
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

        if (hasMutating) {
          for (const tc of toolCalls) {
            await runOneTool(tc);
          }
        } else {
          await Promise.all(toolCalls.map((tc) => runOneTool(tc)));
        }

        const guardThreshold = config.limits.agent.identicalErrorGuardThreshold;
        if (identicalErrorStreak >= guardThreshold) {
          store.append("user_message", {
            content: `[System Guard] You repeated the same failing tool call ${guardThreshold} times. Change your approach, inspect the error carefully, or ask the user for guidance.`,
          });
          identicalErrorStreak = 0;
        }

        this.drainSteering();
      }

      if (!completedNaturally && !controller.signal.aborted && steps >= maxSteps) {
        events.emit({
          type: "warning",
          message: `Reached maximum steps per turn (${maxSteps}). Send another message to continue.`,
        });
      }

      events.emit({ type: "turn_end", steps, aborted: controller.signal.aborted });
      return { finalText, steps, aborted: controller.signal.aborted };
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        events.emit({ type: "turn_end", steps, aborted: true });
        return { finalText, steps, aborted: true };
      }
      throw err;
    } finally {
      this.activeAbort = null;
    }
  }

  private async invokeModelWithOverflowRecovery(
    messages: ChatMessage[],
    modelSpec: { contextWindow: number; maxOutputTokens: number; supportsTools: boolean },
    signal: AbortSignal,
    allowTools: boolean,
    retriedOverflow = false
  ): Promise<{
    assistantText: string;
    thinkingText: string;
    toolCalls: ToolCall[];
    usage?: TokenUsage;
    finishReason?: string;
  }> {
    let assistantText = "";
    let thinkingText = "";
    let usage: TokenUsage | undefined;
    let finishReason: string | undefined;
    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();
    const { events, config, store } = this.deps;

    try {
      for await (const { event } of this.deps.router.streamWithFailover(
        this.activeModelRef,
        {
          messages,
          tools: modelSpec.supportsTools && allowTools ? this.deps.tools.listSchemas() : undefined,
          maxTokens: Math.min(modelSpec.maxOutputTokens, config.limits.agent.maxOutputTokensPerTurn),
        },
        signal,
        true
      )) {
        if (event.type === "thinking_delta") {
          thinkingText += event.text;
          events.emit({ type: "thinking_delta", text: event.text });
        } else if (event.type === "text_delta") {
          assistantText += event.text;
          events.emit({ type: "text_delta", text: event.text });
        } else if (event.type === "tool_call_delta") {
          const existing = toolCallMap.get(event.index) ?? {
            id: event.id || `call_${event.index}_${Date.now()}`,
            name: "",
            arguments: "",
          };
          if (event.id) existing.id = event.id;
          if (event.name) existing.name += event.name;
          if (event.argumentsDelta) existing.arguments += event.argumentsDelta;
          toolCallMap.set(event.index, existing);
        } else if (event.type === "usage") {
          usage = event.usage;
        } else if (event.type === "done") {
          finishReason = event.finishReason;
        }
      }
    } catch (err) {
      if (err instanceof ProviderHttpError && err.isContextOverflow && !retriedOverflow) {
        events.emit({
          type: "warning",
          message: "Provider reported context length overflow; triggering emergency compaction...",
        });
        const compactRes = await this.compactor.compact({
          store,
          messages: reconstructActiveMessages(store),
          systemPrompt: this.systemPrompt,
          compactionModelRef: this.deps.registry.getCompactionRef(),
          contextWindow: modelSpec.contextWindow,
          maxOutputTokens: modelSpec.maxOutputTokens,
          config,
          checkpoints: this.deps.checkpoints,
          reason: "overflow",
          signal,
        });
        if (!compactRes.compacted) {
          throw err;
        }
        if (compactRes.payload) {
          this.lastKnownPromptTokens = compactRes.payload.postTokens;
        }
        this.reloadProjectMemory();
        const compactedMessages: ChatMessage[] = [
          { role: "system", content: this.systemPrompt },
          ...reconstructActiveMessages(store),
        ];
        return this.invokeModelWithOverflowRecovery(compactedMessages, modelSpec, signal, allowTools, true);
      }
      throw err;
    }

    const toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc)
      .filter((tc) => Boolean(tc.name));

    return { assistantText, thinkingText, toolCalls, usage, finishReason };
  }
}
