import type { ChatMessage, CompactionPayload, SessionEntry, ToolCall } from "../core/types.ts";
import type { SessionStore } from "./store.ts";

export interface TreeRenderLine {
  nodeId: string;
  label: string;
  isActivePath: boolean;
  isLeaf: boolean;
}

function entryToMessage(entry: SessionEntry): ChatMessage | null {
  if (entry.type === "user_message") {
    const p = entry.payload as { content: string };
    return { role: "user", content: p.content, metadata: { entryId: entry.id } };
  }
  if (entry.type === "assistant_message") {
    const p = entry.payload as { content: string; thinking?: string; toolCalls?: ToolCall[] };
    return {
      role: "assistant",
      content: p.content ?? "",
      thinking: p.thinking,
      toolCalls: p.toolCalls,
      metadata: { entryId: entry.id },
    };
  }
  if (entry.type === "tool_result") {
    const p = entry.payload as {
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
      args?: Record<string, unknown>;
    };
    return {
      role: "tool",
      toolCallId: p.toolCallId,
      toolName: p.toolName,
      content: p.content,
      isError: p.isError,
      metadata: { entryId: entry.id, args: p.args },
    };
  }
  return null;
}

/**
 * A crash between an assistant tool-call and its results leaves `tool_calls` with no
 * matching `tool` messages, which OpenAI-compatible APIs reject on the next request.
 * Synthesise an explicit interrupted result for every unanswered call.
 */
function repairOrphanedToolCalls(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    out.push(msg);
    if (msg.role !== "assistant" || !msg.toolCalls?.length) continue;

    // Collect only tool results immediately following this assistant message.
    const answered = new Set<string>();
    for (let j = i + 1; j < messages.length && messages[j]!.role === "tool"; j++) {
      const id = messages[j]!.toolCallId;
      if (id) answered.add(id);
    }

    for (const tc of msg.toolCalls) {
      if (answered.has(tc.id)) continue;
      out.push({
        role: "tool",
        toolCallId: tc.id,
        toolName: tc.name,
        content: "[No result was recorded: the agent was interrupted before this tool ran]",
        isError: true,
        metadata: { repairedOrphan: true },
      });
      answered.add(tc.id);
    }
  }
  return out;
}

export function reconstructActiveMessages(store: SessionStore): ChatMessage[] {
  const path = store.getAncestors();
  if (path.length === 0) return [];

  let compactionIdx = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i]!.type === "compaction") {
      compactionIdx = i;
      break;
    }
  }

  const messages: ChatMessage[] = [];
  let entries: SessionEntry[] = path;

  if (compactionIdx >= 0) {
    const compaction = path[compactionIdx]!;
    const payload = compaction.payload as CompactionPayload;
    messages.push({
      role: "user",
      content: `[Session Compaction Summary — earlier turns compressed]\n\n${payload.summary}`,
      metadata: { isCompactionSummary: true, entryId: compaction.id },
    });
    const keptStart = payload.firstKeptEntryId ? path.findIndex((e) => e.id === payload.firstKeptEntryId) : -1;
    entries =
      keptStart >= 0 && keptStart < compactionIdx
        ? [...path.slice(keptStart, compactionIdx), ...path.slice(compactionIdx + 1)]
        : path.slice(compactionIdx + 1);
  }

  for (const entry of entries) {
    const msg = entryToMessage(entry);
    if (msg) messages.push(msg);
  }
  return repairOrphanedToolCalls(messages);
}

export function renderSessionTree(store: SessionStore): TreeRenderLine[] {
  const entries = store.getAllEntries();
  const childrenMap = new Map<string | null, SessionEntry[]>();
  for (const e of entries) {
    const list = childrenMap.get(e.parentId) ?? [];
    list.push(e);
    childrenMap.set(e.parentId, list);
  }

  const activeSet = new Set(store.getAncestors().map((e) => e.id));
  const leafId = store.getLeafId();
  const lines: TreeRenderLine[] = [];

  const describe = (e: SessionEntry): string => {
    if (e.type === "session_meta") return "[session start]";
    if (e.type === "user_message") {
      const txt = String((e.payload as { content?: string }).content ?? "").replace(/\s+/g, " ");
      return `user: ${txt.slice(0, 60)}`;
    }
    if (e.type === "assistant_message") {
      const p = e.payload as { content?: string; toolCalls?: ToolCall[] };
      const tcCount = p.toolCalls?.length ?? 0;
      const txt = String(p.content ?? "").replace(/\s+/g, " ").slice(0, 48);
      return `assistant${tcCount ? ` (+${tcCount} tools)` : ""}: ${txt || "(tool call)"}`;
    }
    if (e.type === "tool_result") {
      const p = e.payload as { toolName?: string; isError?: boolean };
      return `tool(${p.toolName ?? "?"}) ${p.isError ? "ERR" : "OK"}`;
    }
    if (e.type === "compaction") return "[COMPACTION SUMMARY]";
    if (e.type === "shared_memory") {
      const p = e.payload as { op?: string; key?: string; agent?: string };
      return `[shared ${p.op ?? "set"}] ${p.key ?? "?"} (${p.agent ?? "?"})`;
    }
    if (e.type === "model_change") {
      const p = e.payload as { providerId?: string; modelId?: string };
      return `[model -> ${p.providerId}/${p.modelId}]`;
    }
    return `[${e.type}]`;
  };

  const dfs = (parentId: string | null, prefix: string) => {
    const kids = childrenMap.get(parentId) ?? [];
    kids.forEach((child, idx) => {
      const isLast = idx === kids.length - 1;
      const branchGlyph = parentId === null ? "" : isLast ? "└─ " : "├─ ";
      const marker = child.id === leafId ? " ◄ HEAD" : activeSet.has(child.id) ? " *" : "";
      lines.push({
        nodeId: child.id,
        label: `${prefix}${branchGlyph}${child.id.slice(0, 10)} ${describe(child)}${marker}`,
        isActivePath: activeSet.has(child.id),
        isLeaf: child.id === leafId,
      });
      const nextPrefix = parentId === null ? "" : prefix + (isLast ? "   " : "│  ");
      dfs(child.id, nextPrefix);
    });
  };

  dfs(null, "");
  return lines;
}
