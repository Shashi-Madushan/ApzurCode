import { ContextCompactor } from "../context/compactor.ts";
import { pruneMessagesDeterministically } from "../context/pruner.ts";
import { computeEffectiveWindow, estimateConversationTokens } from "../context/token-counter.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ModelRouter } from "../providers/router.ts";
import { ProviderHttpError } from "../providers/types.ts";
import { loadProjectMemory } from "../session/project-memory.ts";
import type { SessionStore } from "../session/store.ts";
import { reconstructActiveMessages } from "../session/tree.ts";
import type { CheckpointManager } from "../tools/checkpoints.ts";
import type { PermissionEngine } from "../tools/permissions.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { EventBus } from "./events.ts";
import { buildDynamicTurnContext, buildStableSystemPrompt } from "./prompt-builder.ts";
import type { AgentConfig, ChatMessage, ProviderModelRef, TokenUsage, ToolCall } from "./types.ts";

export interface AgentLoopDeps {
  config: AgentConfig;
  events: EventBus;
  registry: ProviderRegistry;
  router: ModelRouter;
  tools: ToolRegistry;
  permissions: PermissionEngine;
  store: SessionStore;
  checkpoints: CheckpointManager;
}

export class AgentLoop {
  private deps: AgentLoopDeps;
  private compactor: ContextCompactor;
  private systemPrompt: string;
  private cwd: string;
  private activeModelRef: ProviderModelRef;
  private steeringQueue: string[] = [];
  private activeAbort: AbortController | null = null;
  private lastKnownPromptTokens = 0;
  private totalSessionTokens = 0;

  constructor(deps: AgentLoopDeps, initialModelRef?: ProviderModelRef) {
    this.deps = deps;
    this.compactor = new ContextCompactor(deps.router, deps.events);
    this.cwd = deps.config.workspaceRoot;
    this.activeModelRef = initialModelRef ?? deps.registry.getPrimaryRef();
    const projectCtx = loadProjectMemory(deps.config.workspaceRoot, deps.config.limits.memory);
    this.systemPrompt = buildStableSystemPrompt(projectCtx);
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

  reloadProjectMemory(): void {
    const projectCtx = loadProjectMemory(this.deps.config.workspaceRoot, this.deps.config.limits.memory);
    this.systemPrompt = buildStableSystemPrompt(projectCtx);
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

  async runTurn(userPrompt: string): Promise<{ finalText: string; steps: number; aborted: boolean }> {
    const controller = new AbortController();
    this.activeAbort = controller;
    this.deps.events.emit({ type: "turn_start", prompt: userPrompt });

    const envTag = buildDynamicTurnContext(this.cwd);
    this.deps.store.append("user_message", { content: `${envTag}\n${userPrompt}` });

    let steps = 0;
    let finalText = "";
    let lastErrorSignature = "";
    let identicalErrorStreak = 0;

    try {
      while (steps < this.deps.config.maxStepsPerTurn) {
        if (controller.signal.aborted) {
          this.deps.events.emit({ type: "turn_end", steps, aborted: true });
          return { finalText, steps, aborted: true };
        }
        steps++;

        const modelSpec = this.deps.registry.getModelSpec(
          this.activeModelRef.providerId,
          this.activeModelRef.modelId
        );
        const effectiveWindow = computeEffectiveWindow(modelSpec.contextWindow, modelSpec.maxOutputTokens);

        // 1. Reconstruct active messages & apply Tier 1 deterministic pruning if >= 60%
        let activeMessages = reconstructActiveMessages(this.deps.store);
        let estimatedTokens = estimateConversationTokens(this.systemPrompt, activeMessages);

        if (estimatedTokens >= effectiveWindow * this.deps.config.compaction.pruneThresholdRatio) {
          const cLim = this.deps.config.limits.compaction;
          const pruned = pruneMessagesDeterministically(
            activeMessages,
            cLim.prunerRecentProtectCount,
            cLim.prunerAgedOutputMaxChars,
            cLim.prunerAgedOutputKeepChars
          );
          activeMessages = pruned.messages;
          estimatedTokens = estimateConversationTokens(this.systemPrompt, activeMessages);
        }

        // 2. Auto-compaction at 75% threshold
        if (
          this.deps.config.compaction.autoCompact &&
          estimatedTokens >= effectiveWindow * this.deps.config.compaction.compactThresholdRatio
        ) {
          const compactRes = await this.compactor.compact({
            store: this.deps.store,
            messages: activeMessages,
            systemPrompt: this.systemPrompt,
            compactionModelRef: this.deps.registry.getCompactionRef(),
            contextWindow: modelSpec.contextWindow,
            maxOutputTokens: modelSpec.maxOutputTokens,
            config: this.deps.config,
            checkpoints: this.deps.checkpoints,
            reason: "auto",
            signal: controller.signal,
          });
          if (compactRes.thrashingError) {
            this.deps.events.emit({ type: "error", message: compactRes.thrashingError });
            break;
          }
          if (compactRes.compacted) {
            this.reloadProjectMemory();
            activeMessages = reconstructActiveMessages(this.deps.store);
          }
        }

        // 3. Stream LLM response via router (with 429 failover + 400 overflow emergency compaction)
        const requestMessages: ChatMessage[] = [
          { role: "system", content: this.systemPrompt },
          ...activeMessages,
        ];

        const { assistantText, thinkingText, toolCalls, usage } = await this.invokeModelWithOverflowRecovery(
          requestMessages,
          modelSpec,
          controller.signal
        );

        if (usage) {
          this.lastKnownPromptTokens = usage.promptTokens;
          this.totalSessionTokens += usage.promptTokens + usage.completionTokens;
          this.deps.events.emit({
            type: "usage",
            usage,
            contextTokens: usage.promptTokens,
            contextWindow: modelSpec.contextWindow,
          });
        }

        const assistantNode = this.deps.store.append(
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
          break;
        }

        // 4. Execute tool calls (read-only in parallel, mutating serially)
        const hasMutating = toolCalls.some((tc) => this.deps.tools.get(tc.name)?.mutating !== false);

        const runOneTool = async (tc: ToolCall) => {
          const start = Date.now();
          this.deps.events.emit({ type: "tool_call_start", toolCall: tc });
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = tc.arguments.trim() ? (JSON.parse(tc.arguments) as Record<string, unknown>) : {};
          } catch {
            // handled inside registry.execute
          }

          if (controller.signal.aborted) {
            const cancelled = { ok: false, output: "[Cancelled by user]" };
            this.deps.store.append("tool_result", {
              toolCallId: tc.id,
              toolName: tc.name,
              content: cancelled.output,
              isError: true,
              args: parsedArgs,
            });
            return;
          }

          const result = await this.deps.tools.execute(
            tc.name,
            tc.arguments,
            {
              workspaceRoot: this.deps.config.workspaceRoot,
              cwd: this.cwd,
              setCwd: (next) => {
                this.cwd = next;
              },
              config: this.deps.config,
              checkpoints: this.deps.checkpoints,
              sessionNodeId: assistantNode.id,
              signal: controller.signal,
              onOutputDelta: (chunk) => {
                this.deps.events.emit({ type: "tool_output_delta", toolCallId: tc.id, chunk });
              },
            },
            this.deps.permissions
          );

          const durationMs = Date.now() - start;
          this.deps.store.append("tool_result", {
            toolCallId: tc.id,
            toolName: tc.name,
            content: result.output,
            isError: !result.ok,
            args: parsedArgs,
          });
          this.deps.events.emit({
            type: "tool_call_end",
            toolCall: tc,
            ok: result.ok,
            output: result.output,
            diff: result.diff,
            durationMs,
          });

          // Identical error loop detector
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

        if (identicalErrorStreak >= this.deps.config.limits.agent.identicalErrorGuardThreshold) {
          this.deps.store.append("user_message", {
            content:
              `[System Guard] You repeated the same failing tool call ${this.deps.config.limits.agent.identicalErrorGuardThreshold} times. Change your approach, inspect the error carefully, or ask the user for guidance.`,
          });
          identicalErrorStreak = 0;
        }

        // 5. Drain any queued mid-turn steering messages from the user
        while (this.steeringQueue.length > 0) {
          const steerMsg = this.steeringQueue.shift()!;
          this.deps.store.append("user_message", { content: `[User Steering]\n${steerMsg}` });
        }
      }

      this.deps.events.emit({ type: "turn_end", steps, aborted: controller.signal.aborted });
      return { finalText, steps, aborted: controller.signal.aborted };
    } finally {
      this.activeAbort = null;
    }
  }

  private async invokeModelWithOverflowRecovery(
    messages: ChatMessage[],
    modelSpec: { contextWindow: number; maxOutputTokens: number; supportsTools: boolean },
    signal: AbortSignal,
    retriedOverflow = false
  ): Promise<{
    assistantText: string;
    thinkingText: string;
    toolCalls: ToolCall[];
    usage?: TokenUsage;
  }> {
    let assistantText = "";
    let thinkingText = "";
    let usage: TokenUsage | undefined;
    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

    try {
      for await (const { event } of this.deps.router.streamWithFailover(
        this.activeModelRef,
        {
          messages,
          tools: modelSpec.supportsTools ? this.deps.tools.listSchemas() : undefined,
          maxTokens: Math.min(modelSpec.maxOutputTokens, this.deps.config.limits.agent.maxOutputTokensPerTurn),
        },
        signal,
        true
      )) {
        if (event.type === "thinking_delta") {
          thinkingText += event.text;
          this.deps.events.emit({ type: "thinking_delta", text: event.text });
        } else if (event.type === "text_delta") {
          assistantText += event.text;
          this.deps.events.emit({ type: "text_delta", text: event.text });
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
        }
      }
    } catch (err) {
      if (err instanceof ProviderHttpError && err.isContextOverflow && !retriedOverflow) {
        this.deps.events.emit({
          type: "warning",
          message: "Provider reported context length overflow; triggering emergency compaction...",
        });
        const currentMsgs = reconstructActiveMessages(this.deps.store);
        await this.compactor.compact({
          store: this.deps.store,
          messages: currentMsgs,
          systemPrompt: this.systemPrompt,
          compactionModelRef: this.deps.registry.getCompactionRef(),
          contextWindow: modelSpec.contextWindow,
          maxOutputTokens: modelSpec.maxOutputTokens,
          config: this.deps.config,
          checkpoints: this.deps.checkpoints,
          reason: "overflow",
          signal,
        });
        const compactedMessages: ChatMessage[] = [
          { role: "system", content: this.systemPrompt },
          ...reconstructActiveMessages(this.deps.store),
        ];
        return this.invokeModelWithOverflowRecovery(compactedMessages, modelSpec, signal, true);
      }
      throw err;
    }

    const toolCalls: ToolCall[] = Array.from(toolCallMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc)
      .filter((tc) => Boolean(tc.name));

    return { assistantText, thinkingText, toolCalls, usage };
  }
}
