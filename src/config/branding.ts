/**
 * Single source of truth for CLI branding (name, version, welcome text, colors, and the terminal wordmark).
 * Edit this file to rebrand the entire CLI and TUI from one place.
 */
export interface BrandConfig {
  /** Short lowercase command/app name */
  commandName: string;
  /** Display title shown in the TUI header and --help */
  displayName: string;
  /** Company that makes the product */
  company: string;
  /** Semantic version */
  version: string;
  /** One-line welcome message shown on fresh sessions */
  welcomeMessage: string;
  /** Primary title RGB accent color */
  accentRgb: [number, number, number];
  /** Pixel grid for the wordmark (`#` = letter); 10 pixel rows render as 5 terminal rows */
  wordmarkGrid: string[];
  /** Spaced caption rendered under the wordmark */
  wordmarkCaption: string;
}

export const BRAND: BrandConfig = {
  commandName: "azcode",
  displayName: "azcode",
  company: "Apzur",
  version: "0.2.0",
  welcomeMessage: "Type a task, use @ to mention files/folders in your current directory, or / for commands.",
  accentRgb: [56, 158, 250],
  wordmarkCaption: "b y   a p z u r",
  wordmarkGrid: [
    "                           ##      ",
    "                           ##      ",
    " ###  #####  ####  ###   ####  ### ",
    "   ##    ## ##    ## ## ## ## ## ##",
    " ####   ##  ##    ## ## ## ## #####",
    "## ##  ##   ##    ## ## ## ## ##   ",
    "## ## ##    ##    ## ## ## ## ##   ",
    " #### #####  ####  ###   ####  ####",
    "                                   ",
    "                                   ",
  ],
};
