import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxAvailable, wrapInSandbox } from "../../src/tools/sandbox.ts";

describe("bash sandbox", () => {
  test("wraps the command for macOS and Linux, not other platforms", () => {
    const inner = { command: "/bin/bash", args: ["-lc", "true"] };
    expect(wrapInSandbox(inner, ["/ws"], "darwin")?.command).toBe("/usr/bin/sandbox-exec");
    expect(wrapInSandbox(inner, ["/ws"], "linux")?.command).toBe("bwrap");
    expect(wrapInSandbox(inner, ["/ws"], "win32")).toBeNull();
  });

  test.skipIf(!sandboxAvailable())("blocks writes outside the allowed roots", () => {
    const ws = mkdtempSync(join(tmpdir(), "apzur-sb-"));
    const outside = join(process.env.HOME ?? "/Users", `.apzur-sandbox-probe-${process.pid}`);
    const spec = wrapInSandbox(
      { command: "/bin/bash", args: ["-c", `touch "${ws}/ok" && touch "${outside}"`] },
      [ws]
    )!;
    spawnSync(spec.command, spec.args);
    expect(existsSync(join(ws, "ok"))).toBe(true);
    expect(existsSync(outside)).toBe(false);
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { force: true });
  });
});
