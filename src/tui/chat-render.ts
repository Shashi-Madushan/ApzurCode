import { STYLE, truncateVisible, wrapLine } from "./screen.ts";
import type { ChatBlock } from "./chat-model.ts";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface ChatViewOptions {
  cols: number;
  showDetails: boolean;
  spinnerIdx: number;
}

export function highlightMentions(text: string): string {
  return text.replace(/(^|\s)(@[^\s]+)/g, `$1${STYLE.cyan}${STYLE.bold}$2${STYLE.reset}`);
}

export function styleMarkdownLine(line: string, inCodeBlock: boolean): string {
  if (inCodeBlock) {
    return `${STYLE.bgDark}${STYLE.white}  ${line}${STYLE.reset}`;
  }
  if (line.startsWith("### ")) return `${STYLE.bold}${STYLE.cyan}${line.slice(4)}${STYLE.reset}`;
  if (line.startsWith("## ")) return `${STYLE.bold}${STYLE.cyan}${line.slice(3)}${STYLE.reset}`;
  if (line.startsWith("# ")) return `${STYLE.bold}${STYLE.magenta}${line.slice(2)}${STYLE.reset}`;
  return line
    .replace(/\*\*([^*]+)\*\*/g, `${STYLE.bold}$1${STYLE.reset}`)
    .replace(/`([^`]+)`/g, `${STYLE.cyan}$1${STYLE.reset}`);
}

export function renderChatLines(blocks: ChatBlock[], view: ChatViewOptions): string[] {
  const { cols, showDetails, spinnerIdx } = view;
  const contentWidth = Math.max(20, cols - 4);
  const lines: string[] = [];

  for (const block of blocks) {
    if (block.kind === "user") {
      const highlighted = highlightMentions(block.text);
      const wrapped = highlighted.split(/\r?\n/).flatMap((l) => wrapLine(l, contentWidth - 2));
      wrapped.forEach((wl, idx) => {
        const prefix = idx === 0 ? `${STYLE.cyan}${STYLE.bold}❯ ${STYLE.reset}` : "  ";
        lines.push(`${prefix}${wl}`);
      });
      lines.push("");
      continue;
    }

    if (block.kind === "assistant") {
      if (block.thinking) {
        const thinkLines = block.thinking.split(/\r?\n/);
        if (showDetails) {
          lines.push(`${STYLE.dim}${STYLE.italic}▾ [thinking · ${thinkLines.length} lines · Ctrl+O to collapse]${STYLE.reset}`);
          for (const tl of thinkLines) {
            for (const wl of wrapLine(tl, contentWidth - 2)) {
              lines.push(`  ${STYLE.dim}${STYLE.italic}${wl}${STYLE.reset}`);
            }
          }
        } else {
          lines.push(
            `${STYLE.dim}${STYLE.italic}▸ [thinking · ${block.thinking.length} chars · press Ctrl+O to expand]${STYLE.reset}`
          );
        }
      }

      let inCode = false;
      for (const rawLine of block.text.split(/\r?\n/)) {
        if (rawLine.trim().startsWith("```")) {
          inCode = !inCode;
          lines.push(`${STYLE.dim}${rawLine}${STYLE.reset}`);
          continue;
        }
        const styled = styleMarkdownLine(rawLine, inCode);
        for (const wl of wrapLine(styled, contentWidth)) {
          lines.push(wl);
        }
      }
      if (block.running) {
        lines.push(`${STYLE.cyan}${SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length]} streaming...${STYLE.reset}`);
      }
      lines.push("");
      continue;
    }

    if (block.kind === "tool") {
      const icon = block.running
        ? `${STYLE.cyan}${SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length]}${STYLE.reset}`
        : block.ok
          ? `${STYLE.green}✓${STYLE.reset}`
          : `${STYLE.red}✗${STYLE.reset}`;
      const dur = block.durationMs !== undefined ? ` ${STYLE.dim}(${(block.durationMs / 1000).toFixed(2)}s)${STYLE.reset}` : "";
      lines.push(`${icon} ${STYLE.bold}${truncateVisible(block.title ?? "tool", contentWidth - 12)}${STYLE.reset}${dur}`);

      if (block.diff) {
        for (const dl of block.diff.split(/\r?\n/).slice(0, showDetails ? 80 : 14)) {
          const color =
            dl.startsWith("+") && !dl.startsWith("+++")
              ? STYLE.green
              : dl.startsWith("-") && !dl.startsWith("---")
                ? STYLE.red
                : dl.startsWith("@@")
                  ? STYLE.cyan
                  : STYLE.dim;
          lines.push(`  ${color}${truncateVisible(dl, contentWidth - 2)}${STYLE.reset}`);
        }
      } else if (showDetails && block.text) {
        for (const ol of block.text.split(/\r?\n/).slice(0, 20)) {
          lines.push(`  ${STYLE.dim}${truncateVisible(ol, contentWidth - 2)}${STYLE.reset}`);
        }
      } else if (!block.running && block.ok === false && block.text) {
        const firstErr = block.text.split(/\r?\n/)[0] ?? "";
        lines.push(`  ${STYLE.red}${truncateVisible(firstErr, contentWidth - 2)}${STYLE.reset}`);
      }
      continue;
    }

    if (block.kind === "compaction") {
      for (const wl of wrapLine(block.text, contentWidth)) {
        lines.push(`${STYLE.magenta}⟳ ${wl}${STYLE.reset}`);
      }
      lines.push("");
      continue;
    }

    if (block.kind === "error") {
      for (const wl of wrapLine(block.text, contentWidth)) {
        lines.push(`${STYLE.red}✗ ${wl}${STYLE.reset}`);
      }
      lines.push("");
      continue;
    }

    // system info block
    for (const rawLine of block.text.split(/\r?\n/)) {
      for (const wl of wrapLine(rawLine, contentWidth)) {
        lines.push(`${STYLE.dim}${wl}${STYLE.reset}`);
      }
    }
    lines.push("");
  }

  return lines;
}
