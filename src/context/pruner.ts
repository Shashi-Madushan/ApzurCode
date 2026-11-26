import { DEFAULT_LIMITS } from "../config/limits.ts";
import type { ChatMessage } from "../core/types.ts";

export interface PruneReport {
  messages: ChatMessage[];
  dedupedReads: number;
  purgedErrors: number;
  cappedOutputs: number;
}

function shrinkValue(value: unknown, keepChars: number): unknown {
  if (typeof value === "string") {
    return value.length > keepChars * 2 ? `${value.slice(0, keepChars)}...[pruned ${value.length - keepChars} chars]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => shrinkValue(v, keepChars));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shrinkValue(v, keepChars)]));
  }
  return value;
}

function shrinkToolArguments(raw: string, keepChars: number): string {
  try {
    return JSON.stringify(shrinkValue(JSON.parse(raw), keepChars));
  } catch {
    return JSON.stringify({ _pruned: `${raw.length} chars` });
  }
}

function errorKey(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}::${String(args.path ?? args.command ?? args.pattern ?? "")}`;
}

export function pruneMessagesDeterministically(
  messages: ChatMessage[],
  recentProtectCount = DEFAULT_LIMITS.compaction.prunerRecentProtectCount,
  agedMaxChars = DEFAULT_LIMITS.compaction.prunerAgedOutputMaxChars,
  agedKeepChars = DEFAULT_LIMITS.compaction.prunerAgedOutputKeepChars
): PruneReport {
  const cloned: ChatMessage[] = messages.map((m) => ({ ...m }));
  const cutoff = Math.max(0, cloned.length - recentProtectCount);

  let dedupedReads = 0;
  let purgedErrors = 0;
  let cappedOutputs = 0;

  const latestReadByKey = new Map<string, number>();
  const latestSuccessByKey = new Map<string, number>();
  const defaultReadLimit = DEFAULT_LIMITS.tools.readFileDefaultLines;

  for (let i = 0; i < cloned.length; i++) {
    const msg = cloned[i]!;
    if (msg.role !== "tool") continue;
    const args = (msg.metadata?.args ?? {}) as Record<string, unknown>;

    if (msg.toolName === "read_file" && !msg.isError && args.path) {
      const key = `${String(args.path)}::${String(args.offset ?? 1)}::${String(args.limit ?? defaultReadLimit)}`;
      latestReadByKey.set(key, i);
    }
    if (msg.toolName && !msg.isError) {
      latestSuccessByKey.set(errorKey(msg.toolName, args), i);
    }
  }

  for (let i = 0; i < cutoff; i++) {
    const msg = cloned[i]!;
    if (msg.role === "assistant" && msg.toolCalls?.some((tc) => tc.arguments.length > agedMaxChars)) {
      msg.toolCalls = msg.toolCalls.map((tc) =>
        tc.arguments.length > agedMaxChars ? { ...tc, arguments: shrinkToolArguments(tc.arguments, agedKeepChars) } : tc
      );
      cappedOutputs++;
      continue;
    }
    if (msg.role !== "tool") continue;
    const args = (msg.metadata?.args ?? {}) as Record<string, unknown>;

    if (msg.toolName === "read_file" && !msg.isError && args.path) {
      const key = `${String(args.path)}::${String(args.offset ?? 1)}::${String(args.limit ?? defaultReadLimit)}`;
      const latestIdx = latestReadByKey.get(key);
      if (latestIdx !== undefined && latestIdx > i) {
        msg.content = `[deduplicated: superseded by later read_file of ${String(args.path)}]`;
        dedupedReads++;
        continue;
      }
    }

    if (msg.isError && msg.toolName) {
      const latestOk = latestSuccessByKey.get(errorKey(msg.toolName, args));
      if (latestOk !== undefined && latestOk > i) {
        const firstLine = msg.content.split(/\r?\n/)[0]?.slice(0, 140) ?? "error";
        msg.content = `[resolved error collapsed: ${firstLine}]`;
        purgedErrors++;
        continue;
      }
    }

    if (msg.content.length > agedMaxChars) {
      const entryId = String(msg.metadata?.entryId ?? "log");
      msg.content = `${msg.content.slice(0, agedKeepChars)}\n... [truncated ${msg.content.length - agedKeepChars} chars; full output in session node ${entryId}]`;
      cappedOutputs++;
    }
  }

  return { messages: cloned, dedupedReads, purgedErrors, cappedOutputs };
}
