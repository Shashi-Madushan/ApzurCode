import { DEFAULT_LIMITS } from "../config/limits.ts";
import type { ChatMessage } from "../core/types.ts";

export interface PruneReport {
  messages: ChatMessage[];
  dedupedReads: number;
  purgedErrors: number;
  cappedOutputs: number;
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
  const latestSuccessByTool = new Map<string, number>();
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
      latestSuccessByTool.set(msg.toolName, i);
    }
  }

  for (let i = 0; i < cutoff; i++) {
    const msg = cloned[i]!;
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
      const latestOk = latestSuccessByTool.get(msg.toolName);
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
