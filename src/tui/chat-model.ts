import { formatTokenCount } from "../context/token-counter.ts";
import type { AgentEvent } from "../core/events.ts";
import type { SessionStore } from "../session/store.ts";
import { reconstructActiveMessages } from "../session/tree.ts";

export interface ChatBlock {
  kind: "user" | "assistant" | "tool" | "system" | "compaction" | "error";
  title?: string;
  text: string;
  thinking?: string;
  diff?: string;
  ok?: boolean;
  durationMs?: number;
  running?: boolean;
  toolCallId?: string;
}

export interface ChatEffect {
  streaming?: boolean;
  turnEnded?: boolean;
  toolEnded?: boolean;
}

export type SubagentTracker = Map<string, { block: ChatBlock; label: string; tools: number }>;

function taskPreview(raw: string): string {
  try {
    const a = JSON.parse(raw) as { subagent_type?: string; description?: string; background?: boolean };
    return `${a.subagent_type ?? "general"}: ${a.description ?? ""}${a.background ? " (background)" : ""}`;
  } catch {
    return raw.replace(/\s+/g, " ").slice(0, 90);
  }
}

function findToolBlock(blocks: ChatBlock[], toolCallId: string): ChatBlock | undefined {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.kind === "tool" && b.toolCallId === toolCallId) return b;
  }
  return undefined;
}

export function applyChatEvent(
  blocks: ChatBlock[],
  subagents: SubagentTracker,
  ev: AgentEvent,
  toolStreamBufferChars: number
): ChatEffect {
  switch (ev.type) {
    case "turn_start":
      blocks.push({ kind: "assistant", text: "", thinking: "", running: true });
      return { streaming: true };
    case "thinking_delta": {
      const last = blocks[blocks.length - 1];
      if (last && last.kind === "assistant") last.thinking = (last.thinking ?? "") + ev.text;
      return {};
    }
    case "text_delta": {
      let last = blocks[blocks.length - 1];
      if (!last || last.kind !== "assistant") {
        last = { kind: "assistant", text: "", running: true };
        blocks.push(last);
      }
      last.text += ev.text;
      return {};
    }
    case "tool_call_start": {
      const last = blocks[blocks.length - 1];
      if (last && last.kind === "assistant") last.running = false;
      const preview = ev.toolCall.name === "task" ? taskPreview(ev.toolCall.arguments) : ev.toolCall.arguments.replace(/\s+/g, " ").slice(0, 90);
      blocks.push({
        kind: "tool",
        toolCallId: ev.toolCall.id,
        title: `${ev.toolCall.name} ${preview}`,
        text: "",
        running: true,
      });
      return {};
    }
    case "tool_output_delta": {
      const toolBlock = findToolBlock(blocks, ev.toolCallId);
      if (toolBlock) toolBlock.text = (toolBlock.text + ev.chunk).slice(-toolStreamBufferChars);
      return {};
    }
    case "tool_call_end": {
      const toolBlock = findToolBlock(blocks, ev.toolCall.id);
      if (toolBlock) {
        toolBlock.running = false;
        toolBlock.ok = ev.ok;
        toolBlock.durationMs = ev.durationMs;
        toolBlock.diff = ev.diff;
        toolBlock.text = ev.output;
      }
      return { toolEnded: true };
    }
    case "compaction_start":
      blocks.push({
        kind: "compaction",
        text: `Compacting context (${ev.reason}, ${formatTokenCount(ev.currentTokens)} tokens)...`,
      });
      return {};
    case "compaction_end":
      blocks.push({
        kind: "compaction",
        text: `Context compacted: ${formatTokenCount(ev.preTokens)} → ${formatTokenCount(ev.postTokens)} tokens.`,
      });
      return {};
    case "subagent_queued":
    case "subagent_start": {
      const started = ev.type === "subagent_start";
      const label = started ? `${ev.name} (${ev.subagentType}): ${ev.description}` : ev.name;
      const text = `▸ ${label} · ${started ? "running" : "queued"}`;
      const existing = subagents.get(ev.id);
      if (existing) {
        existing.label = label;
        existing.block.text = text;
      } else {
        const block: ChatBlock = { kind: "system", text };
        subagents.set(ev.id, { block, label, tools: 0 });
        blocks.push(block);
      }
      return {};
    }
    case "subagent_progress": {
      const entry = subagents.get(ev.id);
      if (entry) {
        entry.tools++;
        entry.block.text = `▸ ${entry.label} · ${entry.tools} tool call(s) · ${ev.message}`;
      }
      return {};
    }
    case "subagent_end": {
      const entry = subagents.get(ev.id);
      if (entry) {
        entry.block.text = `${ev.ok ? "✓" : ev.aborted ? "■" : "✗"} ${entry.label}${ev.aborted ? " · stopped" : ""} · ${ev.steps} steps · ${formatTokenCount(ev.totalTokens)} tokens`;
        subagents.delete(ev.id);
      }
      return {};
    }
    case "failover":
      blocks.push({ kind: "system", text: `⇄ Failover: ${ev.from} → ${ev.to} (${ev.reason})` });
      return {};
    case "route":
      if (ev.switched) blocks.push({ kind: "system", text: `⇄ Route: now serving from ${ev.target}${ev.reason ? ` (${ev.reason})` : ""}` });
      return {};
    case "stream_reset": {
      const last = blocks[blocks.length - 1];
      if (last && last.kind === "assistant") {
        last.text = "";
        last.thinking = "";
        last.running = true;
      }
      return {};
    }
    case "warning":
      blocks.push({ kind: "system", text: `⚠ ${ev.message}` });
      return {};
    case "info":
      blocks.push({ kind: "system", text: ev.message });
      return {};
    case "error":
      blocks.push({ kind: "error", text: ev.message });
      return {};
    case "turn_end":
      for (const b of blocks) {
        if (b.running) b.running = false;
      }
      if (ev.aborted) blocks.push({ kind: "system", text: "[Turn cancelled by user]" });
      return { streaming: false, turnEnded: true };
    default:
      return {};
  }
}

export function replaySessionBlocks(store: SessionStore): ChatBlock[] {
  const restored = reconstructActiveMessages(store);
  const out: ChatBlock[] = [
    { kind: "system", text: `Resumed session ${store.sessionId} (${restored.length} active messages).` },
  ];
  for (const msg of restored) {
    if (msg.role === "user") {
      const clean = msg.content.replace(/^<env[^>]*\/>\n?/, "");
      out.push({ kind: msg.metadata?.isCompactionSummary ? "compaction" : "user", text: clean });
    } else if (msg.role === "assistant") {
      out.push({ kind: "assistant", text: msg.content, thinking: msg.thinking });
    } else if (msg.role === "tool") {
      out.push({ kind: "tool", title: msg.toolName ?? "tool", text: msg.content, ok: !msg.isError });
    }
  }
  return out;
}
