import type { AgentConfig, PermissionMode } from "../core/types.ts";
import { commandTouchesSensitivePath, hasShellMeta, isSafeReadOnlyBash } from "./bash-policy.ts";

export type PermissionDecision = "allow" | "deny" | "prompt";

export interface PermissionRequest {
  toolName: string;
  mutating: boolean;
  summary: string;
  ruleKey: string;
  agentName?: string;
}

export type PermissionPromptFn = (
  req: PermissionRequest
) => Promise<"once" | "session" | "deny">;


function matchGlob(pattern: string, input: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(input);
}

export class PermissionEngine {
  private mode: PermissionMode;
  private allowRules: string[];
  private denyRules: string[];
  private sessionAllows = new Set<string>();
  private promptFn?: PermissionPromptFn;
  private workspaceRoot: string;

  constructor(config: AgentConfig, promptFn?: PermissionPromptFn) {
    this.mode = config.permissionMode;
    this.allowRules = [...config.permissions.allow];
    this.denyRules = [...config.permissions.deny];
    this.promptFn = promptFn;
    this.workspaceRoot = config.workspaceRoot;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  cycleMode(): PermissionMode {
    const order: PermissionMode[] = ["plan", "manual", "accept-edits", "auto"];
    const next = order[(order.indexOf(this.mode) + 1) % order.length]!;
    this.mode = next;
    return next;
  }

  evaluate(req: PermissionRequest, rawCommand?: string): PermissionDecision {
    // 1. Explicit deny rules always win
    for (const rule of this.denyRules) {
      if (matchGlob(rule, req.ruleKey)) return "deny";
    }

    // 2. Non-mutating tools are always allowed
    if (!req.mutating) return "allow";

    // 3. Plan mode blocks all mutations
    if (this.mode === "plan") return "deny";

    // 4. Session-scoped or configured allow rules
    const scope = req.agentName ? `${req.agentName}|` : "";
    if (this.sessionAllows.has(scope + req.ruleKey) || this.sessionAllows.has(scope + req.toolName)) {
      return "allow";
    }
    const chained = req.toolName === "bash" && Boolean(rawCommand && hasShellMeta(rawCommand));
    // A wildcard rule like bash(git diff*) must never auto-approve a command that
    // names a secret (e.g. `git diff --no-index ~/.ssh/id_rsa`): it prompts instead.
    const sensitive = req.toolName === "bash" && Boolean(rawCommand && commandTouchesSensitivePath(rawCommand));
    for (const rule of this.allowRules) {
      // Never allow wildcard bash rules (e.g. bash(ls*)) to auto-approve chained/redirected commands
      if (chained && rule.includes("*")) continue;
      if (sensitive && rule.includes("*")) continue;
      if (matchGlob(rule, req.ruleKey)) return "allow";
    }

    // 5. Mode defaults
    if (this.mode === "accept-edits") {
      if (req.toolName === "write_file" || req.toolName === "edit_file" || req.toolName === "multi_edit") {
        return "allow";
      }
      return "prompt";
    }

    if (this.mode === "auto") {
      if (req.toolName !== "bash") return "allow";
      if (isSafeReadOnlyBash(rawCommand, this.workspaceRoot)) {
        return "allow";
      }
      return "prompt";
    }

    // manual mode
    return "prompt";
  }

  async check(
    req: PermissionRequest,
    rawCommand?: string,
    signal?: AbortSignal
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (signal?.aborted) {
      return { allowed: false, reason: `Cancelled by user before approving ${req.summary}.` };
    }

    const decision = this.evaluate(req, rawCommand);
    if (decision === "allow") return { allowed: true };
    if (decision === "deny") {
      return {
        allowed: false,
        reason:
          this.mode === "plan"
            ? `Blocked by "plan" mode (read-only). Switch mode with /mode accept-edits or Shift+Tab.`
            : `Blocked by deny rule for ${req.ruleKey}.`,
      };
    }

    if (!this.promptFn) {
      return { allowed: false, reason: `Permission required for ${req.summary} in non-interactive mode. Rerun with --allow "${req.ruleKey}" or --permission-mode auto to permit it.` };
    }

    const answer = await new Promise<"once" | "session" | "deny" | "aborted">((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (!settled) {
          settled = true;
          resolve("aborted");
        }
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.promptFn!(req).then(
        (ans) => {
          signal?.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            resolve(ans);
          }
        },
        () => {
          signal?.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            resolve("deny");
          }
        }
      );
    });

    if (answer === "aborted") {
      return { allowed: false, reason: `Cancelled by user while awaiting permission for ${req.summary}.` };
    }
    if (answer === "session") {
      this.sessionAllows.add(`${req.agentName ? `${req.agentName}|` : ""}${req.ruleKey}`);
      return { allowed: true };
    }
    if (answer === "once") {
      return { allowed: true };
    }
    return { allowed: false, reason: `User denied ${req.summary}.` };
  }
}
