import type { AgentEvent } from "../core/events.ts";
import { formatTokenCount } from "../context/token-counter.ts";
import type { KeyEvent } from "./keyparser.ts";
import type { OverlayBox } from "./modals.ts";
import { STYLE, wrapLine } from "./screen.ts";

export type SubagentStatus = "queued" | "running" | "done" | "failed" | "stopped";

export interface SubagentEntry {
  id: string;
  name: string;
  type: string;
  description: string;
  status: SubagentStatus;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  tools: number;
  activity: string[];
  steps: number;
  tokens: number;
  report?: string;
  transcript?: string;
}

const ACTIVITY_KEPT = 8;

export class SubagentRoster {
  private entries = new Map<string, SubagentEntry>();

  apply(ev: AgentEvent, now = Date.now()): boolean {
    if (ev.type === "subagent_queued") {
      if (!this.entries.has(ev.id)) {
        this.entries.set(ev.id, { id: ev.id, name: ev.name, type: "", description: "", status: "queued", queuedAt: now, tools: 0, activity: [], steps: 0, tokens: 0 });
      }
      return true;
    }
    const e = "id" in ev ? this.entries.get(ev.id) : undefined;
    if (!e) return false;
    if (ev.type === "subagent_start") {
      Object.assign(e, { type: ev.subagentType, description: ev.description, status: "running", startedAt: now });
    } else if (ev.type === "subagent_progress") {
      e.tools++;
      e.activity.push(ev.message);
      if (e.activity.length > ACTIVITY_KEPT) e.activity.shift();
    } else if (ev.type === "subagent_end") {
      Object.assign(e, {
        status: ev.aborted ? "stopped" : ev.ok ? "done" : "failed",
        endedAt: now,
        steps: ev.steps,
        tokens: ev.totalTokens,
        report: ev.report,
        transcript: ev.transcript,
      });
    } else return false;
    return true;
  }

  /** Active agents first, then finished ones, newest first within each group. */
  list(): SubagentEntry[] {
    const active = (e: SubagentEntry) => e.status === "running" || e.status === "queued";
    return Array.from(this.entries.values()).sort((a, b) => Number(active(b)) - Number(active(a)) || b.queuedAt - a.queuedAt);
  }

  counts(): { running: number; queued: number } {
    let running = 0;
    let queued = 0;
    for (const e of this.entries.values()) {
      if (e.status === "running") running++;
      else if (e.status === "queued") queued++;
    }
    return { running, queued };
  }
}

export interface AgentsModal {
  kind: "agents";
  selectedIdx: number;
  viewId: string | null;
  scroll: number;
}

export function createAgentsModal(): AgentsModal {
  return { kind: "agents", selectedIdx: 0, viewId: null, scroll: 0 };
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

const STATUS_STYLE: Record<SubagentStatus, string> = {
  running: `${STYLE.cyan}● running${STYLE.reset}`,
  queued: `${STYLE.yellow}○ queued${STYLE.reset}`,
  done: `${STYLE.green}✓ done${STYLE.reset}`,
  failed: `${STYLE.red}✗ failed${STYLE.reset}`,
  stopped: `${STYLE.dim}■ stopped${STYLE.reset}`,
};

function stats(e: SubagentEntry, now: number): string {
  const elapsed = formatElapsed((e.endedAt ?? now) - (e.startedAt ?? e.queuedAt));
  const parts = [elapsed, `${e.tools} tool call${e.tools === 1 ? "" : "s"}`];
  if (e.endedAt) parts.push(`${e.steps} steps`, `${formatTokenCount(e.tokens)} tokens`);
  return parts.join(" · ");
}

export function buildAgentsBox(modal: AgentsModal, roster: SubagentRoster, profiles: string[], cols: number, maxBody: number, now = Date.now()): OverlayBox {
  const entries = roster.list();
  const { running, queued } = roster.counts();
  const innerW = Math.max(16, cols - 4);
  const viewed = modal.viewId ? entries.find((e) => e.id === modal.viewId) : undefined;

  if (viewed) {
    const active = viewed.status === "running" || viewed.status === "queued";
    const body: string[] = [`${STATUS_STYLE[viewed.status]} ${STYLE.dim}${stats(viewed, now)}${STYLE.reset}`];
    if (viewed.description) body.push(...wrapLine(`${STYLE.bold}Task:${STYLE.reset} ${viewed.description}`, innerW));
    body.push("", `${STYLE.bold}Recent activity${STYLE.reset}`);
    body.push(...(viewed.activity.length ? viewed.activity.map((a) => `${STYLE.dim}  ${a}${STYLE.reset}`) : [`${STYLE.dim}  (no tool calls yet)${STYLE.reset}`]));
    if (viewed.report) {
      body.push("", `${STYLE.bold}${viewed.status === "done" ? "Report" : "Result"}${STYLE.reset}`);
      for (const line of viewed.report.split("\n")) body.push(...wrapLine(line, innerW));
    }
    if (viewed.transcript) body.push("", ...wrapLine(`${STYLE.dim}Transcript: ${viewed.transcript}${STYLE.reset}`, innerW));
    modal.scroll = Math.max(0, Math.min(modal.scroll, body.length - maxBody));
    return {
      title: `${viewed.name} (${viewed.type || "subagent"})`,
      lines: body.slice(modal.scroll, modal.scroll + maxBody),
      footer: `↑/↓ scroll${active ? " · x: stop this agent" : ""} · Esc: back`,
    };
  }

  if (modal.selectedIdx >= entries.length) modal.selectedIdx = Math.max(0, entries.length - 1);
  const maxRows = Math.max(1, maxBody - 2);
  const start = Math.max(0, Math.min(modal.selectedIdx - Math.floor(maxRows / 2), entries.length - maxRows));
  const slice = entries.slice(start, start + maxRows);
  const lines = slice.length
    ? slice.map((e, i) => {
        const isSel = start + i === modal.selectedIdx;
        const label = `${e.name}${e.description ? `: ${e.description}` : ""}`;
        const row = `${isSel ? "❯ " : "  "}${STATUS_STYLE[e.status]}  ${label}  ${STYLE.dim}${stats(e, now)}${STYLE.reset}`;
        return isSel ? `${STYLE.bgSelect}${STYLE.bold}${row}${STYLE.reset}` : row;
      })
    : [`${STYLE.dim}No subagents in this session yet. The agent starts them with the task tool.${STYLE.reset}`];
  lines.push("", `${STYLE.dim}Profiles: ${profiles.join(", ")}${STYLE.reset}`);

  return {
    title: `Subagents · ${running} running · ${queued} queued · ${entries.length} total`,
    lines,
    hits: slice.map((_, i) => ({ line: i, index: start + i })),
    footer: entries.length ? "↑/↓ move · Enter: view · x: stop · Esc: close" : "Esc: close",
  };
}

/** Handles a key in the agents panel; returns "closed" when it should close. */
export function handleAgentsKey(modal: AgentsModal, ev: KeyEvent, roster: SubagentRoster, stop: (id: string) => void): "closed" | undefined {
  const entries = roster.list();
  if (modal.viewId) {
    if (ev.type === "escape" || ev.type === "left") {
      modal.viewId = null;
      modal.scroll = 0;
    } else if (ev.type === "up" || (ev.type === "wheel" && ev.direction === "up")) modal.scroll = Math.max(0, modal.scroll - 1);
    else if (ev.type === "down" || (ev.type === "wheel" && ev.direction === "down")) modal.scroll++;
    else if (ev.type === "pageup") modal.scroll = Math.max(0, modal.scroll - 10);
    else if (ev.type === "pagedown") modal.scroll += 10;
    else if (ev.type === "char" && ev.text.toLowerCase() === "x") stop(modal.viewId);
    return undefined;
  }
  if (ev.type === "escape") return "closed";
  if (ev.type === "up") modal.selectedIdx = Math.max(0, modal.selectedIdx - 1);
  else if (ev.type === "down") modal.selectedIdx = Math.min(Math.max(0, entries.length - 1), modal.selectedIdx + 1);
  else if ((ev.type === "enter" || ev.type === "right") && entries[modal.selectedIdx]) {
    modal.viewId = entries[modal.selectedIdx]!.id;
    modal.scroll = 0;
  } else if (ev.type === "char" && ev.text.toLowerCase() === "x" && entries[modal.selectedIdx]) stop(entries[modal.selectedIdx]!.id);
  return undefined;
}
