import { describe, expect, test } from "bun:test";
import { runHookEvent } from "../../src/tools/hooks.ts";

describe("runHookEvent", () => {
  test("collects stdout notes on exit 0", async () => {
    const out = await runHookEvent([{ matcher: "*", command: "echo lint ok" }], "bash", {}, process.cwd());
    expect(out.blocked).toBeNull();
    expect(out.notes).toEqual(["lint ok"]);
  });

  test("exit 2 blocks with the hook text", async () => {
    const out = await runHookEvent([{ matcher: "bash", command: "echo nope; exit 2" }], "bash", {}, process.cwd());
    expect(out.blocked).toBe("nope");
  });

  test("skips rules whose matcher does not match", async () => {
    const out = await runHookEvent([{ matcher: "edit_*", command: "echo x" }], "bash", {}, process.cwd());
    expect(out.notes).toEqual([]);
  });
});
