import { padRightVisible, STYLE, truncateVisible, visibleWidth } from "./screen.ts";

export interface OverlayBox {
  title: string;
  subtitle?: string;
  lines: string[];
  footer?: string;
}

/** Rows a docked panel spends on its border, plus the subtitle line when there is one. */
export const PANEL_CHROME_ROWS = 3;

function ruleLine(left: string, label: string, right: string, width: number, dim = false): string {
  const text = label ? ` ${label} ` : "";
  const fill = Math.max(0, width - 2 - 1 - visibleWidth(text));
  const labelStyled = dim ? `${STYLE.dim}${text}${STYLE.reset}${STYLE.bgModal}${STYLE.cyan}` : `${STYLE.bold}${text}${STYLE.reset}${STYLE.bgModal}${STYLE.cyan}`;
  return `${STYLE.bgModal}${STYLE.cyan}${left}─${truncateVisible(labelStyled, Math.max(0, width - 4))}${"─".repeat(fill)}${right}${STYLE.reset}`;
}

/**
 * Draws a full-width panel whose bottom edge sits on `dockEnd` (the row where the input
 * composer starts), so the conversation stays visible above it and the prompt stays below it.
 */
export function dockOverlay(baseLines: string[], cols: number, dockEnd: number, maxBody: number, box: OverlayBox): string[] {
  const out = [...baseLines];
  const innerWidth = Math.max(8, cols - 4);
  const body = box.lines.slice(0, Math.max(1, maxBody));
  const preserveBg = (line: string): string => line.replaceAll(STYLE.reset, `${STYLE.reset}${STYLE.bgModal}`);
  const row = (content: string) =>
    `${STYLE.bgModal}${STYLE.cyan}│ ${STYLE.reset}${STYLE.bgModal}${preserveBg(padRightVisible(content, innerWidth, STYLE.bgModal))}${STYLE.reset}${STYLE.bgModal}${STYLE.cyan} │${STYLE.reset}`;

  const panel: string[] = [ruleLine("╭", box.title, "╮", cols)];
  if (box.subtitle) panel.push(row(`${STYLE.dim}${box.subtitle}${STYLE.reset}`));
  for (const line of body) panel.push(row(line));
  panel.push(ruleLine("╰", box.footer ?? "", "╯", cols, true));

  const start = Math.max(0, dockEnd - panel.length);
  for (let i = 0; i < panel.length; i++) {
    const r = start + i;
    if (r >= 0 && r < out.length) out[r] = truncateVisible(panel[i]!, cols);
  }
  return out;
}
