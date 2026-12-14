import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../core/types.ts";

export interface SpawnSpec {
  command: string;
  args: string[];
}

function has(bin: string): boolean {
  return spawnSync("/usr/bin/env", ["which", bin], { stdio: "ignore" }).status === 0;
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function seatbeltProfile(writable: string[]): string {
  const allow = writable.map((p) => `(subpath "${p.replace(/["\\]/g, "")}")`).join(" ");
  return `(version 1)(allow default)(deny file-write*)(allow file-write* ${allow} (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`;
}

let probed: boolean | undefined;

export function sandboxAvailable(platform: string = process.platform): boolean {
  if (platform !== process.platform) return false;
  if (probed !== undefined) return probed;
  const tool = platform === "darwin" ? "sandbox-exec" : platform === "linux" ? "bwrap" : "";
  if (!tool || !has(tool)) return (probed = false);
  const spec = wrapInSandbox({ command: "/bin/sh", args: ["-c", "exit 0"] }, [process.cwd()], platform);
  return (probed = spec ? spawnSync(spec.command, spec.args, { stdio: "ignore" }).status === 0 : false);
}

export function toolCacheRoots(home = homedir()): string[] {
  return [".bun", ".npm", ".cache", ".cargo", ".gradle", join("Library", "Caches")].map((d) => join(home, d)).filter((p) => existsSync(p));
}

export function wrapInSandbox(
  inner: SpawnSpec,
  writableRoots: string[],
  platform: string = process.platform
): SpawnSpec | null {
  const roots = Array.from(new Set([...writableRoots, tmpdir(), "/tmp", "/private/var/folders"].map(real)));
  if (platform === "darwin") {
    return { command: "/usr/bin/sandbox-exec", args: ["-p", seatbeltProfile(roots), inner.command, ...inner.args] };
  }
  if (platform === "linux") {
    const binds = roots.flatMap((p) => ["--bind", p, p]);
    return {
      command: "bwrap",
      args: ["--ro-bind", "/", "/", ...binds, "--dev", "/dev", "--proc", "/proc", "--die-with-parent", inner.command, ...inner.args],
    };
  }
  return null;
}

/** Every model-influenced command goes through here: sandboxed when enabled and available, unchanged otherwise. */
export function sandboxCommand(inner: SpawnSpec, config: Pick<AgentConfig, "sandbox" | "allowedDirs">, workspaceRoot: string): SpawnSpec {
  if (!config.sandbox || !sandboxAvailable()) return inner;
  return wrapInSandbox(inner, [workspaceRoot, ...config.allowedDirs, ...toolCacheRoots()]) ?? inner;
}
