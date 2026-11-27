import type { ToolCall } from "../../core/types.ts";

export interface RescueResult {
  calls: ToolCall[];
  text: string;
}

interface RawCall {
  name: string;
  args: unknown;
}

function asCall(value: unknown): RawCall | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const fn = v.function && typeof v.function === "object" ? (v.function as Record<string, unknown>) : undefined;
  const name = v.name ?? v.tool ?? v.tool_name ?? fn?.name;
  if (typeof name !== "string" || !name) return null;
  const args = v.arguments ?? v.parameters ?? v.args ?? v.input ?? fn?.arguments ?? {};
  return { name, args };
}

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text.trim());
  } catch {
    return undefined;
  }
}

function collect(value: unknown, out: RawCall[]): boolean {
  if (Array.isArray(value)) {
    const calls = value.map(asCall);
    if (calls.length === 0 || calls.some((c) => c === null)) return false;
    out.push(...(calls as RawCall[]));
    return true;
  }
  const single = asCall(value);
  if (!single) return false;
  out.push(single);
  return true;
}

export function rescueToolCalls(text: string, toolNames: string[]): RescueResult | null {
  if (!text || toolNames.length === 0) return null;
  const allowed = new Set(toolNames);
  const raw: RawCall[] = [];
  let remaining = text;

  const strip = (re: RegExp, extract: (m: RegExpMatchArray) => unknown): void => {
    remaining = remaining.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpMatchArray;
      const value = extract(m);
      const before = raw.length;
      if (value !== undefined && collect(value, raw)) return "";
      raw.length = before;
      return m[0];
    });
  };

  strip(/<tool_call>\s*([^]*?)\s*<\/tool_call>/g, (m) => parseJsonLoose(m[1]!));
  strip(/<function=([\w.\-]+)>\s*([^]*?)\s*<\/function>/g, (m) => {
    const args = parseJsonLoose(m[2]!);
    return args && typeof args === "object" ? { name: m[1], arguments: args } : undefined;
  });
  strip(/\[TOOL_CALLS\]\s*(\[[^]*\])/g, (m) => parseJsonLoose(m[1]!));
  strip(/```(?:json|tool_call|tool)?\s*\n([^]*?)\n```/g, (m) => parseJsonLoose(m[1]!));

  if (raw.length === 0) {
    const whole = parseJsonLoose(text);
    if (whole === undefined || !collect(whole, raw)) return null;
    remaining = "";
  }

  if (raw.length === 0 || raw.some((c) => !allowed.has(c.name))) return null;

  const calls: ToolCall[] = [];
  for (const [i, c] of raw.entries()) {
    let args = c.args;
    if (typeof args === "string") {
      const parsed = parseJsonLoose(args);
      if (parsed === undefined) return null;
      args = parsed;
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) return null;
    calls.push({ id: `call_rescued_${Date.now().toString(36)}_${i}`, name: c.name, arguments: JSON.stringify(args) });
  }
  return { calls, text: remaining.trim() };
}
