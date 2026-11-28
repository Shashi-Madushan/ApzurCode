import { isOtherOption, type Question } from "../aidlc/questions.ts";
import type { KeyEvent } from "./keyparser.ts";
import type { OverlayBox, PanelHit } from "./modals.ts";
import { STYLE, wrapLine } from "./screen.ts";

export type AidlcModal =
  | {
      kind: "aidlc";
      mode: "gate";
      title: string;
      detail: string[];
      selectedIdx: number;
      typing: boolean;
      text: string;
      finish: (reply: string | null) => void;
    }
  | {
      kind: "aidlc";
      mode: "questions";
      title: string;
      file: string;
      questions: Question[];
      qIdx: number;
      answers: string[];
      selectedIdx: number;
      typing: boolean;
      text: string;
      finish: (reply: string | null, answers?: Map<number, string>) => void;
    };

export type GateModal = Extract<AidlcModal, { mode: "gate" }>;
export type QuestionsModal = Extract<AidlcModal, { mode: "questions" }>;

export type AidlcPanelResult = "open" | "closed";

const GATE_CHOICES = ["[a] Approve and continue", "[c] Request changes"];

export function createGateModal(title: string, detail: string[], finish: (reply: string | null) => void): GateModal {
  return { kind: "aidlc", mode: "gate", title, detail, selectedIdx: 0, typing: false, text: "", finish };
}

export function createQuestionsModal(
  title: string,
  file: string,
  questions: Question[],
  finish: (reply: string | null, answers?: Map<number, string>) => void
): QuestionsModal {
  return { kind: "aidlc", mode: "questions", title, file, questions, qIdx: 0, answers: [], selectedIdx: 0, typing: questions[0]?.options.length === 0, text: "", finish };
}

function row(selected: boolean, label: string): string {
  return selected ? `${STYLE.bgSelect}${STYLE.bold} ❯ ${label} ${STYLE.reset}` : `   ${label}`;
}

export function buildAidlcBox(modal: AidlcModal, cols: number): OverlayBox {
  const innerW = Math.max(16, cols - 4);
  const lines: string[] = [];
  const hits: PanelHit[] = [];

  if (modal.mode === "gate") {
    for (const d of modal.detail) lines.push(...wrapLine(d, innerW).map((l) => `${STYLE.bold}${l}${STYLE.reset}`));
    if (modal.typing) {
      lines.push(`${STYLE.yellow}Changes:${STYLE.reset} ${modal.text}${STYLE.dim}▌${STYLE.reset}`);
    } else {
      GATE_CHOICES.forEach((label, i) => {
        hits.push({ line: lines.length, index: i });
        lines.push(row(i === modal.selectedIdx, i === 0 ? `${STYLE.green}${label}${STYLE.reset}` : label));
      });
    }
    return {
      title: `AI-DLC · ${modal.title}`,
      lines,
      hits,
      footer: modal.typing ? "Enter to send · Esc back" : "↑/↓ + Enter · a approve · c changes · Esc cancels the run",
    };
  }

  const q = modal.questions[modal.qIdx]!;
  lines.push(`${STYLE.dim}Question ${modal.qIdx + 1} of ${modal.questions.length}${STYLE.reset}`);
  lines.push(...wrapLine(q.title, innerW).map((l) => `${STYLE.bold}${l}${STYLE.reset}`));
  if (modal.typing) {
    lines.push(`${STYLE.yellow}Answer:${STYLE.reset} ${modal.text}${STYLE.dim}▌${STYLE.reset}`);
  } else {
    q.options.forEach((o, i) => {
      hits.push({ line: lines.length, index: i });
      lines.push(row(i === modal.selectedIdx, `${o.letter}) ${o.text}`));
    });
  }
  return {
    title: `AI-DLC · ${modal.title}`,
    lines,
    hits,
    footer: modal.typing ? "Enter to save · Esc back" : "letter or ↑/↓ + Enter · ← previous · Esc cancels the run",
  };
}

function advance(modal: Extract<AidlcModal, { mode: "questions" }>, answer: string): AidlcPanelResult {
  modal.answers[modal.qIdx] = answer;
  modal.text = "";
  if (modal.qIdx + 1 < modal.questions.length) {
    modal.qIdx++;
    modal.selectedIdx = 0;
    modal.typing = modal.questions[modal.qIdx]!.options.length === 0;
    return "open";
  }
  modal.typing = false;
  const map = new Map<number, string>();
  modal.questions.forEach((q, i) => map.set(q.ordinal, modal.answers[i] ?? ""));
  modal.finish("done", map);
  return "closed";
}

function pickOption(modal: Extract<AidlcModal, { mode: "questions" }>, index: number): AidlcPanelResult {
  const q = modal.questions[modal.qIdx]!;
  const option = q.options[index];
  if (!option) return "open";
  if (isOtherOption(option)) {
    modal.typing = true;
    modal.selectedIdx = index;
    modal.text = "";
    return "open";
  }
  return advance(modal, option.letter);
}

export function handleAidlcKey(modal: AidlcModal, ev: KeyEvent): AidlcPanelResult {
  if (modal.typing) {
    if (ev.type === "escape") {
      if (modal.mode === "questions" && modal.questions[modal.qIdx]!.options.length === 0) {
        modal.finish(null);
        return "closed";
      }
      modal.typing = false;
      modal.text = "";
    } else if (ev.type === "backspace") {
      modal.text = modal.text.slice(0, -1);
    } else if (ev.type === "char" || ev.type === "paste") {
      modal.text += ev.text.replace(/\r?\n/g, " ");
    } else if (ev.type === "enter" && modal.text.trim()) {
      if (modal.mode === "gate") {
        modal.finish(modal.text.trim());
        return "closed";
      }
      const q = modal.questions[modal.qIdx]!;
      const other = q.options[modal.selectedIdx];
      return advance(modal, other ? `${other.letter}: ${modal.text.trim()}` : modal.text.trim());
    }
    return "open";
  }

  if (ev.type === "escape") {
    modal.finish(null);
    return "closed";
  }

  if (modal.mode === "gate") {
    const choose = (index: number): AidlcPanelResult => {
      if (index === 0) {
        modal.finish("approve");
        return "closed";
      }
      modal.typing = true;
      return "open";
    };
    if (ev.type === "up" || ev.type === "left") modal.selectedIdx = 0;
    else if (ev.type === "down" || ev.type === "right") modal.selectedIdx = 1;
    else if (ev.type === "enter") return choose(modal.selectedIdx);
    else if (ev.type === "char") {
      const key = ev.text.toLowerCase();
      if (key === "a" || key === "y") return choose(0);
      if (key === "c") return choose(1);
    }
    return "open";
  }

  const q = modal.questions[modal.qIdx]!;
  if (ev.type === "up") modal.selectedIdx = Math.max(0, modal.selectedIdx - 1);
  else if (ev.type === "down") modal.selectedIdx = Math.min(q.options.length - 1, modal.selectedIdx + 1);
  else if (ev.type === "left" && modal.qIdx > 0) {
    modal.qIdx--;
    modal.selectedIdx = 0;
  } else if (ev.type === "enter") return pickOption(modal, modal.selectedIdx);
  else if (ev.type === "char") {
    const index = q.options.findIndex((o) => o.letter.toLowerCase() === ev.text.toLowerCase());
    if (index >= 0) return pickOption(modal, index);
  }
  return "open";
}
