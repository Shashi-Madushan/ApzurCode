import { describe, expect, test } from "bun:test";
import { LoopDetector } from "../../src/core/loop-detector.ts";
import { scrubbedEnv } from "../../src/tools/shell-env.ts";

describe("LoopDetector", () => {
  test("flags identical calls repeated regardless of result", () => {
    const d = new LoopDetector();
    for (let i = 0; i < 4; i++) d.record("read_file", '{"path":"a"}', { path: "a" }, true);
    expect(d.check()).toContain("identical arguments");
    expect(d.check()).toBeNull();
  });

  test("flags repeated failures on one target with changing arguments", () => {
    const d = new LoopDetector();
    for (let i = 0; i < 3; i++) d.record("edit_file", `{"path":"a","n":${i}}`, { path: "a" }, false);
    expect(d.check()).toContain("failed 3 times");
  });

  test("does not flag varied successful calls", () => {
    const d = new LoopDetector();
    for (let i = 0; i < 6; i++) d.record("read_file", `{"path":"f${i}"}`, { path: `f${i}` }, true);
    expect(d.check()).toBeNull();
  });
});

describe("scrubbedEnv", () => {
  test("drops cloud keys but keeps the ssh agent", () => {
    process.env.AWS_ACCESS_KEY_ID = "x";
    process.env.SSH_AUTH_SOCK = "/tmp/sock";
    const env = scrubbedEnv();
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/sock");
    delete process.env.AWS_ACCESS_KEY_ID;
  });
});
