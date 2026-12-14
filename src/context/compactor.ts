import { execFileSync } from "node:child_process";
import type { EventBus } from "../core/events.ts";
import type { AgentConfig, ChatMessage, CompactionPayload, ProviderModelRef } from "../core/types.ts";
import type { ModelRouter } from "../providers/router.ts";
import type { SessionStore } from "../session/store.ts";
import type { CheckpointManager } from "../tools/checkpoints.ts";
import { buildCompactionSystemPrompt, buildCompactionUserPrompt } from "./compaction-prompt.ts";
import {
  computeEffectiveWindow,
  estimateConversationTokens,
  estimateMessageTokens,
  estimateTextTokens,
} from "./token-counter.ts";

const VERIFIED_HEADER = "## Verified Workspace State (Ground Truth)";
const DURABLE_HEADER = "## Durable Project Memory";
const SUMMARY_PREFIX = /^\[Session Compaction Summary[^\]]*\]\s*/;

function serializeMessage(m: ChatMessage): string {
  if (m.role === "assistant" && m.toolCalls?.length) {
    const calls = m.toolCalls.map((tc) => `${tc.name}(${tc.arguments.slice(0, 300)})`).join(", ");
    return `[ASSISTANT]: ${m.content || ""}\n  ToolCalls: ${calls}`;
  }
  if (m.role === "tool") {
    const body = m.content.length > 1200 ? `${m.content.slice(0, 1200)}...[clipped]` : m.content;
    return `[TOOL ${m.toolName ?? ""} ${m.isError ? "ERROR" : "OK"}]: ${body}`;
  }
  return `[${m.role.toUpperCase()}]: ${m.content}`;
}

function chunkTranscript(messages: ChatMessage[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let size = 0;
  for (const m of messages) {
    let text = serializeMessage(m);
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}...[clipped]`;
    if (size + text.length > maxChars && current.length > 0) {
      chunks.push(current.join("\n\n"));
      current = [];
      size = 0;
    }
    current.push(text);
    size += text.length + 2;
  }
  if (current.length > 0) chunks.push(current.join("\n\n"));
  return chunks;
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

/**
 * Splits the "## Durable Project Memory" section out of a compaction summary so its
 * notes can be persisted across sessions instead of riding along in the working set.
 */
function extractDurableNotes(summary: string): { notes: string[]; text: string } {
  const lines = summary.split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === DURABLE_HEADER.toLowerCase());
  if (start === -1) return { notes: [], text: summary };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  const notes = lines
    .slice(start + 1, end)
    .map((l) => l.replace(/^-\s+/, "").trim())
    .filter((l) => l && l.toLowerCase() !== "none");
  const text = [...lines.slice(0, start), ...lines.slice(end)].join("\n").trim();
  return { notes, text };
}

export interface CompactParams {
  store: SessionStore;
  messages: ChatMessage[];
  systemPrompt: string;
  toolTokens: number;
  compactionModelRef: ProviderModelRef;
  compactionContextWindow: number;
  contextWindow: number;
  maxOutputTokens: number;
  config: AgentConfig;
  checkpoints: CheckpointManager;
  reason: "auto" | "manual" | "overflow";
  focus?: string;
  signal: AbortSignal;
  /** Persists the durable notes found in the summary; returns a skip reason or null on success. */
  consolidate?: (notes: string[]) => Promise<string | null>;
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

  private async summarize(
    transcript: string,
    focus: string | undefined,
    previousSummary: string | undefined,
    params: CompactParams
  ): Promise<string> {
    let text = "";
    for await (const { event } of this.router.streamWithFailover(
      params.compactionModelRef,
      {
        messages: [
          { role: "system", content: buildCompactionSystemPrompt() },
          { role: "user", content: buildCompactionUserPrompt(transcript, focus, previousSummary) },
        ],
        temperature: 0.1,
        maxTokens: params.config.limits.compaction.summaryMaxTokens,
      },
      params.signal,
      true
    )) {
      if (event.type === "route_reset") text = "";
      else if (event.type === "text_delta") text += event.text;
    }
    return text.trim();
  }

  async compact(params: CompactParams): Promise<{ compacted: boolean; payload?: CompactionPayload; thrashingError?: string; message?: string }> {
    const { store, messages, systemPrompt, toolTokens, contextWindow, maxOutputTokens, config, checkpoints, reason, focus } = params;

    if (reason !== "manual" && this.consecutiveCompactions >= config.compaction.maxConsecutiveCompactions) {
      return {
        compacted: false,
        thrashingError:
          "Auto-compaction stopped to prevent thrashing (context remained >85% after consecutive compactions). Switch to a larger-context model with /model or start fresh with /clear.",
      };
    }

    const effectiveWindow = computeEffectiveWindow(contextWindow, maxOutputTokens);
    const preTokens = estimateConversationTokens(systemPrompt, messages, toolTokens);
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

    while (splitIdx < messages.length && messages[splitIdx]?.role === "tool") {
      splitIdx++;
    }

    if (splitIdx <= 1 && reason !== "manual") {
      return { compacted: false };
    }

    const summarizeAll = splitIdx === 0;
    let toSummarize = summarizeAll ? messages : messages.slice(0, splitIdx);
    const preserved = summarizeAll ? [] : messages.slice(splitIdx);

    let previousSummary: string | undefined;
    if (toSummarize[0]?.metadata?.isCompactionSummary) {
      previousSummary = toSummarize[0].content.replace(SUMMARY_PREFIX, "").split(`\n\n${VERIFIED_HEADER}`)[0]!.trim();
      toSummarize = toSummarize.slice(1);
    }
    if (toSummarize.length === 0) return { compacted: false };

    this.events.emit({ type: "compaction_start", reason, currentTokens: preTokens });

    const summaryReserve = config.limits.compaction.summaryMaxTokens;
    const overheadTokens = 900 + estimateTextTokens(previousSummary ?? "") + summaryReserve;
    const budgetTokens = Math.max(1000, Math.floor((params.compactionContextWindow - overheadTokens) * 0.8));
    const maxChars = Math.floor(budgetTokens * config.limits.compaction.charsPerTokenEstimate);

    let summaryText = previousSummary ?? "";
    for (const chunk of chunkTranscript(toSummarize, maxChars)) {
      summaryText = await this.summarize(chunk, focus, summaryText || undefined, params);
    }

    const verifiedBlock = buildVerifiedWorkspaceBlock(config.workspaceRoot, checkpoints);
    const joinSummary = (body: string) => (body ? (verifiedBlock ? `${body}\n\n${verifiedBlock}` : body) : verifiedBlock);
    const countPostTokens = (summary: string) =>
      estimateConversationTokens(
        systemPrompt,
        [{ role: "user", content: `[Session Compaction Summary]\n\n${summary}` }, ...preserved],
        toolTokens
      );

    if (!summaryText.trim()) {
      this.events.emit({ type: "compaction_end", preTokens, postTokens: preTokens, summary: "" });
      return { compacted: false, message: "Compaction did not reduce the context; history left unchanged." };
    }

    // Check whether compaction can shrink context before persisting durable notes.
    const extracted = params.consolidate ? extractDurableNotes(summaryText) : { notes: [], text: summaryText };
    const optimisticSummary = joinSummary(extracted.notes.length > 0 ? extracted.text : summaryText);
    if (countPostTokens(optimisticSummary) >= preTokens) {
      this.events.emit({ type: "compaction_end", preTokens, postTokens: preTokens, summary: "" });
      return { compacted: false, message: "Compaction did not reduce the context; history left unchanged." };
    }

    // Pull the durable notes out and persist them. When consolidation is off or the
    // user declines, the section stays in the summary so nothing is silently lost.
    let workingSummary = summaryText;
    let consolidationNote = "";
    if (params.consolidate && extracted.notes.length > 0) {
      const skipReason = await params.consolidate(extracted.notes);
      if (skipReason === null) {
        workingSummary = extracted.text;
        consolidationNote = `Promoted ${extracted.notes.length} durable note(s) from the summary to project memory.`;
      } else {
        consolidationNote = `Memory consolidation skipped: ${skipReason}.`;
      }
    }
    const fullSummary = joinSummary(workingSummary);
    const postTokens = countPostTokens(fullSummary);

    if (postTokens >= preTokens) {
      this.events.emit({ type: "compaction_end", preTokens, postTokens: preTokens, summary: "" });
      return { compacted: false, message: "Compaction did not reduce the context; history left unchanged." };
    }

    const lastSummarizedId = String(toSummarize[toSummarize.length - 1]?.metadata?.entryId ?? store.getLeafId() ?? "");
    const firstKept = preserved[0]?.metadata?.entryId;

    const payload: CompactionPayload = {
      summary: fullSummary,
      compactedUpToId: lastSummarizedId,
      preTokens,
      postTokens,
      focus,
      firstKeptEntryId: typeof firstKept === "string" ? firstKept : undefined,
    };
    store.append("compaction", payload);

    if (postTokens >= effectiveWindow * 0.85) {
      this.consecutiveCompactions++;
    } else {
      this.consecutiveCompactions = 0;
    }

    this.events.emit({ type: "compaction_end", preTokens, postTokens, summary: fullSummary });
    if (consolidationNote) this.events.emit({ type: "info", message: consolidationNote });
    return { compacted: true, payload };
  }
}
