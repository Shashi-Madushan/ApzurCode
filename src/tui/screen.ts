export const ESC = "\x1b";

export const STYLE = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  inverse: "\x1b[7m",
  black: "\x1b[30m",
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
  bgCyan: "\x1b[46m",
  bgGreen: "\x1b[42m",
  bgYellow: "\x1b[43m",
  bgMagenta: "\x1b[45m",
  bgBlue: "\x1b[44m",
};

const ANSI_REGEX = /\x1b\[[0-9;?]*[a-zA-Z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

function charDisplayWidth(cp: number): number {
  if (cp === 0) return 0;
  // Combining marks
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) {
    return 0;
  }
  // Wide CJK & Emoji ranges
  if (
    cp >= 0x1f300 ||
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
  ) {
    return 2;
  }
  return 1;
}

export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    width += charDisplayWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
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
    const cp = text.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const w = charDisplayWidth(cp);
    if (vis + w > maxCols) break;
    out += ch;
    vis += w;
    i += ch.length;
  }
  return out + STYLE.reset;
}

export function padRightVisible(text: string, width: number, fillStyle = ""): string {
  const w = visibleWidth(text);
  if (w >= width) return truncateVisible(text, width);
  return text + fillStyle + " ".repeat(width - w) + (fillStyle ? STYLE.reset : "");
}

/**
 * Joins left and right content on a single row of exact width `cols`,
 * truncating left if needed so the row never overflows the terminal window.
 */
export function fitLeftRight(left: string, right: string, cols: number, bgStyle = ""): string {
  const rightW = visibleWidth(right);
  if (rightW >= cols - 2) {
    return padRightVisible(truncateVisible(left, cols), cols, bgStyle);
  }
  const maxLeft = Math.max(0, cols - rightW - 1);
  const clippedLeft = visibleWidth(left) > maxLeft ? truncateVisible(left, maxLeft) : left;
  const gap = Math.max(1, cols - visibleWidth(clippedLeft) - rightW);
  return `${bgStyle}${clippedLeft}${bgStyle}${" ".repeat(gap)}${bgStyle}${right}${STYLE.reset}`;
}

/**
 * Word/character wrap a plain or ANSI-styled line to fit maxWidth columns.
 */
export function wrapLine(line: string, maxWidth: number): string[] {
  if (maxWidth <= 4) return [truncateVisible(line, maxWidth)];
  const plain = stripAnsi(line);
  if (visibleWidth(plain) <= maxWidth) return [line];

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
      const cp = line.codePointAt(i) ?? 0;
      const ch = String.fromCodePoint(cp);
      const w = charDisplayWidth(cp);
      if (vis + w > maxWidth) {
        out.push(current + STYLE.reset);
        current = activeCodes;
        vis = 0;
      }
      current += ch;
      vis += w;
      i += ch.length;
    }
    if (vis > 0 || out.length === 0) out.push(current + STYLE.reset);
    return out;
  }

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
    // Re-enable auto-wrap + disable paste/mouse + show cursor + leave alternate screen
    process.stdout.write("\x1b[?7h\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Synchronized, flicker-free full-frame flush locked strictly to cols x rows.
   * Uses \x1b[?7l (disable line-wrap) and explicit row positioning \x1b[row;1H
   * so the frame NEVER overflows or scrolls the terminal window.
   */
  flushFrame(lines: string[], cursorPos?: { row: number; col: number }): void {
    if (!this.active) return;
    const totalRows = this.rows;
    const cols = this.cols;
    let buf = "\x1b[?2026h\x1b[?25l\x1b[?7l";

    for (let r = 0; r < totalRows; r++) {
      const line = lines[r] ?? "";
      const fitted = truncateVisible(line, cols);
      buf += `\x1b[${r + 1};1H${fitted}\x1b[K`;
    }

    buf += "\x1b[?7h";
    if (cursorPos) {
      const clampedRow = Math.max(1, Math.min(totalRows, cursorPos.row));
      const clampedCol = Math.max(1, Math.min(cols, cursorPos.col));
      buf += `\x1b[${clampedRow};${clampedCol}H\x1b[?25h`;
    }
    buf += "\x1b[?2026l";
    process.stdout.write(buf);
  }
}
