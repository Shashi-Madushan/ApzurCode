import { padRightVisible, STYLE, truncateVisible, visibleWidth } from "./screen.ts";
import type { SuggestionItem } from "./suggestions.ts";

export interface SuggestionPopupParams {
  visible: SuggestionItem[];
  windowStart: number;
  selectedIdx: number;
  total: number;
  cols: number;
  cwdShort: string;
}

export function buildSuggestionPopup(p: SuggestionPopupParams): string[] {
  const { visible, windowStart, selectedIdx, total, cols, cwdShort } = p;
  if (visible.length === 0) return [];
  const lines: string[] = [];
  const boxW = Math.max(30, Math.min(cols - 2, 96));
  const isMention = visible[0]?.kind === "file" || visible[0]?.kind === "dir";
  const rangeSuffix =
    total > visible.length
      ? ` (${windowStart + 1}-${windowStart + visible.length} of ${total})`
      : isMention
        ? ""
        : ` (${total})`;
  const rawTitle = isMention
    ? ` PWD Mentions (${cwdShort})${rangeSuffix} — Tab/Enter `
    : ` Slash Commands${rangeSuffix} — Enter to run · Tab to complete `;
  const title = truncateVisible(rawTitle, Math.max(10, boxW - 6));
  const ruleFill = Math.max(1, boxW - visibleWidth(title) - 3);
  lines.push(` ${STYLE.dim}╭─${STYLE.cyan}${title}${STYLE.reset}${STYLE.dim}${"─".repeat(ruleFill)}╮${STYLE.reset}`);

  const labelColW = Math.min(34, Math.max(16, Math.floor((boxW - 6) * 0.45)));
  const descColW = Math.max(8, boxW - labelColW - 6);

  visible.forEach((s, idx) => {
    const selected = windowStart + idx === selectedIdx;
    const prefix = selected ? "▸" : " ";
    const icon = s.kind === "dir" ? " [dir] " : s.kind === "file" ? " " : s.kind === "subcommand" ? " ↳ " : " ";
    const labelCol = padRightVisible(`${prefix}${icon}${s.label}`, labelColW);
    const descCol = truncateVisible(s.description, descColW);
    if (selected) {
      const rowPlain = padRightVisible(`${labelCol} ${descCol}`, boxW - 4, STYLE.bgSelect);
      lines.push(` ${STYLE.dim}│${STYLE.reset} ${STYLE.bgSelect}${STYLE.bold}${rowPlain}${STYLE.reset} ${STYLE.dim}│${STYLE.reset}`);
    } else {
      const rowBody = padRightVisible(`${labelCol} ${STYLE.dim}${descCol}${STYLE.reset}`, boxW - 4);
      lines.push(` ${STYLE.dim}│${STYLE.reset} ${rowBody} ${STYLE.dim}│${STYLE.reset}`);
    }
  });
  lines.push(` ${STYLE.dim}╰${"─".repeat(boxW - 2)}╯${STYLE.reset}`);
  return lines;
}
