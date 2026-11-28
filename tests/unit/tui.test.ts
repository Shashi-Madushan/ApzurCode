import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExitGuard } from "../../src/tui/exit-guard.ts";
import { parseRawInput } from "../../src/tui/keyparser.ts";
import { dockOverlay } from "../../src/tui/modals.ts";
import { stripAnsi, visibleWidth, wrapLine } from "../../src/tui/screen.ts";
import {
  expandFileMentions,
  getSuggestionsForInput,
  WorkspacePathIndex,
} from "../../src/tui/suggestions.ts";

describe("TUI Keyparser", () => {
  test("parses Shift+Tab, Escape, Enter variants (CR, LF, CRLF, CSI-u), Ctrl hotkeys, arrows, and SGR mouse wheel", () => {
    expect(parseRawInput(Buffer.from("\x1b[Z"))).toEqual([{ type: "tab", shift: true }]);
    expect(parseRawInput(Buffer.from("\x1b"))).toEqual([{ type: "escape" }]);
    expect(parseRawInput(Buffer.from("\x1b[27u"))).toEqual([{ type: "escape" }]);
    expect(parseRawInput(Buffer.from("\r"))).toEqual([{ type: "enter" }]);
    expect(parseRawInput(Buffer.from("\n"))).toEqual([{ type: "enter" }]);
    expect(parseRawInput(Buffer.from("\r\n"))).toEqual([{ type: "enter" }]);
    expect(parseRawInput(Buffer.from("\x1b[13u"))).toEqual([{ type: "enter" }]);
    expect(parseRawInput(Buffer.from("\x1b[13;2u"))).toEqual([{ type: "enter", shift: true }]);
    expect(parseRawInput(Buffer.from("\x0f"))).toEqual([{ type: "ctrl", key: "o" }]);
    expect(parseRawInput(Buffer.from("\x1b[<64;10;5M"))).toEqual([{ type: "wheel", direction: "up" }]);
    expect(parseRawInput(Buffer.from("\x1b[<65;10;5M"))).toEqual([{ type: "wheel", direction: "down" }]);
  });
});

import { BRAND } from "../../src/config/branding.ts";
import { renderTopHeader, renderWordmark } from "../../src/tui/header.ts";

describe("TUI Screen & Header Helpers", () => {
  test("measures visible width ignoring ANSI codes and wraps cleanly", () => {
    const styled = "\x1b[36mhello\x1b[0m world";
    expect(stripAnsi(styled)).toBe("hello world");
    expect(visibleWidth(styled)).toBe(11);
    const wrapped = wrapLine("one two three four five", 10);
    expect(wrapped.length).toBeGreaterThanOrEqual(2);
    expect(wrapped.every((l) => visibleWidth(l) <= 10)).toBe(true);
  });

  test("renders the wordmark and a header that fits wide and compact windows", () => {
    const wordmark = renderWordmark(BRAND);
    expect(wordmark.length).toBe(5);
    expect(visibleWidth(wordmark[0]!)).toBe(Math.max(...BRAND.wordmarkGrid.map((r) => r.length)));
    expect(stripAnsi(wordmark[4]!)).toContain(BRAND.wordmarkCaption);

    const base = {
      brand: BRAND,
      modelRef: { providerId: "gemini", modelId: "gemini-2.5-flash-lite" },
      modelDisplayName: "Gemini 2.5 Flash-Lite",
      compactionRef: { providerId: "groq", modelId: "qwen/qwen3.8-27b" },
      isFree: true,
      isLocal: false,
      mode: "accept-edits" as const,
      contextTokens: 173,
      contextWindow: 1_000_000,
      contextRatio: 0.00017,
      cwdShort: "~/Projects/cli-agent",
      gitBranch: "main",
      sessionId: "sess_mwsk4no",
      readyProvidersCount: 3,
      hasAgentsMd: true,
    };

    const wide = renderTopHeader({ ...base, cols: 110, rows: 30 });
    expect(wide.length).toBe(7);
    expect(wide.every((l) => visibleWidth(l) <= 110)).toBe(true);
    expect(stripAnsi(wide.join("\n"))).toContain("│");
    expect(stripAnsi(wide.join("\n"))).toContain(BRAND.displayName);

    const compact = renderTopHeader({ ...base, cols: 50, rows: 14 });
    expect(compact.length).toBe(3);
    expect(compact.every((l) => visibleWidth(l) <= 50)).toBe(true);
  });
});

describe("PWD-Aware Suggestions & @Mentions", () => {
  test("suggests slash commands, subcommands, and PWD @file/@folder mentions and expands mentions", () => {
    const tmp = mkdtempSync(join(tmpdir(), "forge-tui-"));
    try {
      mkdirSync(join(tmp, "src", "providers"), { recursive: true });
      writeFileSync(join(tmp, "src", "providers", "router.ts"), "export const retry = 3;\n", "utf8");
      writeFileSync(join(tmp, "README.md"), "# Hello Apzur\n", "utf8");

      const index = new WorkspacePathIndex();

      // 1. Slash command suggestion (typing "/" returns ALL commands, not capped)
      const allCmds = getSuggestionsForInput("/", 1, tmp, index);
      expect(allCmds.length).toBeGreaterThanOrEqual(15);
      const cmdSugs = getSuggestionsForInput("/mo", 3, tmp, index);
      expect(cmdSugs.some((s) => s.label === "/model")).toBe(true);
      expect(cmdSugs.some((s) => s.label === "/mode")).toBe(true);

      // 2. Subcommand suggestion
      const subSugs = getSuggestionsForInput("/mode ac", 8, tmp, index);
      expect(subSugs[0]?.insertText).toBe("accept-edits");

      // 3. PWD-aware @file / @folder suggestion
      const fileSugs = getSuggestionsForInput("fix bug in @rou", 15, tmp, index);
      expect(fileSugs[0]?.label).toBe("@src/providers/router.ts");
      expect(fileSugs[0]?.kind).toBe("file");

      const dirSugs = getSuggestionsForInput("inspect @src/prov", 17, tmp, index);
      expect(dirSugs.some((s) => s.kind === "dir" && s.label === "@src/providers/")).toBe(true);

      // 4. Mention expansion attaches file contents from PWD
      const expanded = expandFileMentions("Please inspect @src/providers/router.ts", tmp);
      expect(expanded.attachedPaths).toEqual(["src/providers/router.ts"]);
      expect(expanded.expandedPrompt).toContain("<mentioned_file path=\"src/providers/router.ts\">");
      expect(expanded.expandedPrompt).toContain("export const retry = 3;");

      // 5. .gitignore filtering (including directory ignore & negation)
      writeFileSync(join(tmp, ".gitignore"), "build/\n*.log\n!keep.log\n", "utf8");
      mkdirSync(join(tmp, "build"), { recursive: true });
      writeFileSync(join(tmp, "build", "out.js"), "console.log(1);", "utf8");
      writeFileSync(join(tmp, "debug.log"), "secret", "utf8");
      writeFileSync(join(tmp, "keep.log"), "important", "utf8");

      const freshIndex = new WorkspacePathIndex();
      const allEntries = freshIndex.getEntries(tmp, true).map((e) => e.relPath);
      expect(allEntries).not.toContain("build/");
      expect(allEntries).not.toContain("build/out.js");
      expect(allEntries).not.toContain("debug.log");
      expect(allEntries).toContain("keep.log");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Modal Overlay Rendering", () => {
  const box = {
    title: "Permission required · bash · manual",
    lines: ["bash(npm test -- --watch)", " ❯ [y] Allow once", "   [a] Always this session", "   [n] Deny"],
    footer: "←/→ + Enter · y / a / n · Esc",
  };

  test.each([56, 120])("docks a full-width panel just above the composer at %i columns", (cols) => {
    const base = Array.from({ length: 24 }, (_, i) => `conversation ${i}`);
    const dockEnd = 24 - 1 - 3;
    const frame = dockOverlay(base, cols, dockEnd, 8, box);
    expect(frame.length).toBe(24);
    expect(frame.every((row) => visibleWidth(row) <= cols)).toBe(true);
    const plain = frame.map((r) => stripAnsi(r));
    const top = plain.findIndex((r) => r.startsWith("╭") && r.includes("Permission required"));
    expect(top).toBeGreaterThan(-1);
    expect(plain[dockEnd - 1]!.startsWith("╰")).toBe(true);
    expect(visibleWidth(plain[top]!)).toBe(cols);
    expect(plain[dockEnd]).toBe("conversation 20");
    expect(plain[0]).toBe("conversation 0");
    expect(plain.join("\n")).toContain("[n] Deny");
  });
});

describe("custom commands in the slash popup", () => {
  test("project and built-in commands are listed and filtered like the others", () => {
    const tmp = mkdtempSync(join(tmpdir(), "apzur-sug-"));
    try {
      const index = new WorkspacePathIndex();
      const custom = [{ name: "/commit", description: "Commit the current work" }, { name: "/mode", description: "shadowed duplicate" }];
      const found = getSuggestionsForInput("/com", 4, tmp, index, 8, custom).map((s) => s.label);
      expect(found).toContain("/commit");
      expect(found.filter((l) => l === "/mode")).toHaveLength(0);
      const all = getSuggestionsForInput("/", 1, tmp, index, 100, custom).map((s) => s.label);
      expect(all.filter((l) => l === "/mode")).toHaveLength(1);
      const aliased = getSuggestionsForInput("/", 1, tmp, index, 100, [{ name: "/sessions", description: "x" }]).map((s) => s.label);
      expect(aliased).not.toContain("/sessions");
      expect(aliased).toContain("/router");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("exit guard", () => {
  test("the first press only arms, a second press inside the window exits", () => {
    let t = 1000;
    const guard = createExitGuard(3000, () => t);
    expect(guard.press()).toBe("armed");
    t += 1000;
    expect(guard.press()).toBe("exit");
  });

  test("a second press after the window, or after another key, arms again", () => {
    let t = 1000;
    const guard = createExitGuard(3000, () => t);
    guard.press();
    t += 4000;
    expect(guard.press()).toBe("armed");
    guard.reset();
    t += 100;
    expect(guard.press()).toBe("armed");
    expect(guard.press()).toBe("exit");
  });
});
