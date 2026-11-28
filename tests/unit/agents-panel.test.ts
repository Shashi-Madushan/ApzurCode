import { describe, expect, test } from "bun:test";
import { buildAgentsBox, createAgentsModal, handleAgentsKey, SubagentRoster } from "../../src/tui/agents-panel.ts";
import { stripAnsi } from "../../src/tui/screen.ts";

function roster(): SubagentRoster {
  const r = new SubagentRoster();
  r.apply({ type: "subagent_queued", id: "a1", name: "explore-1" }, 0);
  r.apply({ type: "subagent_start", id: "a1", name: "explore-1", subagentType: "explore", description: "find the auth code" }, 1000);
  r.apply({ type: "subagent_progress", id: "a1", name: "explore-1", message: "grep login" }, 2000);
  r.apply({ type: "subagent_end", id: "a1", name: "explore-1", ok: true, steps: 3, totalTokens: 1500, report: "Auth lives in src/auth.ts", transcript: "/logs/explore-1.jsonl" }, 5000);
  r.apply({ type: "subagent_queued", id: "a2", name: "general-2" }, 6000);
  r.apply({ type: "subagent_start", id: "a2", name: "general-2", subagentType: "general", description: "fix the test" }, 7000);
  r.apply({ type: "subagent_queued", id: "a3", name: "explore-3" }, 8000);
  return r;
}

describe("subagents panel", () => {
  test("counts active agents and lists them before finished ones", () => {
    const r = roster();
    expect(r.counts()).toEqual({ running: 1, queued: 1 });
    expect(r.list().map((e) => e.id)).toEqual(["a3", "a2", "a1"]);
    expect(r.apply({ type: "subagent_progress", id: "nope", name: "x", message: "y" })).toBe(false);
  });

  test("the list shows status and stats, and the detail view shows activity and the report", () => {
    const r = roster();
    const modal = createAgentsModal();
    const list = buildAgentsBox(modal, r, ["explore", "general"], 120, 12, 10_000);
    expect(list.title).toBe("Subagents · 1 running · 1 queued · 3 total");
    const text = list.lines.map(stripAnsi).join("\n");
    expect(text).toContain("general-2: fix the test");
    expect(text).toContain("✓ done  explore-1: find the auth code  4s · 1 tool call · 3 steps · 1.5K tokens");
    expect(text).toContain("Profiles: explore, general");

    modal.selectedIdx = 2;
    handleAgentsKey(modal, { type: "enter" }, r, () => {});
    const detail = buildAgentsBox(modal, r, [], 120, 20, 10_000).lines.map(stripAnsi).join("\n");
    expect(detail).toContain("grep login");
    expect(detail).toContain("Auth lives in src/auth.ts");
    expect(detail).toContain("Transcript: /logs/explore-1.jsonl");
  });

  test("x stops the selected agent, Esc backs out of a detail view and then closes", () => {
    const r = roster();
    const modal = createAgentsModal();
    const stopped: string[] = [];
    handleAgentsKey(modal, { type: "down" }, r, (id) => stopped.push(id));
    handleAgentsKey(modal, { type: "char", text: "x" }, r, (id) => stopped.push(id));
    expect(stopped).toEqual(["a2"]);
    handleAgentsKey(modal, { type: "enter" }, r, () => {});
    expect(modal.viewId).toBe("a2");
    expect(handleAgentsKey(modal, { type: "escape" }, r, () => {})).toBeUndefined();
    expect(modal.viewId).toBeNull();
    expect(handleAgentsKey(modal, { type: "escape" }, r, () => {})).toBe("closed");
  });

  test("an empty session explains where subagents come from", () => {
    const box = buildAgentsBox(createAgentsModal(), new SubagentRoster(), ["explore"], 100, 10);
    expect(stripAnsi(box.lines[0]!)).toContain("No subagents in this session yet");
    expect(box.footer).toBe("Esc: close");
  });
});
