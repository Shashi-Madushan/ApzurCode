import type { AgentConfig, PermissionMode } from "../core/types.ts";

export type PermissionDecision = "allow" | "deny" | "prompt";

export interface PermissionRequest {
  toolName: string;
  mutating: boolean;
  summary: string;
  ruleKey: string; // e.g. "bash(npm test)" or "edit_file(src/index.ts)"
}

export type PermissionPromptFn = (
  req: PermissionRequest
) => Promise<"once" | "session" | "deny">;

const SAFE_READONLY_BASH = /^(ls|pwd|cat|head|tail|wc|which|git\s+(status|diff|log|branch|show)|rg|find|echo)\b/i;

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

  constructor(config: AgentConfig, promptFn?: PermissionPromptFn) {
    this.mode = config.permissionMode;
    this.allowRules = [...config.permissions.allow];
    this.denyRules = [...config.permissions.deny];
    this.promptFn = promptFn;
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
    if (this.sessionAllows.has(req.ruleKey) || this.sessionAllows.has(req.toolName)) {
      return "allow";
    }
    for (const rule of this.allowRules) {
      if (matchGlob(rule, req.ruleKey)) return "allow";
    }

    // 5. Mode defaults
    if (this.mode === "accept-edits") {
      if (req.toolName === "write_file" || req.toolName === "edit_file" || req.toolName === "memory_write") {
        return "allow";
      }
      return "prompt";
    }

    if (this.mode === "auto") {
      if (req.toolName !== "bash") return "allow";
      if (rawCommand && SAFE_READONLY_BASH.test(rawCommand.trim())) {
        return "allow";
      }
      return "prompt";
    }

    // manual mode
    return "prompt";
  }

  async check(req: PermissionRequest, rawCommand?: string): Promise<{ allowed: boolean; reason?: string }> {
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
      return { allowed: false, reason: `Permission required for ${req.summary} in non-interactive mode.` };
    }

    const answer = await this.promptFn(req);
    if (answer === "session") {
      this.sessionAllows.add(req.ruleKey);
      return { allowed: true };
    }
    if (answer === "once") {
      return { allowed: true };
    }
    return { allowed: false, reason: `User denied ${req.summary}.` };
  }
}
