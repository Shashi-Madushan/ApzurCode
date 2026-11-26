import { padRightVisible, STYLE, truncateVisible } from "./screen.ts";

export interface OverlayBox {
  title: string;
  subtitle?: string;
  lines: string[];
  footer?: string;
}

/**
 * Composites a centered bordered overlay modal onto an existing frame buffer
 * without destroying the underlying conversation viewport.
 */
export function compositeOverlay(
  baseLines: string[],
  cols: number,
  rows: number,
  box: OverlayBox
): string[] {
  const out = [...baseLines];
  const boxWidth = Math.min(cols - 4, Math.max(54, Math.floor(cols * 0.82)));
  const innerWidth = boxWidth - 4;
  const maxBodyLines = Math.max(4, rows - 8);
  const body = box.lines.slice(0, maxBodyLines);

  const modalLines: string[] = [];
  const topBorder = `╭${"─".repeat(boxWidth - 2)}╮`;
  const midBorder = `├${"─".repeat(boxWidth - 2)}┤`;
  const botBorder = `╰${"─".repeat(boxWidth - 2)}╯`;

  modalLines.push(`${STYLE.bgModal}${STYLE.cyan}${topBorder}${STYLE.reset}`);
  modalLines.push(
    `${STYLE.bgModal}${STYLE.cyan}│ ${STYLE.bold}${padRightVisible(box.title, innerWidth)}${STYLE.reset}${STYLE.bgModal}${STYLE.cyan} │${STYLE.reset}`
  );
  if (box.subtitle) {
    modalLines.push(
      `${STYLE.bgModal}${STYLE.cyan}│ ${STYLE.dim}${padRightVisible(box.subtitle, innerWidth)}${STYLE.reset}${STYLE.bgModal}${STYLE.cyan} │${STYLE.reset}`
    );
  }
  modalLines.push(`${STYLE.bgModal}${STYLE.cyan}${midBorder}${STYLE.reset}`);

  for (const line of body) {
    modalLines.push(
      `${STYLE.bgModal}${STYLE.cyan}│ ${STYLE.reset}${STYLE.bgModal}${padRightVisible(line, innerWidth)}${STYLE.reset}${STYLE.bgModal}${STYLE.cyan} │${STYLE.reset}`
    );
  }

  if (box.footer) {
    modalLines.push(`${STYLE.bgModal}${STYLE.cyan}${midBorder}${STYLE.reset}`);
    modalLines.push(
      `${STYLE.bgModal}${STYLE.cyan}│ ${STYLE.dim}${padRightVisible(box.footer, innerWidth)}${STYLE.reset}${STYLE.bgModal}${STYLE.cyan} │${STYLE.reset}`
    );
  }
  modalLines.push(`${STYLE.bgModal}${STYLE.cyan}${botBorder}${STYLE.reset}`);

  const startRow = Math.max(1, Math.floor((rows - modalLines.length) / 2));
  const leftPad = Math.max(0, Math.floor((cols - boxWidth) / 2));

  for (let i = 0; i < modalLines.length; i++) {
    const r = startRow + i;
    if (r >= 0 && r < rows) {
      out[r] = `${" ".repeat(leftPad)}${truncateVisible(modalLines[i]!, cols - leftPad)}`;
    }
  }

  return out;
}
