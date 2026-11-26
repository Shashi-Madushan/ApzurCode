import { BRAND, type BrandConfig } from "../config/branding.ts";
import { formatTokenCount } from "../context/token-counter.ts";
import type { PermissionMode, ProviderModelRef } from "../core/types.ts";
import { padRightVisible, STYLE, truncateVisible, visibleWidth } from "./screen.ts";

function fgRgb(r: number, g: number, b: number): string {
  return `\x1b[38;2;${r};${g};${b}m`;
}

function bgRgb(r: number, g: number, b: number): string {
  return `\x1b[48;2;${r};${g};${b}m`;
}

/**
 * Renders the 5-row truecolor half-block pixel emblem from BRAND (or a custom BrandConfig).
 */
export function renderBrandLogo(brand: BrandConfig = BRAND): string[] {
  const rows: string[] = [];
  const grid = brand.logoGrid;
  const palette = brand.logoPalette;
  const width = Math.max(...grid.map((r) => r.length));

  for (let y = 0; y < grid.length; y += 2) {
    const topRow = (grid[y] ?? "").padEnd(width, " ");
    const botRow = (grid[y + 1] ?? "").padEnd(width, " ");
    const [tr, tg, tb] = palette[y] ?? brand.accentRgb;
    const [br, bg, bb] = palette[y + 1] ?? [tr, tg, tb];

    let line = "";
    for (let x = 0; x < width; x++) {
      const topOn = topRow[x] !== " ";
      const botOn = botRow[x] !== " ";

      const shift = Math.min(24, x * 2);
      const tFg = fgRgb(Math.min(255, tr + shift), tg, Math.min(255, tb + shift));
      const bFg = fgRgb(Math.min(255, br + shift), bg, Math.min(255, bb + shift));
      const bBg = bgRgb(Math.min(255, br + shift), bg, Math.min(255, bb + shift));

      if (topOn && botOn) {
        line += `${tFg}${bBg}▀${STYLE.reset}`;
      } else if (topOn && !botOn) {
        line += `${tFg}▀${STYLE.reset}`;
      } else if (!topOn && botOn) {
        line += `${bFg}▄${STYLE.reset}`;
      } else {
        line += " ";
      }
    }
    rows.push(line);
  }
  return rows;
}

export interface HeaderRenderParams {
  cols: number;
  rows: number;
  brand?: BrandConfig;
  modelRef: ProviderModelRef;
  modelDisplayName: string;
  compactionRef: ProviderModelRef;
  isFree: boolean;
  isLocal: boolean;
  mode: PermissionMode;
  contextTokens: number;
  contextWindow: number;
  contextRatio: number;
  cwdShort: string;
  gitBranch: string;
  sessionId: string;
  readyProvidersCount: number;
  hasAgentsMd: boolean;
  spinnerGlyph?: string;
}

function renderModeIndicator(mode: PermissionMode): string {
  switch (mode) {
    case "plan":
      return `${fgRgb(96, 165, 250)}●${STYLE.reset} ${fgRgb(210, 218, 228)}Plan (read-only)${STYLE.reset}`;
    case "manual":
      return `${fgRgb(250, 204, 21)}●${STYLE.reset} ${fgRgb(210, 218, 228)}Manual${STYLE.reset}`;
    case "accept-edits":
      return `${fgRgb(52, 211, 153)}●${STYLE.reset} ${fgRgb(210, 218, 228)}Accept Edits${STYLE.reset}`;
    case "auto":
      return `${fgRgb(192, 132, 252)}●${STYLE.reset} ${fgRgb(210, 218, 228)}Auto${STYLE.reset}`;
  }
}

function renderMiniBar(ratio: number, width = 10): string {
  const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
  const color = ratio >= 0.75 ? fgRgb(248, 113, 113) : ratio >= 0.55 ? fgRgb(250, 204, 21) : fgRgb(52, 211, 153);
  return `${color}${"━".repeat(filled)}${fgRgb(75, 85, 99)}${"─".repeat(width - filled)}${STYLE.reset}`;
}

/**
 * Renders a clean 3-column Antigravity-inspired top header:
 *   Column 1: Pixel-art brand logo (from src/config/branding.ts)
 *   Column 2: App name & version, PWD + git branch, session ID, workspace status
 *   Column 3: Active model & provider, permission mode, context usage bar, compaction target
 *
 * Gracefully adapts to 2 columns on medium widths (< 80 cols) and a compact 2-line bar on short windows (< 18 rows).
 */
export function renderTopHeader(p: HeaderRenderParams): string[] {
  const brand = p.brand ?? BRAND;
  const [ar, ag, ab] = brand.accentRgb;
  const accentTitle = `${STYLE.bold}${fgRgb(ar, ag, ab)}`;
  const labelColor = fgRgb(115, 125, 140);
  const mutedGray = fgRgb(156, 163, 175);
  const softWhite = fgRgb(229, 231, 235);
  const dividerColor = fgRgb(65, 72, 84);

  const tierTag = p.isLocal ? " · Local" : p.isFree ? " · Free" : "";
  const pct = Math.min(100, Math.round(p.contextRatio * 100));
  const spin = p.spinnerGlyph ? ` ${fgRgb(ar, ag, ab)}${p.spinnerGlyph}${STYLE.reset}` : "";
  const branchText = p.gitBranch ? ` ${fgRgb(167, 139, 250)}(${p.gitBranch})${STYLE.reset}` : "";

  // Compact mode for very short or narrow terminal windows
  if (p.rows < 18 || p.cols < 56) {
    const line1 = ` ${accentTitle}${brand.displayName} ${brand.version}${STYLE.reset}${spin} ${dividerColor}│${STYLE.reset} ${softWhite}${p.modelRef.providerId}/${p.modelRef.modelId}${STYLE.reset} ${dividerColor}│${STYLE.reset} ${renderModeIndicator(p.mode)}`;
    const line2 = ` ${mutedGray}${p.cwdShort}${STYLE.reset}${branchText} ${dividerColor}│${STYLE.reset} ${mutedGray}Ctx ${formatTokenCount(p.contextTokens)}/${formatTokenCount(p.contextWindow)} (${pct}%)${STYLE.reset}`;
    return [truncateVisible(line1, p.cols), truncateVisible(line2, p.cols), ""];
  }

  const logo = renderBrandLogo(brand);
  const logoW = visibleWidth(logo[0] ?? "");
  const leftPad = "  ";
  const col1Gap = "   ";

  const col2Lines = [
    `${accentTitle}${brand.displayName} ${brand.version}${STYLE.reset}${spin}`,
    `${softWhite}${p.cwdShort}${STYLE.reset}${branchText}`,
    `${labelColor}Session:${STYLE.reset} ${mutedGray}${p.sessionId.slice(0, 14)}${STYLE.reset}`,
    `${labelColor}Ready:${STYLE.reset}   ${mutedGray}${p.readyProvidersCount} provider${p.readyProvidersCount === 1 ? "" : "s"}${p.hasAgentsMd ? " · AGENTS.md" : ""}${STYLE.reset}`,
    "",
  ];

  const col3Lines = [
    `${labelColor}Model:${STYLE.reset}   ${softWhite}${p.modelDisplayName}${STYLE.reset} ${mutedGray}(${p.modelRef.providerId}${tierTag})${STYLE.reset}`,
    `${labelColor}Mode:${STYLE.reset}    ${renderModeIndicator(p.mode)}`,
    `${labelColor}Context:${STYLE.reset} ${renderMiniBar(p.contextRatio)} ${mutedGray}${formatTokenCount(p.contextTokens)}/${formatTokenCount(p.contextWindow)} (${pct}%)${STYLE.reset}`,
    `${labelColor}Compact:${STYLE.reset} ${mutedGray}${p.compactionRef.providerId}/${p.compactionRef.modelId} (auto @ 75%)${STYLE.reset}`,
    "",
  ];

  const out: string[] = [""]; // clean top breathing room

  // 3-column layout when terminal width >= 80 cols
  if (p.cols >= 80) {
    const remaining = p.cols - leftPad.length - logoW - col1Gap.length - 5; // 5 for "  │  "
    const col2W = Math.max(24, Math.min(40, Math.floor(remaining * 0.42)));
    const col3W = Math.max(24, remaining - col2W);

    for (let i = 0; i < logo.length; i++) {
      const c2 = padRightVisible(col2Lines[i] ?? "", col2W);
      const c3 = truncateVisible(col3Lines[i] ?? "", col3W);
      const sep = i < 4 ? `  ${dividerColor}│${STYLE.reset}  ` : "     ";
      out.push(truncateVisible(`${leftPad}${logo[i]}${col1Gap}${c2}${sep}${c3}`, p.cols));
    }
  } else {
    // 2-column graceful fallback for medium widths (56..79 cols)
    const stacked = [
      col2Lines[0]!,
      col3Lines[0]!,
      `${renderModeIndicator(p.mode)}  ${dividerColor}·${STYLE.reset}  ${mutedGray}${formatTokenCount(p.contextTokens)}/${formatTokenCount(p.contextWindow)} (${pct}%)${STYLE.reset}`,
      col2Lines[1]!,
      "",
    ];
    for (let i = 0; i < logo.length; i++) {
      out.push(truncateVisible(`${leftPad}${logo[i]}${col1Gap}${stacked[i] ?? ""}`, p.cols));
    }
  }

  out.push(""); // clean spacing before conversation stream
  return out;
}
