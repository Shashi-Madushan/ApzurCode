import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../../src/config/settings.ts";
import type { AgentEvent } from "../../src/core/events.ts";
import { PermissionEngine } from "../../src/tools/permissions.ts";
import { SessionStore } from "../../src/session/store.ts";
import { applyChatEvent, replaySessionBlocks, type ChatBlock, type SubagentTracker } from "../../src/tui/chat-model.ts";
import { renderChatLines } from "../../src/tui/chat-render.ts";
import { formatRelativeAge } from "../../src/tui/format.ts";
import {
  buildPermissionBox,
  buildPickerBox,
  buildSessionsBox,
  filterPickerItems,
  type ActiveModal,
} from "../../src/tui/modal-views.ts";
import { stripAnsi, visibleWidth } from "../../src/tui/screen.ts";
import { runSlashCommand, type SlashHost } from "../../src/tui/slash-commands.ts";
import { buildSuggestionPopup } from "../../src/tui/suggestion-popup.ts";
import { SLASH_COMMANDS } from "../../src/tui/suggestions.ts";

function feed(events: AgentEvent[]) {
  const blocks: ChatBlock[] = [];
  const tracker: SubagentTracker = new Map();
  const effects = events.map((e) => applyChatEvent(blocks, tracker, e, 50));
  return { blocks, tracker, effects };
}

const toolCall = { id: "t1", name: "read_file", arguments: '{"path":"a.ts"}' };

describe("chat model", () => {
  test("builds blocks across a turn with a tool call", () => {
    const { blocks, effects } = feed([
      { type: "turn_start", prompt: "hi" },
      { type: "thinking_delta", text: "hmm" },
      { type: "text_delta", text: "Let me look." },
      { type: "tool_call_start", toolCall },
      { type: "tool_output_delta", toolCallId: "t1", chunk: "x".repeat(80) },
      { type: "tool_call_end", toolCall, ok: true, output: "file body", durationMs: 12 },
      { type: "text_delta", text: "Done." },
      { type: "turn_end", steps: 2 },
    ]);
    expect(effects[0]).toEqual({ streaming: true });
    expect(effects[5]).toEqual({ toolEnded: true });
    expect(effects[7]).toEqual({ streaming: false, turnEnded: true });
    expect(blocks.map((b) => b.kind)).toEqual(["assistant", "tool", "assistant"]);
    expect(blocks[0]!.thinking).toBe("hmm");
    expect(blocks[0]!.running).toBe(false);
    expect(blocks[1]).toMatchObject({ ok: true, running: false, durationMs: 12, text: "file body" });
    expect(blocks[1]!.title).toContain("read_file");
    expect(blocks[2]!.text).toBe("Done.");
    expect(blocks.some((b) => b.running)).toBe(false);
  });

  test("caps streamed tool output and marks cancelled turns", () => {
    const { blocks } = feed([
      { type: "turn_start", prompt: "x" },
      { type: "tool_call_start", toolCall },
      { type: "tool_output_delta", toolCallId: "t1", chunk: "a".repeat(40) },
      { type: "tool_output_delta", toolCallId: "t1", chunk: "b".repeat(40) },
      { type: "turn_end", steps: 1, aborted: true },
    ]);
    expect(blocks[1]!.text).toHaveLength(50);
    expect(blocks[1]!.text.endsWith("b".repeat(40))).toBe(true);
    expect(blocks[blocks.length - 1]!.text).toContain("cancelled");
  });

  test("tracks the subagent lifecycle in a single updating block", () => {
    const { blocks, tracker } = feed([
      { type: "subagent_queued", id: "a1", name: "explore-1" },
      { type: "subagent_start", id: "a1", name: "explore-1", subagentType: "explore", description: "scan" },
      { type: "subagent_progress", id: "a1", name: "explore-1", message: "grep" },
      { type: "subagent_progress", id: "a1", name: "explore-1", message: "read_file" },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).toContain("explore-1 (explore): scan");
    expect(blocks[0]!.text).toContain("2 tool call(s)");
    expect(tracker.size).toBe(1);

    applyChatEvent(blocks, tracker, { type: "subagent_end", id: "a1", name: "explore-1", ok: false, steps: 3, totalTokens: 1500 }, 50);
    expect(blocks[0]!.text.startsWith("✗")).toBe(true);
    expect(blocks[0]!.text).toContain("1.5K tokens");
    expect(tracker.size).toBe(0);
  });

  test("system notices for warnings, errors, failover and compaction", () => {
    const { blocks } = feed([
      { type: "warning", message: "careful" },
      { type: "error", message: "boom" },
      { type: "failover", from: "a/x", to: "b/y", reason: "HTTP 429" },
      { type: "compaction_start", reason: "auto", currentTokens: 5000 },
      { type: "compaction_end", preTokens: 5000, postTokens: 1000, summary: "s" },
    ]);
    expect(blocks.map((b) => b.kind)).toEqual(["system", "error", "system", "compaction", "compaction"]);
    expect(blocks[2]!.text).toContain("a/x → b/y");
    expect(blocks[4]!.text).toContain("5.0K → 1.0K");
  });

  test("replays a stored session, stripping the env tag", () => {
    const root = mkdtempSync(join(tmpdir(), "forge-replay-"));
    process.env.FORGE_HOME = join(root, ".h");
    try {
      const store = new SessionStore(root);
      store.append("user_message", { content: '<env cwd="/x" />\nfix the bug' });
      store.append("assistant_message", { content: "on it" });
      store.append("tool_result", { toolCallId: "1", toolName: "bash", content: "oops", isError: true });
      const blocks = replaySessionBlocks(store);
      expect(blocks[0]!.text).toContain("Resumed session");
      expect(blocks[1]).toMatchObject({ kind: "user", text: "fix the bug" });
      expect(blocks[3]).toMatchObject({ kind: "tool", ok: false, title: "bash" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("chat render", () => {
  const view = { cols: 60, showDetails: false, spinnerIdx: 0 };
  const plain = (blocks: ChatBlock[], v = view) => renderChatLines(blocks, v).map(stripAnsi);

  test("renders user, assistant markdown, code fences and wraps to the width", () => {
    const lines = plain([
      { kind: "user", text: "please @src/a.ts do the thing" },
      { kind: "assistant", text: "# Title\n```ts\nconst x = 1;\n```\n" + "word ".repeat(40) },
    ]);
    expect(lines[0]).toBe("❯ please @src/a.ts do the thing");
    expect(lines).toContain("Title");
    expect(lines).toContain("```ts");
    expect(lines.some((l) => l.includes("const x = 1;"))).toBe(true);
    expect(Math.max(...renderChatLines([{ kind: "assistant", text: "word ".repeat(80) }], view).map(visibleWidth))).toBeLessThanOrEqual(56);
  });

  test("thinking is collapsed unless details are on; streaming shows a spinner", () => {
    const block: ChatBlock = { kind: "assistant", text: "ok", thinking: "line1\nline2", running: true };
    expect(plain([block]).join("\n")).toContain("press Ctrl+O to expand");
    const expanded = plain([block], { ...view, showDetails: true }).join("\n");
    expect(expanded).toContain("line1");
    expect(expanded).toContain("thinking · 2 lines");
    expect(plain([block]).join("\n")).toContain("streaming...");
  });

  test("tool blocks show status, duration, diffs and first error line", () => {
    const lines = plain([
      { kind: "tool", title: "edit_file a.ts", text: "", ok: true, durationMs: 1500, diff: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new" },
      { kind: "tool", title: "bash false", text: "boom\nmore", ok: false },
      { kind: "tool", title: "bash sleep", text: "", running: true },
    ]);
    expect(lines[0]).toContain("✓ edit_file a.ts (1.50s)");
    expect(lines).toContain("  -old");
    expect(lines).toContain("  +new");
    expect(lines.find((l) => l.startsWith("✗"))).toContain("bash false");
    expect(lines).toContain("  boom");
    expect(lines.some((l) => l.includes("more"))).toBe(false);
    expect(lines.find((l) => l.includes("bash sleep"))!.startsWith("✓")).toBe(false);
  });

  test("compaction, error and system blocks use distinct markers", () => {
    const lines = plain([
      { kind: "compaction", text: "squeezed" },
      { kind: "error", text: "bad" },
      { kind: "system", text: "note" },
    ]);
    expect(lines).toContain("⟳ squeezed");
    expect(lines).toContain("✗ bad");
    expect(lines).toContain("note");
  });
});

describe("modal views", () => {
  const picker = (): Extract<ActiveModal, { kind: "picker" }> => ({
    kind: "picker",
    title: "Pick",
    subtitle: "sub",
    footer: "foot",
    query: "al",
    selectedIdx: 9,
    items: [
      { label: "alpha", detail: "d", searchText: "alpha", value: 1 },
      { label: "beta", detail: "d", searchText: "beta", value: 2 },
      { label: "gamma", detail: "d", searchText: "gamma", value: 3 },
    ],
    onAction: () => undefined,
  });

  test("picker filters by query and clamps the selection", () => {
    const modal = picker();
    expect(filterPickerItems(modal).map((i) => i.label)).toEqual(["alpha"]);
    const box = buildPickerBox(modal, 40);
    expect(modal.selectedIdx).toBe(0);
    expect(box.title).toBe("Pick");
    expect(stripAnsi(box.lines.join("\n"))).toContain("alpha");
    expect(stripAnsi(box.lines.join("\n"))).not.toContain("beta");
  });

  test("permission box shows the summary, agent tag and mode", () => {
    const box = buildPermissionBox(
      {
        kind: "permission",
        req: { toolName: "bash", mutating: true, summary: "[explore-1] bash(rm -rf build)", ruleKey: "bash(x)", agentName: "explore-1" },
        selectedIdx: 1,
        resolve: () => undefined,
      },
      100,
      "manual"
    );
    const text = stripAnsi(box.lines.join("\n"));
    expect(text).toContain("[explore-1] bash(rm -rf build)");
    expect(text).toContain("❯ [a] Always this session");
    expect(box.title).toContain("manual");
    expect(box.title).toContain("bash");
  });

  test("sessions box marks the current session and asks for delete confirmation", () => {
    const box = buildSessionsBox(
      {
        kind: "sessions",
        sessions: [
          { sessionId: "sess_current_0001", filePath: "", updatedAt: Date.now(), entryCount: 4, preview: "fix auth" },
          { sessionId: "sess_other_00002", filePath: "", updatedAt: Date.now() - 7200_000, entryCount: 9, preview: "refactor" },
        ],
        query: "",
        selectedIdx: 1,
        markedIds: new Set(["sess_other_00002"]),
        confirmDelete: true,
      },
      40,
      "sess_current_0001"
    );
    const text = stripAnsi(box.lines.join("\n"));
    expect(text).toContain("(current)");
    expect(text).toContain("[x]");
    expect(text).toContain("2h ago");
    expect(text).toContain("Confirm delete 1 session?");
  });

  test("formatRelativeAge buckets", () => {
    const now = 1_000_000_000;
    expect(formatRelativeAge(now - 5_000, now)).toBe("5s ago");
    expect(formatRelativeAge(now - 120_000, now)).toBe("2m ago");
    expect(formatRelativeAge(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(formatRelativeAge(now - 3 * 86_400_000, now)).toBe("3d ago");
  });
});

describe("suggestion popup", () => {
  const items = [
    { kind: "command" as const, label: "/model", description: "Switch model", insertText: "/model", replaceStart: 0, replaceEnd: 1 },
    { kind: "command" as const, label: "/mode", description: "Cycle mode", insertText: "/mode", replaceStart: 0, replaceEnd: 1 },
  ];

  test("draws a bordered box with the selected row and a range suffix when windowed", () => {
    const lines = buildSuggestionPopup({ visible: items, windowStart: 0, selectedIdx: 1, total: 5, cols: 80, cwdShort: "~/p" }).map(stripAnsi);
    expect(lines).toHaveLength(items.length + 2);
    expect(lines[0]).toContain("Slash Commands (1-2 of 5)");
    expect(lines[1]).toContain("/model");
    expect(lines[2]).toContain("▸ /mode");
    expect(lines[0]!.trim().startsWith("╭")).toBe(true);
    expect(lines[lines.length - 1]!.trim().startsWith("╰")).toBe(true);
  });

  test("returns nothing without suggestions and labels file mentions with the cwd", () => {
    expect(buildSuggestionPopup({ visible: [], windowStart: 0, selectedIdx: 0, total: 0, cols: 80, cwdShort: "~" })).toEqual([]);
    const file = [{ kind: "file" as const, label: "a.ts", description: "src", insertText: "@a.ts", replaceStart: 0, replaceEnd: 1 }];
    expect(stripAnsi(buildSuggestionPopup({ visible: file, windowStart: 0, selectedIdx: 0, total: 1, cols: 80, cwdShort: "~/proj" })[0]!)).toContain("PWD Mentions (~/proj)");
  });
});

describe("slash commands", () => {
  function makeHost() {
    const said: Array<{ kind: string; text: string }> = [];
    const calls: string[] = [];
    const config = createDefaultConfig("/work");
    const permissions = new PermissionEngine(config);
    const agent = {
      manualCompact: async (focus?: string) => `compacted:${focus ?? ""}`,
      getContextStats: () => ({ tokens: 2000, contextWindow: 100_000, effectiveWindow: 90_000, ratio: 0.02, totalTokens: 5000 }),
      reloadProjectMemory: () => calls.push("reload"),
      getProfiles: () => [
        { name: "main", description: "m" },
        { name: "explore", description: "Read-only research" },
      ],
    };
    const store = { getAncestors: () => [] as Array<{ id: string; type: string }> };
    const host = {
      workspaceRoot: "/work",
      permissions,
      registry: { getProviders: () => [{ id: "p1", name: "P1", baseUrl: "http://x", apiKeyEnv: "K" }], isConfigured: () => false },
      customCommands: new Map([["fix", "x"]]),
      getAgent: () => agent,
      getStore: () => store,
      getCheckpoints: () => ({ rewindNode: () => ({ restored: ["a"], deleted: [] }) }),
      say: (b: { kind: string; text: string }) => said.push(b),
      render: () => calls.push("render"),
      openModelPicker: () => calls.push("model"),
      openTreePicker: () => calls.push("tree"),
      openSessionsManager: () => calls.push("sessions"),
      openProvidersManager: () => calls.push("providers"),
      forkSession: () => calls.push("fork"),
      clearSession: () => calls.push("clear"),
      onAgentsMdCreated: () => calls.push("agentsmd"),
      startAidlc: (r: string) => calls.push(`aidlc:${r}`),
    } as unknown as SlashHost;
    return { host, said, calls, permissions };
  }

  test("routes navigation commands and signals exit", async () => {
    const { host, calls } = makeHost();
    expect(await runSlashCommand("/model", host)).toBe(false);
    await runSlashCommand("/tree", host);
    await runSlashCommand("/resume", host);
    await runSlashCommand("/sessions", host);
    await runSlashCommand("/fork", host);
    await runSlashCommand("/clear", host);
    expect(calls).toEqual(["model", "tree", "sessions", "sessions", "fork", "clear"]);
    expect(await runSlashCommand("/exit", host)).toBe(true);
    expect(await runSlashCommand("/quit", host)).toBe(true);
  });

  test("/mode sets or cycles the permission mode", async () => {
    const { host, said, permissions } = makeHost();
    await runSlashCommand("/mode plan", host);
    expect(permissions.getMode()).toBe("plan");
    await runSlashCommand("/mode", host);
    expect(permissions.getMode()).toBe("manual");
    await runSlashCommand("/mode bogus", host);
    expect(permissions.getMode()).toBe("manual");
    expect(said[0]!.text).toBe("Permission mode set to: plan");
    expect(said[2]).toMatchObject({ kind: "error" });
    expect(said[2]!.text).toContain('Unknown mode "bogus"');
  });

  test("/context, /compact, /agents and /help report", async () => {
    const { host, said } = makeHost();
    await runSlashCommand("/context", host);
    await runSlashCommand("/compact focus on tests", host);
    await runSlashCommand("/agents", host);
    await runSlashCommand("/help", host);
    expect(said[0]!.text).toContain("2.0K / 100.0K");
    expect(said[1]).toEqual({ kind: "compaction", text: "compacted:focus on tests" });
    expect(said[2]!.text).toContain("explore");
    expect(said[2]!.text).not.toContain("main ");
    expect(said[2]!.text).toContain("/fix");
    expect(said[3]!.text).toContain("/agents");
  });

  test("/rewind with no turns, /provider list and usage, unknown command", async () => {
    const { host, said } = makeHost();
    await runSlashCommand("/rewind", host);
    await runSlashCommand("/rewind node-1", host);
    await runSlashCommand("/provider list", host);
    await runSlashCommand("/provider nonsense", host);
    await runSlashCommand("/nope", host);
    expect(said[0]!.text).toBe("No assistant turn found to rewind.");
    expect(said[1]!.text).toBe("Rewound node-1: restored 1 file(s), deleted 0 new file(s). The conversation is unchanged.");
    expect(said[2]!.text).toContain("needs K");
    expect(said[3]!.text).toContain("Usage: /provider");
    expect(said[4]).toMatchObject({ kind: "error" });
    expect(said[4]!.text).toContain('Unknown command "/nope"');
  });

  test("/providers and /provider are one command with the same subcommands", async () => {
    const { host, said, calls } = makeHost();
    await runSlashCommand("/providers", host);
    await runSlashCommand("/provider", host);
    await runSlashCommand("/providers manage", host);
    await runSlashCommand("/providers list", host);
    expect(calls).toEqual(["providers", "providers", "providers"]);
    expect(said[0]!.text).toContain("needs K");
    expect(SLASH_COMMANDS.filter((c) => c.name.startsWith("/provider")).map((c) => c.name)).toEqual(["/providers"]);
  });

  test("/rewind with no id undoes every step of the last turn, not just the final reply", async () => {
    const { host, said } = makeHost();
    const entries = [
      { id: "u1", type: "user_message", payload: { content: '<env cwd="/w" />\nfirst' } },
      { id: "a1", type: "assistant_message" },
      { id: "u2", type: "user_message", payload: { content: '<env cwd="/w" />\nsecond' } },
      { id: "a2", type: "assistant_message" },
      { id: "t2", type: "tool_result" },
      { id: "v2", type: "user_message", payload: { content: "[verify] failed" } },
      { id: "a3", type: "assistant_message" },
      { id: "a4", type: "assistant_message" },
    ];
    const rewound: string[] = [];
    const manifests: Record<string, { restored: string[]; deleted: string[] }> = {
      a2: { restored: ["/w/x.ts"], deleted: [] },
      a3: { restored: ["/w/x.ts"], deleted: ["/w/new.ts"] },
    };
    Object.assign(host, {
      getStore: () => ({ getAncestors: () => entries }),
      getCheckpoints: () => ({
        rewindNode: (id: string) => {
          rewound.push(id);
          return manifests[id] ?? { restored: [], deleted: [] };
        },
      }),
    });
    await runSlashCommand("/rewind", host);
    expect(rewound).toEqual(["a4", "a3", "a2"]);
    expect(said[0]!.text).toBe("Rewound the last turn: restored 1 file(s), deleted 1 new file(s). The conversation is unchanged.");
  });

  test("/rewind says so when the last turn changed no files", async () => {
    const { host, said } = makeHost();
    Object.assign(host, {
      getStore: () => ({ getAncestors: () => [{ id: "a1", type: "assistant_message" }] }),
      getCheckpoints: () => ({ rewindNode: () => ({ restored: [], deleted: [] }) }),
    });
    await runSlashCommand("/rewind", host);
    expect(said[0]!.text).toBe("Nothing to rewind: the last turn changed no files.");
  });

  test("/help lists every built-in command and the prompt commands", async () => {
    const { host, said } = makeHost();
    await runSlashCommand("/help", host);
    for (const c of SLASH_COMMANDS) expect(said[0]!.text).toContain(c.name);
    expect(said[0]!.text).toContain("/fix");
    expect(said[0]!.text).toContain("Ctrl+C twice");
  });
});

describe("mouse support", () => {
  test("parser turns SGR left presses into clicks and keeps wheel events", async () => {
    const { parseRawInput } = await import("../../src/tui/keyparser.ts");
    expect(parseRawInput(Buffer.from("\x1b[<0;12;7M"))).toEqual([{ type: "click", x: 12, y: 7 }]);
    expect(parseRawInput(Buffer.from("\x1b[<0;12;7m"))).toEqual([]);
    expect(parseRawInput(Buffer.from("\x1b[<64;1;1M"))).toEqual([{ type: "wheel", direction: "up" }]);
    expect(parseRawInput(Buffer.from("\x1b[<2;5;5M"))).toEqual([]);
  });

  test("permission choices are hit-testable on one line and when stacked", async () => {
    const { hitAt, panelGeometry } = await import("../../src/tui/modals.ts");
    const req = { toolName: "bash", mutating: true, summary: "bash(ls)", ruleKey: "bash(ls)" };
    const modal = { kind: "permission" as const, req, selectedIdx: 0, resolve: () => undefined };

    const wide = buildPermissionBox(modal, 120, "manual");
    const geomW = panelGeometry(wide, 20, 8);
    const row = geomW.bodyStart + 1;
    expect(hitAt(wide, geomW, row, 2 + 4)?.action).toBe("once");
    expect(hitAt(wide, geomW, row, 2 + 24)?.action).toBe("session");
    expect(hitAt(wide, geomW, row, 2 + 100)).toBeNull();
    expect(hitAt(wide, geomW, geomW.bodyStart - 1, 6)).toBeNull();

    const narrow = buildPermissionBox(modal, 40, "manual");
    const geomN = panelGeometry(narrow, 20, 8);
    expect(hitAt(narrow, geomN, geomN.bodyStart + 3, 5)?.action).toBe("deny");
  });

  test("picker rows map clicks to the filtered item index", async () => {
    const { hitAt, panelGeometry } = await import("../../src/tui/modals.ts");
    const items = Array.from({ length: 30 }, (_, i) => ({ label: `m${i}`, detail: "", searchText: `m${i}`, value: i }));
    const modal = {
      kind: "picker" as const, title: "t", subtitle: "s", footer: "f", query: "", selectedIdx: 20, items, onAction: () => undefined,
    };
    const box = buildPickerBox(modal, 10);
    const geom = panelGeometry(box, 30, 10);
    const first = box.hits![0]!;
    const hit = hitAt(box, geom, geom.bodyStart + first.line, 8);
    expect(hit?.index).toBe(first.index);
    expect(first.index).toBeGreaterThan(10);
  });
});
