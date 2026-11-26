import type { ChatMessage, CompactionPayload, SessionEntry, ToolCall } from "../core/types.ts";
import type { SessionStore } from "./store.ts";

export interface TreeRenderLine {
  nodeId: string;
  label: string;
  isActivePath: boolean;
  isLeaf: boolean;
}

/**
 * Reconstruct the active LLM message list from the current leaf back to root,
 * stopping at the most recent compaction node.
 */
export function reconstructActiveMessages(store: SessionStore): ChatMessage[] {
  const path = store.getAncestors();
  if (path.length === 0) return [];

  // Find the latest compaction entry on the active branch
  let startIndex = 0;
  let compactionMsg: ChatMessage | null = null;
  for (let i = path.length - 1; i >= 0; i--) {
    const entry = path[i]!;
    if (entry.type === "compaction") {
      const payload = entry.payload as CompactionPayload;
      compactionMsg = {
        role: "user",
        content: `[Session Compaction Summary — earlier turns compressed]\n\n${payload.summary}`,
        metadata: { isCompactionSummary: true, entryId: entry.id },
      };
      startIndex = i + 1;
      break;
    }
  }

  const messages: ChatMessage[] = [];
  if (compactionMsg) {
    messages.push(compactionMsg);
  }

  for (let i = startIndex; i < path.length; i++) {
    const entry = path[i]!;
    if (entry.type === "user_message") {
      const p = entry.payload as { content: string };
      messages.push({ role: "user", content: p.content, metadata: { entryId: entry.id } });
    } else if (entry.type === "assistant_message") {
      const p = entry.payload as { content: string; thinking?: string; toolCalls?: ToolCall[] };
      messages.push({
        role: "assistant",
        content: p.content ?? "",
        thinking: p.thinking,
        toolCalls: p.toolCalls,
        metadata: { entryId: entry.id },
      });
    } else if (entry.type === "tool_result") {
      const p = entry.payload as {
        toolCallId: string;
        toolName: string;
        content: string;
        isError?: boolean;
        args?: Record<string, unknown>;
      };
      messages.push({
        role: "tool",
        toolCallId: p.toolCallId,
        toolName: p.toolName,
        content: p.content,
        isError: p.isError,
        metadata: { entryId: entry.id, args: p.args },
      });
    }
  }

  return messages;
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
