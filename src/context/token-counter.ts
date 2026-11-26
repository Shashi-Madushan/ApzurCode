import type { ChatMessage } from "../core/types.ts";

/**
 * Lightweight, zero-dependency token estimator (~3.8 chars/token for code & English).
 * Reconciled against exact provider-reported prompt_tokens whenever available.
 */
function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

export function estimateMessageTokens(msg: ChatMessage): number {
  let chars = (msg.content?.length ?? 0) + (msg.thinking?.length ?? 0) + 16;
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      chars += tc.name.length + tc.arguments.length + 24;
    }
  }
  return Math.ceil(chars / 3.8);
}

export function estimateConversationTokens(systemPrompt: string, messages: ChatMessage[]): number {
  let total = estimateTextTokens(systemPrompt);
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

export function computeEffectiveWindow(contextWindow: number, maxOutputTokens: number): number {
  const reservedOutput = Math.min(maxOutputTokens, 16_384, Math.floor(contextWindow * 0.25));
  return Math.max(4096, contextWindow - reservedOutput);
}

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}
