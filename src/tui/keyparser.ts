export type KeyEvent =
  | { type: "char"; text: string }
  | { type: "enter"; shift?: boolean }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "tab"; shift?: boolean }
  | { type: "escape" }
  | { type: "up" }
  | { type: "down" }
  | { type: "left" }
  | { type: "right" }
  | { type: "home" }
  | { type: "end" }
  | { type: "pageup" }
  | { type: "pagedown" }
  | { type: "ctrl"; key: string }
  | { type: "wheel"; direction: "up" | "down" }
  | { type: "paste"; text: string };

/**
 * Parses raw terminal stdin buffers into structured KeyEvents,
 * including Shift+Tab, arrows, PgUp/PgDn, Ctrl hotkeys, SGR mouse wheel, and bracketed paste.
 */
export function parseRawInput(buf: Buffer): KeyEvent[] {
  const str = buf.toString("utf8");
  const events: KeyEvent[] = [];

  // Bracketed paste sequence: \x1b[200~ ... \x1b[201~
  if (str.startsWith("\x1b[200~")) {
    const cleaned = str.replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "");
    if (cleaned) events.push({ type: "paste", text: cleaned });
    return events;
  }

  // SGR Mouse events: \x1b[<button;x;yM or m
  const sgrMouseRegex = /\x1b\[<(\d+);\d+;\d+[Mm]/g;
  if (sgrMouseRegex.test(str)) {
    sgrMouseRegex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = sgrMouseRegex.exec(str)) !== null) {
      const code = Number(m[1]);
      if (code === 64) events.push({ type: "wheel", direction: "up" });
      else if (code === 65) events.push({ type: "wheel", direction: "down" });
    }
    return events;
  }

  let i = 0;
  while (i < str.length) {
    const slice = str.slice(i);

    if (slice.startsWith("\x1b[Z")) {
      events.push({ type: "tab", shift: true });
      i += 3;
      continue;
    }
    if (slice.startsWith("\x1b[A")) {
      events.push({ type: "up" });
      i += 3;
      continue;
    }
    if (slice.startsWith("\x1b[B")) {
      events.push({ type: "down" });
      i += 3;
      continue;
    }
    if (slice.startsWith("\x1b[C")) {
      events.push({ type: "right" });
      i += 3;
      continue;
    }
    if (slice.startsWith("\x1b[D")) {
      events.push({ type: "left" });
      i += 3;
      continue;
    }
    if (slice.startsWith("\x1b[5~")) {
      events.push({ type: "pageup" });
      i += 4;
      continue;
    }
    if (slice.startsWith("\x1b[6~")) {
      events.push({ type: "pagedown" });
      i += 4;
      continue;
    }
    if (slice.startsWith("\x1b[3~")) {
      events.push({ type: "delete" });
      i += 4;
      continue;
    }
    if (slice.startsWith("\x1b[H") || slice.startsWith("\x1bOH")) {
      events.push({ type: "home" });
      i += 3;
      continue;
    }
    if (slice.startsWith("\x1b[F") || slice.startsWith("\x1bOF")) {
      events.push({ type: "end" });
      i += 3;
      continue;
    }
    // Alt+Enter or Shift+Enter (CSI u)
    if (slice.startsWith("\x1b\r") || slice.startsWith("\x1b\n")) {
      events.push({ type: "enter", shift: true });
      i += 2;
      continue;
    }
    if (slice.startsWith("\x1b[13;2u")) {
      events.push({ type: "enter", shift: true });
      i += 7;
      continue;
    }
    // Standalone Escape
    if (slice === "\x1b") {
      events.push({ type: "escape" });
      i += 1;
      continue;
    }
    // Skip any other unrecognized escape sequence cleanly
    if (slice.startsWith("\x1b[")) {
      const m = slice.match(/^\x1b\[[0-9;?]*[a-zA-Z~]/);
      i += m ? m[0].length : 2;
      continue;
    }

    const ch = str[i]!;
    const code = ch.charCodeAt(0);

    if (ch === "\r") {
      events.push({ type: "enter" });
    } else if (ch === "\n") {
      // Ctrl+J / LineFeed
      events.push({ type: "enter", shift: true });
    } else if (ch === "\t") {
      events.push({ type: "tab" });
    } else if (code === 127 || code === 8) {
      events.push({ type: "backspace" });
    } else if (code >= 1 && code <= 26) {
      const letter = String.fromCharCode(code + 96);
      events.push({ type: "ctrl", key: letter });
    } else if (code >= 32) {
      events.push({ type: "char", text: ch });
    }
    i++;
  }

  return events;
}
