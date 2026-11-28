import type { SessionSummary } from "../session/store.ts";
import type { PermissionMode } from "../core/types.ts";
import type { PermissionRequest } from "../tools/permissions.ts";
import { formatRelativeAge } from "./format.ts";
import type { OverlayBox, PanelHit } from "./modals.ts";
import type { AgentsModal } from "./agents-panel.ts";
import type { AidlcModal } from "./aidlc-panel.ts";
import type { ProviderManagerState } from "./provider-modal.ts";
import { STYLE, wrapLine } from "./screen.ts";

export type ActiveModal =
  | {
      kind: "picker";
      title: string;
      subtitle: string;
      footer: string;
      query: string;
      selectedIdx: number;
      enableModelActions?: boolean;
      items: Array<{ label: string; detail: string; searchText: string; value: unknown }>;
      onAction: (value: unknown, action: "select" | "favorite" | "compaction" | "refresh") => void | Promise<void>;
    }
  | {
      kind: "permission";
      req: PermissionRequest;
      selectedIdx: number;
      resolve: (ans: "once" | "session" | "deny") => void;
    }
  | AidlcModal
  | AgentsModal
  | {
      kind: "providers";
      state: ProviderManagerState;
    }
  | {
      kind: "sessions";
      sessions: SessionSummary[];
      query: string;
      selectedIdx: number;
      markedIds: Set<string>;
      confirmDelete: boolean;
    };

type PickerModal = Extract<ActiveModal, { kind: "picker" }>;
type PermissionModal = Extract<ActiveModal, { kind: "permission" }>;
type SessionsModal = Extract<ActiveModal, { kind: "sessions" }>;

export function filterPickerItems(modal: PickerModal): PickerModal["items"] {
  const q = modal.query.toLowerCase();
  return modal.items.filter((it) => !q || it.searchText.toLowerCase().includes(q));
}

export function filterSessions(modal: SessionsModal): SessionSummary[] {
  const q = modal.query.toLowerCase();
  return modal.sessions.filter(
    (s) => !q || s.sessionId.toLowerCase().includes(q) || s.preview.toLowerCase().includes(q)
  );
}

export function buildPickerBox(modal: PickerModal, maxBody: number): OverlayBox {
  const filtered = filterPickerItems(modal);
  if (modal.selectedIdx >= filtered.length) modal.selectedIdx = Math.max(0, filtered.length - 1);
  const maxRows = Math.max(3, maxBody - 2);
  const start = Math.max(0, modal.selectedIdx - Math.floor(maxRows / 2));
  const slice = filtered.slice(start, start + maxRows);
  const selected = modal.selectedIdx;

  return {
    title: modal.title,
    subtitle: modal.subtitle,
    footer: modal.footer,
    hits: slice.map((_, i) => ({ line: 2 + i, index: start + i })),
    lines: [
      `${STYLE.yellow}Search:${STYLE.reset} ${modal.query}${STYLE.dim}▌${STYLE.reset}`,
      "",
      ...(slice.length === 0
        ? [`${STYLE.dim}(no matching items)${STYLE.reset}`]
        : slice.map((it, i) => {
            const isSel = start + i === selected;
            const line = `${isSel ? "❯ " : "  "}${it.label} ${STYLE.dim}${it.detail}${STYLE.reset}`;
            return isSel ? `${STYLE.bgSelect}${STYLE.bold}${line}${STYLE.reset}` : line;
          })),
    ],
  };
}

export function buildPermissionBox(modal: PermissionModal, cols: number, mode: PermissionMode): OverlayBox {
  const innerW = Math.max(16, cols - 4);
  const choices = [
    { label: "[y] Allow once", color: STYLE.green },
    { label: "[a] Always this session", color: STYLE.cyan },
    { label: "[n] Deny", color: STYLE.red },
  ];
  const selected = modal.selectedIdx;
  const summaryLines = wrapLine(modal.req.summary, innerW).slice(0, 6).map((line) => `${STYLE.bold}${line}${STYLE.reset}`);
  const render = (c: (typeof choices)[number], idx: number) =>
    idx === selected ? `${STYLE.bgSelect}${STYLE.bold} ❯ ${c.label} ${STYLE.reset}` : `   ${c.color}${c.label}${STYLE.reset}`;
  const inline = innerW >= 62;
  const choiceLines = inline ? [choices.map((c, i) => render(c, i)).join("  ")] : choices.map((c, i) => render(c, i));
  const actions = ["once", "session", "deny"] as const;
  const hits: PanelHit[] = [];
  let offset = 0;
  choices.forEach((c, i) => {
    const width = 3 + c.label.length + (i === selected ? 1 : 0);
    hits.push(
      inline
        ? { line: summaryLines.length, index: i, action: actions[i], fromCol: offset, toCol: offset + width }
        : { line: summaryLines.length + i, index: i, action: actions[i] }
    );
    offset += width + 2;
  });

  return {
    title: `Permission required · ${modal.req.toolName} · ${mode}`,
    lines: [...summaryLines, ...choiceLines],
    hits,
    footer: "←/→ + Enter · y / a / n · Esc to deny",
  };
}

export function buildSessionsBox(modal: SessionsModal, maxBody: number, currentSessionId: string): OverlayBox {
  const filtered = filterSessions(modal);
  if (modal.selectedIdx >= filtered.length) modal.selectedIdx = Math.max(0, filtered.length - 1);
  const maxRows = Math.max(3, maxBody - 2 - (modal.confirmDelete ? 2 : 0));
  const start = Math.max(0, modal.selectedIdx - Math.floor(maxRows / 2));
  const slice = filtered.slice(start, start + maxRows);
  const markedCount = modal.markedIds.size;

  const lines: string[] = [
    `${STYLE.yellow}Filter:${STYLE.reset} ${modal.query}${STYLE.dim}▌${STYLE.reset}` +
      (markedCount > 0 ? `   ${STYLE.cyan}${STYLE.bold}${markedCount} selected${STYLE.reset}` : ""),
    "",
    ...(slice.length === 0
      ? [`${STYLE.dim}(no saved sessions found)${STYLE.reset}`]
      : slice.map((s, i) => {
          const isSel = start + i === modal.selectedIdx;
          const check = modal.markedIds.has(s.sessionId) ? `${STYLE.red}[x]${STYLE.reset}` : `${STYLE.dim}[ ]${STYLE.reset}`;
          const curTag = s.sessionId === currentSessionId ? ` ${STYLE.green}(current)${STYLE.reset}` : "";
          const meta = `${formatRelativeAge(s.updatedAt)} · ${s.entryCount} entries`;
          const row = `${isSel ? "▸ " : "  "}${check} ${s.sessionId.slice(0, 14)}${curTag}  ${STYLE.dim}${meta} · ${s.preview}${STYLE.reset}`;
          return isSel ? `${STYLE.bgSelect}${STYLE.bold}${row}${STYLE.reset}` : row;
        })),
  ];

  if (modal.confirmDelete) {
    const targetCount = markedCount > 0 ? markedCount : filtered[modal.selectedIdx] ? 1 : 0;
    lines.push(
      "",
      `${STYLE.red}${STYLE.bold}Confirm delete ${targetCount} session${targetCount === 1 ? "" : "s"}? Press [y] to delete permanently, or any other key to cancel.${STYLE.reset}`
    );
  }

  return {
    hits: slice.map((_, i) => ({ line: 2 + i, index: start + i })),
    title: `Session History Manager (${modal.sessions.length} saved)`,
    subtitle: "↑/↓ move · Space: toggle select · a: select all · d/Del: delete selected · Enter: resume",
    lines,
    footer: "Type to filter · Space: multi-select · d: delete · Enter: resume · Esc: close",
  };
}
