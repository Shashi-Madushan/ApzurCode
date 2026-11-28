const COMMENT_MARKERS = /^(?:\/\/+|#+|\/\*+|\*+|<!--|--|;+)\s*/;
const START_PHRASES = /^(?:rest of|the rest of|unchanged|existing code|existing implementation|remaining code|previous code|same as (?:before|above))/i;
const KEYWORDS = /\b(?:rest|unchanged|existing|remaining|previous|same as|omitted|elided|implementation|code)\b/i;
const CODE_CHARS = /[;{}=<>"`]/;

function isPlaceholderLine(raw: string): boolean {
  let text = raw.trim().replace(/(?:\*\/|-->)\s*$/, "").trim();
  if (!text || text.length > 90) return false;
  text = text.replace(COMMENT_MARKERS, "").replace(/^\(\s*/, "").replace(/\s*\)$/, "").trim();
  if (!text || CODE_CHARS.test(text)) return false;
  if (!/\.{3}|…/.test(text) || !KEYWORDS.test(text)) return false;
  return /^(?:\.{3}|…)/.test(text) || START_PHRASES.test(text);
}

export function findPlaceholders(text: string): string[] {
  return text.split(/\r?\n/).filter(isPlaceholderLine).map((l) => l.trim());
}

export function introducedPlaceholders(before: string, after: string): string[] {
  const known = new Map<string, number>();
  for (const line of findPlaceholders(before)) known.set(line, (known.get(line) ?? 0) + 1);
  const out: string[] = [];
  for (const line of findPlaceholders(after)) {
    const left = known.get(line) ?? 0;
    if (left > 0) known.set(line, left - 1);
    else out.push(line);
  }
  return out;
}

export function placeholderError(found: string[]): string {
  return `Error: the new content contains a placeholder (${found[0]}) that would be written literally into the file. Write the complete code instead, or use edit_file to change only the lines that need changing.`;
}
