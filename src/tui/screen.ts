export const ESC = "\x1b";

export const STYLE = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  inverse: "\x1b[7m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  bgDark: "\x1b[48;5;235m",
  bgHeader: "\x1b[48;5;236m",
  bgSelect: "\x1b[48;5;24m",
  bgModal: "\x1b[48;5;234m",
  bgInput: "\x1b[48;5;235m",
};

const ANSI_REGEX = /\x1b\[[0-9;?]*[a-zA-Z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

export function visibleWidth(text: string): number {
  return stripAnsi(text).length;
}

export function truncateVisible(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  let vis = 0;
  let i = 0;
  let out = "";
  while (i < text.length) {
    if (text[i] === "\x1b") {
      const m = text.slice(i).match(/^\x1b\[[0-9;?]*[a-zA-Z]/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (vis >= maxCols) break;
    out += text[i];
    vis++;
    i++;
  }
  return out + STYLE.reset;
}

export function padRightVisible(text: string, width: number): string {
  const w = visibleWidth(text);
  if (w >= width) return truncateVisible(text, width);
  return text + " ".repeat(width - w);
}

/**
 * Word/character wrap a plain or ANSI-styled line to fit maxWidth columns.
 */
export function wrapLine(line: string, maxWidth: number): string[] {
  if (maxWidth <= 4) return [truncateVisible(line, maxWidth)];
  const plain = stripAnsi(line);
  if (plain.length <= maxWidth) return [line];

  // If line contains ANSI codes, slice cleanly while preserving active codes per chunk
  if (plain.length !== line.length) {
    const out: string[] = [];
    let current = "";
    let vis = 0;
    let activeCodes = "";
    let i = 0;

    while (i < line.length) {
      if (line[i] === "\x1b") {
        const m = line.slice(i).match(/^\x1b\[[0-9;?]*[a-zA-Z]/);
        if (m) {
          current += m[0];
          activeCodes = m[0] === STYLE.reset ? "" : activeCodes + m[0];
          i += m[0].length;
          continue;
        }
      }
      current += line[i];
      vis++;
      i++;
      if (vis >= maxWidth) {
        out.push(current + STYLE.reset);
        current = activeCodes;
        vis = 0;
      }
    }
    if (vis > 0 || out.length === 0) out.push(current + STYLE.reset);
    return out;
  }

  // Plain text: prefer breaking on spaces
  const result: string[] = [];
  let remaining = line;
  while (remaining.length > maxWidth) {
    let breakAt = remaining.lastIndexOf(" ", maxWidth);
    if (breakAt <= Math.floor(maxWidth * 0.35)) {
      breakAt = maxWidth;
    }
    result.push(remaining.slice(0, breakAt).trimEnd());
    remaining = remaining.slice(breakAt).trimStart();
  }
  result.push(remaining);
  return result;
}

export class TerminalScreen {
  private active = false;

  get cols(): number {
    return Math.max(40, process.stdout.columns || 100);
  }

  get rows(): number {
    return Math.max(12, process.stdout.rows || 30);
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
    }
    // Alternate screen + hide cursor + enable SGR mouse wheel + bracketed paste
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[?2004h");
  }

  exit(): void {
    if (!this.active) return;
    this.active = false;
    // Disable bracketed paste + mouse + show cursor + leave alternate screen
    process.stdout.write("\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Synchronized, flicker-free full-frame flush.
   */
  flushFrame(lines: string[], cursorPos?: { row: number; col: number }): void {
    if (!this.active) return;
    const totalRows = this.rows;
    const cols = this.cols;
    let buf = "\x1b[?2026h\x1b[?25l\x1b[H";

    for (let r = 0; r < totalRows; r++) {
      const line = lines[r] ?? "";
      buf += padRightVisible(line, cols) + STYLE.reset;
      if (r < totalRows - 1) buf += "\r\n";
    }

    if (cursorPos) {
      const clampedRow = Math.max(1, Math.min(totalRows, cursorPos.row));
      const clampedCol = Math.max(1, Math.min(cols, cursorPos.col));
      buf += `\x1b[${clampedRow};${clampedCol}H\x1b[?25h`;
    }
    buf += "\x1b[?2026l";
    process.stdout.write(buf);
  }
}
