import { chmodSync, lstatSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { ToolExecutionContext } from "./types.ts";

export type TextLoad = { ok: true; text: string } | { ok: false; error: string };
export type Eol = "lf" | "crlf" | "mixed";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function loadTextFile(fullPath: string): TextLoad {
  const buf = readFileSync(fullPath);
  if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
    return { ok: false, error: `Error: ${fullPath} is a binary file; the edit tools would corrupt it. Use bash for binary files.` };
  }
  try {
    return { ok: true, text: decoder.decode(buf) };
  } catch {
    return { ok: false, error: `Error: ${fullPath} is not valid UTF-8; the edit tools would corrupt it. Use bash for files in other encodings.` };
  }
}

export function detectEol(text: string): Eol {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  if (crlf === 0) return "lf";
  return crlf === (text.match(/\n/g) ?? []).length ? "crlf" : "mixed";
}

export function writeFileAtomic(fullPath: string, content: string): void {
  let target = fullPath;
  try {
    if (lstatSync(fullPath).isSymbolicLink()) target = realpathSync(fullPath);
  } catch {
    target = fullPath;
  }
  let mode: number | undefined;
  try {
    mode = statSync(target).mode & 0o7777;
  } catch {
    mode = undefined;
  }
  const tmp = `${target}.apzur-tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, content, "utf8");
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // temp file was never created
    }
    throw err;
  }
}

export function readFirstError(ctx: Pick<ToolExecutionContext, "fileState">, fullPath: string): string | null {
  if (!ctx.fileState || ctx.fileState.has(fullPath)) return null;
  return `Error: ${fullPath} has not been read in this session. Call read_file on it first, then retry, so the change is based on its real current content.`;
}
