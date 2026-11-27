import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../../src/session/store.ts";
import { reconstructActiveMessages } from "../../src/session/tree.ts";

function withStore(fn: (store: SessionStore) => void): void {
  const root = mkdtempSync(join(tmpdir(), "forge-repair-"));
  process.env.FORGE_HOME = join(root, "home");
  try {
    fn(new SessionStore(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("orphaned tool-call repair", () => {
  test("a tool call with no recorded result gets an explicit interrupted result", () =>
    withStore((store) => {
      store.append("user_message", { content: "run it" });
      store.append("assistant_message", {
        content: "",
        toolCalls: [{ id: "t1", name: "bash", arguments: '{"command":"bun test"}' }],
      });
      // No tool_result: this is what a crash or kill between the two appends leaves behind.
      const messages = reconstructActiveMessages(store);
      const tool = messages.filter((m) => m.role === "tool");
      expect(tool).toHaveLength(1);
      expect(tool[0]!.toolCallId).toBe("t1");
      expect(tool[0]!.toolName).toBe("bash");
      expect(tool[0]!.isError).toBe(true);
      expect(tool[0]!.metadata?.repairedOrphan).toBe(true);
      // The repair sits directly after the assistant call it answers.
      expect(messages[2]!.role).toBe("tool");
    }));

  test("sessions with complete tool results are untouched", () =>
    withStore((store) => {
      store.append("user_message", { content: "run it" });
      const node = store.append("assistant_message", {
        content: "",
        toolCalls: [{ id: "t1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      });
      store.append("tool_result", { toolCallId: "t1", toolName: "read_file", content: "contents", args: { path: "a.ts" } });
      const messages = reconstructActiveMessages(store);
      const tools = messages.filter((m) => m.role === "tool");
      expect(tools).toHaveLength(1);
      expect(tools[0]!.content).toBe("contents");
      expect(tools[0]!.metadata?.repairedOrphan).toBeUndefined();
      expect(messages[3]!.toolCallId).toBe("t1");
      expect(node.id).toBeTruthy();
    }));

  test("only the unanswered calls in a partial batch are repaired", () =>
    withStore((store) => {
      store.append("assistant_message", {
        content: "",
        toolCalls: [
          { id: "a", name: "read_file", arguments: "{}" },
          { id: "b", name: "grep", arguments: "{}" },
        ],
      });
      store.append("tool_result", { toolCallId: "a", toolName: "read_file", content: "ok", args: {} });
      const tools = reconstructActiveMessages(store).filter((m) => m.role === "tool");
      expect(tools).toHaveLength(2);
      expect(tools.find((t) => t.toolCallId === "a")!.content).toBe("ok");
      expect(tools.find((t) => t.toolCallId === "b")!.metadata?.repairedOrphan).toBe(true);
    }));

  test("resume of a crashed session produces a request-ready history", () => {
    const root = mkdtempSync(join(tmpdir(), "forge-repair-"));
    process.env.FORGE_HOME = join(root, "home");
    try {
      const store = new SessionStore(root);
      store.append("user_message", { content: "go" });
      store.append("assistant_message", { content: "", toolCalls: [{ id: "t1", name: "write_file", arguments: "{}" }] });
      const reloaded = new SessionStore(root, store.sessionId);
      const messages = reconstructActiveMessages(reloaded);
      const calls = messages.filter((m) => m.role === "assistant" && m.toolCalls?.length).flatMap((m) => m.toolCalls!);
      const answers = new Set(messages.filter((m) => m.role === "tool").map((m) => m.toolCallId));
      for (const call of calls) expect(answers.has(call.id)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
