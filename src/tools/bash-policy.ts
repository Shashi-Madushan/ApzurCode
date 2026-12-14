import { isAbsolute, resolve, sep } from "node:path";

const SHELL_METACHARS = /[;&|<>`$()\r\n\\]/;
const READ_ONLY_COMMANDS = new Set(["ls", "pwd", "cat", "head", "tail", "wc", "which", "echo", "rg", "find", "git"]);
const FIND_DANGEROUS = /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/;
// --hidden and the ignore overrides would let a folder search read .env files.
const RG_DANGEROUS = /^--(pre|pre-glob|hostname-bin|search-zip|hidden|no-ignore|unrestricted)\b|^-[a-zA-Z]*[zu.]/;
const PRINTS_CONTENT = new Set(["cat", "head", "tail", "rg"]);
const GIT_READ_ONLY = new Set(["status", "diff", "log", "show", "branch", "rev-parse", "ls-files", "blame"]);
const GIT_BRANCH_SAFE = new Set(["-a", "-r", "-v", "-vv", "--list", "--show-current", "--all", "--remotes"]);
const GIT_DANGEROUS_FLAG = /^(-c|--output|--output=.*|--ext-diff|--exec-path.*|--git-dir.*|--work-tree.*|-C)$/;
const SENSITIVE_PATH = /(^|\/)(\.env(\..*)?|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519|credentials(\.json)?)(\/|$)/i;

export function hasShellMeta(command: string): boolean {
  return SHELL_METACHARS.test(command);
}

/**
 * True when any token names a secret or credential location (or any home-relative
 * path, which cannot be proven safe). Used to stop wildcard allow rules from
 * auto-approving commands that read secrets; exact rules stay deliberate choices.
 */
export function commandTouchesSensitivePath(command: string): boolean {
  return command.split(/\s+/).some((raw) => {
    const token = raw.replace(/^['"]|['"]$/g, "");
    const parts = token.includes("=") ? [token, token.slice(token.indexOf("=") + 1).replace(/^['"]|['"]$/g, "")] : [token];
    return parts.some((t) => t.startsWith("~") || SENSITIVE_PATH.test(t));
  });
}

function pathArgSafe(arg: string, cwd: string, workspaceRoot: string): boolean {
  if (arg.startsWith("~") || SENSITIVE_PATH.test(arg)) return false;
  const full = isAbsolute(arg) ? resolve(arg) : resolve(cwd, arg);
  if (SENSITIVE_PATH.test(full)) return false;
  return full === workspaceRoot || full.startsWith(workspaceRoot + sep);
}

export function isSafeReadOnlyBash(rawCommand: string | undefined, workspaceRoot: string, cwd = workspaceRoot): boolean {
  if (!rawCommand) return false;
  const command = rawCommand.trim();
  if (!command || hasShellMeta(command)) return false;

  const tokens = command.split(/\s+/);
  const bin = tokens[0]!;
  const args = tokens.slice(1);
  if (!READ_ONLY_COMMANDS.has(bin)) return false;

  if (bin === "find" && args.some((a) => FIND_DANGEROUS.test(a))) return false;
  if (bin === "rg" && args.some((a) => RG_DANGEROUS.test(a))) return false;

  // The shell expands these after this check, so `cat .e*` could name a secret.
  if (PRINTS_CONTENT.has(bin) && args.some((a) => /[*?[{]/.test(a))) return false;

  if (bin === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (!sub || !GIT_READ_ONLY.has(sub)) return false;
    if (args.some((a) => GIT_DANGEROUS_FLAG.test(a))) return false;
    if (args[0]?.startsWith("-")) return false;
    if (sub === "branch" && args.slice(1).some((a) => !GIT_BRANCH_SAFE.has(a))) return false;
  }

  const pathCandidates = args.filter((a) => !a.startsWith("-") && (a.includes("/") || a.includes(".") || a.startsWith("~")));
  if (bin === "echo") return true;
  return pathCandidates.every((a) => pathArgSafe(a, cwd, workspaceRoot));
}
