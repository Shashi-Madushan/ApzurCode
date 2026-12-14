import type { EventBus } from "../core/events.ts";
import type { AgentConfig, PermissionMode } from "../core/types.ts";
import { commandTouchesSensitivePath, hasShellMeta, isSafeReadOnlyBash } from "./bash-policy.ts";

export type PermissionDecision = "allow" | "deny" | "prompt";
export type ApprovalDecision = "once" | "session" | "deny" | "aborted" | "timeout";

export interface PermissionRequest {
  toolName: string;
  mutating: boolean;
  summary: string;
  ruleKey: string;
  agentName?: string;
  toolCallId?: string;
  /** True when the tool targets a sensitive file (e.g. .env, SSH keys, credentials). */
  sensitive?: boolean;
}

export type PermissionPromptFn = (
  req: PermissionRequest
) => Promise<"once" | "session" | "deny">;

export interface PermissionCheckOptions {
  events?: EventBus;
  timeoutMs?: number;
}

function matchGlob(pattern: string, input: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(input);
}

export class PermissionEngine {
  private mode: PermissionMode;
  private allowRules: string[];
  private denyRules: string[];
  private requireApprovalRules: string[];
  private approvalTimeoutMs: number;
  private sessionAllows = new Set<string>();
  private promptFn?: PermissionPromptFn;
  private workspaceRoot: string;

  constructor(config: AgentConfig, promptFn?: PermissionPromptFn) {
    this.mode = config.permissionMode;
    this.allowRules = [...config.permissions.allow];
    this.denyRules = [...config.permissions.deny];
    this.requireApprovalRules = [...(config.permissions.requireApproval ?? [])];
    this.approvalTimeoutMs = config.permissions.approvalTimeoutMs ?? 0;
    this.promptFn = promptFn;
    this.workspaceRoot = config.workspaceRoot;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  getRequireApproval(): string[] {
    return [...this.requireApprovalRules];
  }

  setRequireApproval(rules: string[]): void {
    this.requireApprovalRules = [...rules];
  }

  needsApproval(toolName: string, ruleKey?: string): boolean {
    for (const rule of this.requireApprovalRules) {
      if (rule === "*") return true;
      if (matchGlob(rule, toolName)) return true;
      if (ruleKey && matchGlob(rule, ruleKey)) return true;
    }
    return false;
  }

  cycleMode(): PermissionMode {
    const order: PermissionMode[] = ["plan", "manual", "accept-edits", "auto"];
    const next = order[(order.indexOf(this.mode) + 1) % order.length]!;
    this.mode = next;
    return next;
  }

  evaluate(req: PermissionRequest, rawCommand?: string, mode: PermissionMode = this.mode): PermissionDecision {
    // 1. Explicit deny rules always win
    for (const rule of this.denyRules) {
      if (matchGlob(rule, req.ruleKey) || matchGlob(rule, req.toolName)) return "deny";
    }

    // 2. Plan mode blocks all mutations
    if (req.mutating && mode === "plan") return "deny";

    // 3. Session-scoped user approvals
    const scope = req.agentName ? `${req.agentName}|` : "";
    if (this.sessionAllows.has(scope + req.ruleKey) || this.sessionAllows.has(scope + req.toolName)) {
      return "allow";
    }

    // 4. Explicit requireApproval rules override mode defaults and allow rules (fail-closed if non-interactive)
    if (this.needsApproval(req.toolName, req.ruleKey)) {
      return "prompt";
    }

    // 5. Sensitive file access (e.g. read_file(".env")) requires explicit exact allow or prompt
    if (req.sensitive) {
      for (const rule of this.allowRules) {
        if (rule.includes("*")) continue;
        if (matchGlob(rule, req.ruleKey)) return "allow";
      }
      return "prompt";
    }

    // 6. Non-mutating tools are allowed unless gated above
    if (!req.mutating) return "allow";

    // 7. Configured allow rules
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

    // 8. Mode defaults
    if (mode === "accept-edits") {
      if (req.toolName === "write_file" || req.toolName === "edit_file" || req.toolName === "multi_edit") {
        return "allow";
      }
      return "prompt";
    }

    if (mode === "auto") {
      if (req.toolName !== "bash") return "allow";
      if (isSafeReadOnlyBash(rawCommand, this.workspaceRoot)) {
        return "allow";
      }
      return "prompt";
    }

    // manual mode
    return "prompt";
  }

  /** Suggest only the options that would really permit this request. */
  private nonInteractiveHint(req: PermissionRequest, rawCommand?: string): string {
    if (this.needsApproval(req.toolName, req.ruleKey)) {
      return "A permissions.requireApproval rule covers it, so it can only be approved in the interactive TUI.";
    }
    const autoHelps = this.evaluate(req, rawCommand, "auto") === "allow";
    return `Rerun with --allow "${req.ruleKey}"${autoHelps ? " or --permission-mode auto" : ""} to permit it.`;
  }

  async check(
    req: PermissionRequest,
    rawCommand?: string,
    signal?: AbortSignal,
    options?: PermissionCheckOptions
  ): Promise<{ allowed: boolean; reason?: string; decision?: ApprovalDecision }> {
    if (signal?.aborted) {
      return { allowed: false, decision: "aborted", reason: `Cancelled by user before approving ${req.summary}.` };
    }

    const decision = this.evaluate(req, rawCommand);
    if (decision === "allow") return { allowed: true };
    if (decision === "deny") {
      return {
        allowed: false,
        decision: "deny",
        reason:
          this.mode === "plan"
            ? `Blocked by "plan" mode (read-only). Switch mode with /mode accept-edits or Shift+Tab.`
            : `Blocked by deny rule for ${req.ruleKey}.`,
      };
    }

    const events = options?.events;
    const emitResult = (outcome: ApprovalDecision, approved: boolean) => {
      events?.emit({
        type: "approval_result",
        toolCallId: req.toolCallId,
        toolName: req.toolName,
        summary: req.summary,
        ruleKey: req.ruleKey,
        approved,
        decision: outcome,
        agentName: req.agentName,
      });
    };

    events?.emit({
      type: "approval_request",
      toolCallId: req.toolCallId,
      toolName: req.toolName,
      summary: req.summary,
      ruleKey: req.ruleKey,
      agentName: req.agentName,
    });

    if (!this.promptFn) {
      emitResult("deny", false);
      return {
        allowed: false,
        decision: "deny",
        reason: `Permission required for ${req.summary} in non-interactive mode. ${this.nonInteractiveHint(req, rawCommand)}`,
      };
    }

    const timeoutMs = options?.timeoutMs ?? this.approvalTimeoutMs;
    const answer = await new Promise<ApprovalDecision>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (outcome: ApprovalDecision) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };

      const onAbort = () => finish("aborted");

      if (signal) {
        if (signal.aborted) {
          finish("aborted");
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => finish("timeout"), timeoutMs);
      }

      this.promptFn!(req).then(
        (ans) => finish(ans),
        () => finish("deny")
      );
    });

    if (answer === "aborted") {
      emitResult("aborted", false);
      return { allowed: false, decision: "aborted", reason: `Cancelled by user while awaiting permission for ${req.summary}.` };
    }
    if (answer === "timeout") {
      emitResult("timeout", false);
      const secs = Math.max(1, Math.round(timeoutMs / 1000));
      return { allowed: false, decision: "timeout", reason: `Approval timed out after ${secs}s (fail-closed) for ${req.summary}.` };
    }
    if (answer === "session") {
      this.sessionAllows.add(`${req.agentName ? `${req.agentName}|` : ""}${req.ruleKey}`);
      emitResult("session", true);
      return { allowed: true, decision: "session" };
    }
    if (answer === "once") {
      emitResult("once", true);
      return { allowed: true, decision: "once" };
    }
    emitResult("deny", false);
    return { allowed: false, decision: "deny", reason: `User denied ${req.summary}.` };
  }
}
