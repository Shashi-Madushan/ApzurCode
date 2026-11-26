import { DEFAULT_LIMITS } from "../config/limits.ts";
import type { ChatMessage } from "../core/types.ts";

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / DEFAULT_LIMITS.compaction.charsPerTokenEstimate);
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let chars = (msg.content?.length ?? 0) + (msg.thinking?.length ?? 0) + 16;
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      chars += tc.name.length + tc.arguments.length + 24;
    }
  }
  return Math.ceil(chars / DEFAULT_LIMITS.compaction.charsPerTokenEstimate);
}

export function estimateConversationTokens(systemPrompt: string, messages: ChatMessage[]): number {
  let total = estimateTextTokens(systemPrompt);
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

export function computeEffectiveWindow(contextWindow: number, maxOutputTokens: number): number {
  const reservedOutput = Math.min(
    maxOutputTokens,
    DEFAULT_LIMITS.compaction.reservedOutputTokensCap,
    Math.floor(contextWindow * 0.25)
  );
  return Math.max(4096, contextWindow - reservedOutput);
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}
