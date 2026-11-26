import type { AgentEvent } from "../core/events.ts";
import type { PermissionMode, ProviderModelRef } from "../core/types.ts";

export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

export function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function renderStatusHeader(params: {
  modelRef: ProviderModelRef;
  isFree?: boolean;
  mode: PermissionMode;
  contextTokens: number;
  contextWindow: number;
  sessionId: string;
}): void {
  const pct = Math.min(100, Math.round((params.contextTokens / Math.max(1, params.contextWindow)) * 100));
  const barColor = pct >= 75 ? ANSI.red : pct >= 55 ? ANSI.yellow : ANSI.green;
  const freeBadge = params.isFree ? `${ANSI.green}[free]${ANSI.reset}` : "";

  console.log(
    `\n${ANSI.bold}${ANSI.cyan}forge${ANSI.reset} ${ANSI.dim}│${ANSI.reset} ` +
      `${ANSI.bold}${params.modelRef.providerId}/${params.modelRef.modelId}${ANSI.reset} ${freeBadge} ` +
      `${ANSI.dim}│${ANSI.reset} Mode: ${ANSI.yellow}${params.mode}${ANSI.reset} ` +
      `${ANSI.dim}│${ANSI.reset} Ctx: ${barColor}${formatTokenCount(params.contextTokens)}/${formatTokenCount(params.contextWindow)} (${pct}%)${ANSI.reset} ` +
      `${ANSI.dim}│ ${params.sessionId.slice(0, 12)}${ANSI.reset}`
  );
  console.log(`${ANSI.dim}${"─".repeat(Math.min(100, process.stdout.columns || 80))}${ANSI.reset}`);
}

export function renderColoredDiff(diff: string): string {
  return diff
    .split(/\r?\n/)
    .slice(0, 30)
    .map((line) => {
      if (line.startsWith("+") && !line.startsWith("+++")) return `  ${ANSI.green}${line}${ANSI.reset}`;
      if (line.startsWith("-") && !line.startsWith("---")) return `  ${ANSI.red}${line}${ANSI.reset}`;
      if (line.startsWith("@@")) return `  ${ANSI.cyan}${line}${ANSI.reset}`;
      return `  ${ANSI.dim}${line}${ANSI.reset}`;
    })
    .join("\n");
}

export class TerminalRenderer {
  private inThinking = false;
  private hasTextStarted = false;

  handleEvent(event: AgentEvent): void {
    switch (event.type) {
      case "turn_start":
        this.inThinking = false;
        this.hasTextStarted = false;
        break;

      case "thinking_delta":
        if (!this.inThinking) {
          this.inThinking = true;
          process.stdout.write(`\n${ANSI.dim}${ANSI.italic}[thinking] `);
        }
        process.stdout.write(event.text);
        break;

      case "text_delta":
        if (this.inThinking) {
          this.inThinking = false;
          process.stdout.write(`${ANSI.reset}\n\n`);
        } else if (!this.hasTextStarted) {
          process.stdout.write("\n");
        }
        this.hasTextStarted = true;
        process.stdout.write(event.text);
        break;

      case "tool_call_start": {
        if (this.inThinking) {
          this.inThinking = false;
          process.stdout.write(`${ANSI.reset}\n`);
        }
        const preview = event.toolCall.arguments.replace(/\s+/g, " ").slice(0, 80);
        process.stdout.write(`\n${ANSI.cyan}▸ ${event.toolCall.name}${ANSI.reset} ${ANSI.dim}${preview}${ANSI.reset}\n`);
        this.hasTextStarted = false;
        break;
      }

      case "tool_call_end": {
        const icon = event.ok ? `${ANSI.green}✓${ANSI.reset}` : `${ANSI.red}✗${ANSI.reset}`;
        const secs = (event.durationMs / 1000).toFixed(2);
        console.log(`${icon} ${ANSI.bold}${event.toolCall.name}${ANSI.reset} ${ANSI.dim}(${secs}s)${ANSI.reset}`);
        if (event.diff) {
          console.log(renderColoredDiff(event.diff));
        } else if (!event.ok) {
          console.log(`  ${ANSI.red}${event.output.split(/\r?\n/)[0]?.slice(0, 140)}${ANSI.reset}`);
        }
        break;
      }

      case "compaction_start":
        console.log(
          `\n${ANSI.magenta}⟳ Auto-compacting context (${event.reason}, ${formatTokenCount(event.currentTokens)} tokens)...${ANSI.reset}`
        );
        break;

      case "compaction_end":
        console.log(
          `${ANSI.magenta}✓ Context compacted: ${formatTokenCount(event.preTokens)} → ${formatTokenCount(event.postTokens)} tokens.${ANSI.reset}\n`
        );
        break;

      case "failover":
        console.log(
          `\n${ANSI.yellow}⇄ Failover: ${event.from} → ${event.to} (${event.reason})${ANSI.reset}`
        );
        break;

      case "warning":
        console.log(`\n${ANSI.yellow}⚠ ${event.message}${ANSI.reset}`);
        break;

      case "info":
        console.log(`${ANSI.dim}${event.message}${ANSI.reset}`);
        break;

      case "error":
        console.log(`\n${ANSI.red}✗ Error: ${event.message}${ANSI.reset}`);
        break;

      case "turn_end":
        if (this.inThinking) {
          this.inThinking = false;
          process.stdout.write(ANSI.reset);
        }
        process.stdout.write("\n");
        if (event.aborted) {
          console.log(`${ANSI.yellow}[Turn cancelled]${ANSI.reset}`);
        }
        break;
    }
  }
}
