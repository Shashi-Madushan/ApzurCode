/**
 * Single source of truth for CLI branding (name, version, welcome text, colors, and pixel-art icon).
 * Edit this file to rebrand the entire CLI and TUI from one place.
 */
export interface BrandConfig {
  /** Short lowercase command/app name */
  commandName: string;
  /** Display title shown in the TUI header and --help */
  displayName: string;
  /** Semantic version */
  version: string;
  /** One-line welcome message shown on fresh sessions */
  welcomeMessage: string;
  /** Primary title RGB accent color */
  accentRgb: [number, number, number];
  /**
   * 10x10 pixel grid (10 lines, 10 chars each; non-space = filled pixel).
   * Rendered as 5 crisp terminal rows using truecolor half-blocks (▀ / ▄).
   */
  logoGrid: string[];
  /** 10-entry RGB gradient palette (one per pixel row in logoGrid) */
  logoPalette: Array<[number, number, number]>;
}

export const BRAND: BrandConfig = {
  commandName: "forge",
  displayName: "Forge CLI",
  version: "0.2.0",
  welcomeMessage: "Type a task, use @ to mention files/folders in your current directory, or / for commands.",
  accentRgb: [77, 163, 255],
  logoGrid: [
    "  ████████",
    " ████████ ",
    " ███      ",
    " ███      ",
    " ███████  ",
    " ██████   ",
    " ███      ",
    " ███      ",
    " ███      ",
    " ██       ",
  ],
  logoPalette: [
    [255, 178, 56],  // 0: warm gold
    [255, 138, 61],  // 1: amber orange
    [244, 98, 92],   // 2: coral
    [217, 79, 140],  // 3: rose magenta
    [175, 86, 204],  // 4: orchid violet
    [128, 102, 240], // 5: indigo
    [84, 128, 255],  // 6: electric blue
    [56, 158, 255],  // 7: sky blue
    [45, 190, 245],  // 8: bright cyan
    [72, 218, 226],  // 9: aqua
  ],
};
