import { basename, relative, resolve } from "node:path";
import type { ToolExecutionContext, ToolResult } from "./types.ts";

export interface ToolHookCall {
  toolCallId?: string;
  name: string;
  args: Record<string, unknown>;
  ctx: ToolExecutionContext;
}

/**
 * In-process composable hook interface for tool lifecycle interception.
 * - `beforeTool`: return a non-empty string to block execution with that reason.
 * - `afterTool`: return a string to replace/redact the tool output (runs even on errors).
 */
export interface ToolHook {
  beforeTool?(call: ToolHookCall): Promise<string | null | undefined> | string | null | undefined;
  afterTool?(call: ToolHookCall, result: ToolResult): Promise<string | null | undefined> | string | null | undefined;
}

const SENSITIVE_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials.json",
]);

/** `.env.example` and similar templates hold placeholders, not secrets, so they are not matched. */
const SENSITIVE_PATH_RE = /(^|[\\/])(\.env(?!\.(?:example|sample|template|dist)(?:[\\/]|$))(\.[^\\/]+)?|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519|credentials(\.json)?)([\\/]|$)/i;

export function isSensitiveFilePath(rawPath: string | undefined): boolean {
  if (!rawPath) return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (SENSITIVE_BASENAMES.has(basename(trimmed).toLowerCase())) return true;
  return SENSITIVE_PATH_RE.test(trimmed);
}

/** Also catches a plain name reached from inside a sensitive folder, e.g. `config` while in `.ssh`. */
export function isSensitiveTarget(ctx: Pick<ToolExecutionContext, "cwd" | "workspaceRoot">, rawPath: string): boolean {
  return isSensitiveFilePath(rawPath) || isSensitiveFilePath(relative(ctx.workspaceRoot, resolve(ctx.cwd, rawPath)));
}

// `sk-` must start a token, or it matches inside ordinary kebab-case words ("task-…", "disk-…").
// Escaped whitespace (\n in JSON) and percent-escapes also count as a token start. The body needs a
// digit or a long unbroken run, so plain names such as "sk-learn-pipeline-helpers" are left alone.
const SECRET_PATTERNS: RegExp[] = [
  /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))sk-(?=[A-Za-z0-9_-]*(?:\d|[A-Za-z0-9]{20}))[A-Za-z0-9_-]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /gh[pousr]_[A-Za-z0-9]{36,}/g,
  /github_pat_[A-Za-z0-9_]{22,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pat of SECRET_PATTERNS) {
    out = out.replace(pat, "[REDACTED_SECRET]");
  }
  return out;
}

export function createSecretRedactionHook(): ToolHook {
  return {
    afterTool(_call, result) {
      const redacted = redactSecrets(result.output);
      return redacted !== result.output ? redacted : null;
    },
  };
}
