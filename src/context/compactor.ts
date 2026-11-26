import { execFileSync } from "node:child_process";
import type { EventBus } from "../core/events.ts";
import type { AgentConfig, ChatMessage, CompactionPayload, ProviderModelRef } from "../core/types.ts";
import type { ModelRouter } from "../providers/router.ts";
import type { SessionStore } from "../session/store.ts";
import type { CheckpointManager } from "../tools/checkpoints.ts";
import { buildCompactionSystemPrompt, buildCompactionUserPrompt } from "./compaction-prompt.ts";
import { computeEffectiveWindow, estimateConversationTokens, estimateMessageTokens } from "./token-counter.ts";

function serializeForCompaction(messages: ChatMessage[]): string {
  return messages
    .map((m) => {
      if (m.role === "assistant" && m.toolCalls?.length) {
        const calls = m.toolCalls.map((tc) => `${tc.name}(${tc.arguments.slice(0, 300)})`).join(", ");
        return `[ASSISTANT]: ${m.content || ""}\n  ToolCalls: ${calls}`;
      }
      if (m.role === "tool") {
        const body = m.content.length > 1200 ? `${m.content.slice(0, 1200)}...[clipped]` : m.content;
        return `[TOOL ${m.toolName ?? ""} ${m.isError ? "ERROR" : "OK"}]: ${body}`;
      }
      return `[${m.role.toUpperCase()}]: ${m.content}`;
    })
    .join("\n\n");
}

/**
 * Tier 3 — Deterministic ground-truth workspace state reconciliation.
 */
function buildVerifiedWorkspaceBlock(workspaceRoot: string, checkpoints: CheckpointManager): string {
  const lines: string[] = ["## Verified Workspace State (Ground Truth)"];
  const ledgerFiles = checkpoints.getModifiedFiles();
  if (ledgerFiles.length > 0) {
    lines.push("Files modified by agent tools in this session:");
    for (const f of ledgerFiles) lines.push(`- ${f}`);
  }

  try {
    const gitStatus = execFileSync("git", ["status", "--short"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    if (gitStatus) {
      lines.push("\nLive `git status --short`:");
      lines.push("```text\n" + gitStatus.slice(0, 2000) + "\n```");
    }
  } catch {
    // Not a git repo or git unavailable — skip gracefully
  }

  return lines.length > 1 ? lines.join("\n") : "";
}

export class ContextCompactor {
  private router: ModelRouter;
  private events: EventBus;
  private consecutiveCompactions = 0;

  constructor(router: ModelRouter, events: EventBus) {
    this.router = router;
    this.events = events;
  }

  resetThrashingCounter(): void {
    this.consecutiveCompactions = 0;
  }

  async compact(params: {
    store: SessionStore;
    messages: ChatMessage[];
    systemPrompt: string;
    compactionModelRef: ProviderModelRef;
    contextWindow: number;
    maxOutputTokens: number;
    config: AgentConfig;
    checkpoints: CheckpointManager;
    reason: "auto" | "manual" | "overflow";
    focus?: string;
    signal: AbortSignal;
  }): Promise<{ compacted: boolean; payload?: CompactionPayload; thrashingError?: string }> {
    const {
      store,
      messages,
      systemPrompt,
      compactionModelRef,
      contextWindow,
      maxOutputTokens,
      config,
      checkpoints,
      reason,
      focus,
      signal,
    } = params;

    if (reason !== "manual" && this.consecutiveCompactions >= config.compaction.maxConsecutiveCompactions) {
      return {
        compacted: false,
        thrashingError:
          "Auto-compaction stopped to prevent thrashing (context remained >85% after consecutive compactions). Switch to a larger-context model with /model or start fresh with /clear.",
      };
    }

    const effectiveWindow = computeEffectiveWindow(contextWindow, maxOutputTokens);
    const preTokens = estimateConversationTokens(systemPrompt, messages);
    const preserveBudget = Math.floor(effectiveWindow * config.compaction.preserveRecentRatio);

    const minPreserve = config.limits.compaction.preserveRecentMinMessages;
    let splitIdx = Math.max(0, messages.length - minPreserve);
    let recentTokens = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const t = estimateMessageTokens(messages[i]!);
      if (recentTokens + t > preserveBudget && messages.length - i >= minPreserve) {
        splitIdx = i + 1;
        break;
      }
      recentTokens += t;
      splitIdx = i;
    }

    // Never leave orphaned tool messages at the start of the preserved tail
    while (splitIdx < messages.length && messages[splitIdx]?.role === "tool") {
      splitIdx++;
    }

    if (splitIdx <= 1 && reason !== "manual") {
      return { compacted: false };
    }

    const toSummarize = reason === "manual" && splitIdx === 0 ? messages : messages.slice(0, splitIdx);
    const preserved = messages.slice(splitIdx);

    this.events.emit({ type: "compaction_start", reason, currentTokens: preTokens });

    const transcript = serializeForCompaction(toSummarize);
    let summaryText = "";

    for await (const { event } of this.router.streamWithFailover(
      compactionModelRef,
      {
        messages: [
          { role: "system", content: buildCompactionSystemPrompt() },
          { role: "user", content: buildCompactionUserPrompt(transcript, focus) },
        ],
        temperature: 0.1,
        maxTokens: config.limits.compaction.summaryMaxTokens,
      },
      signal,
      true
    )) {
      if (event.type === "text_delta") {
        summaryText += event.text;
      }
    }

    const verifiedBlock = buildVerifiedWorkspaceBlock(config.workspaceRoot, checkpoints);
    const fullSummary = verifiedBlock ? `${summaryText.trim()}\n\n${verifiedBlock}` : summaryText.trim();

    const postMessages: ChatMessage[] = [
      { role: "user", content: `[Session Compaction Summary]\n\n${fullSummary}` },
      ...preserved,
    ];
    const postTokens = estimateConversationTokens(systemPrompt, postMessages);

    const lastSummarizedId = String(
      toSummarize[toSummarize.length - 1]?.metadata?.entryId ?? store.getLeafId() ?? ""
    );

    const payload: CompactionPayload = {
      summary: fullSummary,
      compactedUpToId: lastSummarizedId,
      preTokens,
      postTokens,
      focus,
    };

    // Append compaction node to JSONL tree (original history stays recoverable via /tree)
    store.append("compaction", payload);

    // Re-append preserved recent messages on top of compaction node so tree reconstruction includes them
    for (const msg of preserved) {
      if (msg.role === "user") {
        store.append("user_message", { content: msg.content });
      } else if (msg.role === "assistant") {
        store.append("assistant_message", {
          content: msg.content,
          thinking: msg.thinking,
          toolCalls: msg.toolCalls,
        });
      } else if (msg.role === "tool") {
        store.append("tool_result", {
          toolCallId: msg.toolCallId,
          toolName: msg.toolName,
          content: msg.content,
          isError: msg.isError,
          args: msg.metadata?.args,
        });
      }
    }

    if (postTokens >= effectiveWindow * 0.85) {
      this.consecutiveCompactions++;
    } else {
      this.consecutiveCompactions = 0;
    }

    this.events.emit({ type: "compaction_end", preTokens, postTokens, summary: fullSummary });
    return { compacted: true, payload };
  }
}
