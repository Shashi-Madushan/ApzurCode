export interface ToolOutcome {
  name: string;
  args: string;
  target: string;
  ok: boolean;
}

const WINDOW = 12;
const REPEAT_LIMIT = 4;
const FAIL_LIMIT = 3;

function targetOf(args: Record<string, unknown>): string {
  const value = args.path ?? args.file_path ?? args.pattern ?? args.command ?? "";
  return typeof value === "string" ? value.slice(0, 80) : "";
}

export class LoopDetector {
  private recent: ToolOutcome[] = [];
  private flagged = new Set<string>();

  record(name: string, rawArgs: string, parsed: Record<string, unknown>, ok: boolean): void {
    this.recent.push({ name, args: rawArgs, target: targetOf(parsed), ok });
    if (this.recent.length > WINDOW) this.recent.shift();
  }

  check(): string | null {
    for (const o of this.recent) {
      const key = `${o.name}|${o.args}`;
      if (this.flagged.has(key)) continue;
      if (this.recent.filter((r) => r.name === o.name && r.args === o.args).length >= REPEAT_LIMIT) {
        this.flagged.add(key);
        return `You called ${o.name} with identical arguments ${REPEAT_LIMIT} times recently. The result will not change; use what you already have or try a different approach.`;
      }
      if (!o.ok && o.target) {
        const failKey = `fail|${o.name}|${o.target}`;
        if (this.flagged.has(failKey)) continue;
        const fails = this.recent.filter((r) => !r.ok && r.name === o.name && r.target === o.target).length;
        if (fails >= FAIL_LIMIT) {
          this.flagged.add(failKey);
          return `${o.name} has failed ${FAIL_LIMIT} times on "${o.target}" with different arguments. Re-read the target and rethink the change, or ask the user.`;
        }
      }
    }
    return null;
  }

  reset(): void {
    this.recent = [];
    this.flagged.clear();
  }
}
