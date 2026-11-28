export type EditOutcome = { ok: true; text: string; note?: string } | { ok: false; error: string };

const lead = (line: string): string => /^[ \t]*/.exec(line)![0];

const FOLD: Record<string, string> = {};
for (const c of "\u2018\u2019\u201A\u201B") FOLD[c] = "'";
for (const c of "\u201C\u201D\u201E\u201F") FOLD[c] = '"';
for (const c of "\u2010\u2011\u2012\u2013\u2014\u2015\u2212") FOLD[c] = "-";
for (const c of "\u00A0\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u202F\u205F\u3000") FOLD[c] = " ";

export function foldTypography(text: string): string {
  let out = "";
  for (const c of text) out += FOLD[c] ?? c;
  return out;
}

function spansOf(haystack: string, needle: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let from = 0;
  while (needle.length > 0) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    out.push([at, at + needle.length]);
    from = at + needle.length;
  }
  return out;
}

function replaceSpans(content: string, spans: Array<[number, number]>, newStr: string, oldStr: string): string {
  let out = content;
  for (const [start, end] of [...spans].reverse()) {
    const wholeLine = newStr === "" && !oldStr.endsWith("\n") && (start === 0 || content[start - 1] === "\n") && content[end] === "\n";
    out = out.slice(0, start) + newStr + out.slice(wholeLine ? end + 1 : end);
  }
  return out;
}

function lineOf(content: string, offset: number): number {
  return content.slice(0, offset).split("\n").length;
}

export function preserveQuoteStyle(fileSpan: string, oldStr: string, newStr: string): string {
  const curlyDouble = /[\u201C\u201D]/.test(fileSpan) && !/[\u201C\u201D]/.test(oldStr);
  const curlySingle = /[\u2018\u2019]/.test(fileSpan) && !/[\u2018\u2019]/.test(oldStr);
  if (!curlyDouble && !curlySingle) return newStr;
  const chars = [...newStr];
  return chars
    .map((c, i) => {
      const prev = chars[i - 1];
      const opening = prev === undefined || /[\s([{]/.test(prev);
      if (c === '"' && curlyDouble) return opening ? "\u201C" : "\u201D";
      if (c === "'" && curlySingle) return opening ? "\u2018" : "\u2019";
      return c;
    })
    .join("");
}

function bigrams(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i++) out.set(text.slice(i, i + 2), (out.get(text.slice(i, i + 2)) ?? 0) + 1);
  return out;
}

function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const left = bigrams(a);
  let shared = 0;
  for (const [gram, count] of bigrams(b)) shared += Math.min(count, left.get(gram) ?? 0);
  return (2 * shared) / (a.length + b.length - 2);
}

export function closestLines(content: string, needle: string): string | null {
  const fileLines = content.split("\n");
  const want = (needle.endsWith("\n") ? needle.slice(0, -1) : needle).split("\n").map((l) => l.trim());
  if (fileLines.length > 20000 || want.length === 0 || want.length > fileLines.length) return null;
  let best = { score: 0, at: 0 };
  for (let i = 0; i + want.length <= fileLines.length; i++) {
    let total = 0;
    for (let j = 0; j < want.length; j++) total += similarity(fileLines[i + j]!.trim(), want[j]!);
    const score = total / want.length;
    if (score > best.score) best = { score, at: i };
  }
  if (best.score < 0.6) return null;
  const shown = fileLines.slice(best.at, best.at + Math.min(want.length, 12));
  return `The closest text in the file is at lines ${best.at + 1}-${best.at + want.length}:\n${shown.join("\n")}`;
}

function stripLineNumbers(text: string): string | null {
  const lines = text.split("\n");
  const body = lines.filter((l) => l.trim() !== "");
  if (body.length === 0 || !body.every((l) => /^\s*\d+ \| ?/.test(l))) return null;
  return lines.map((l) => l.replace(/^\s*\d+ \| ?/, "")).join("\n");
}

function findTrimmedBlock(fileLines: string[], needleLines: string[]): number[] {
  const wanted = needleLines.map((l) => l.trim());
  const hits: number[] = [];
  for (let i = 0; i + wanted.length <= fileLines.length; i++) {
    if (wanted.every((w, j) => fileLines[i + j]!.trim() === w)) hits.push(i);
  }
  return hits;
}

function adaptIndent(fileBlock: string[], needleBlock: string[], newLines: string[]): string[] | null {
  const pairs = needleBlock.map((n, i) => [n, fileBlock[i]!] as const).filter(([n]) => n.trim() !== "");
  if (pairs.length === 0) return newLines;
  const body = newLines.filter((l) => l.trim() !== "");
  if (pairs.every(([n, f]) => lead(n) === lead(f))) return newLines;

  const n0 = lead(pairs[0]![0]);
  const f0 = lead(pairs[0]![1]);
  const sameStyle = pairs.every(([n, f]) => lead(n).startsWith(n0) && lead(f) === f0 + lead(n).slice(n0.length));
  if (sameStyle) {
    if (!body.every((l) => lead(l).startsWith(n0) || lead(l).startsWith(f0))) return null;
    return newLines.map((l) => (l.trim() === "" || !lead(l).startsWith(n0) ? l : f0 + l.slice(n0.length)));
  }

  const tabsToSpaces = pairs.every(([n, f]) => /^\t*$/.test(lead(n)) && /^ *$/.test(lead(f)));
  const spacesToTabs = pairs.every(([n, f]) => /^ *$/.test(lead(n)) && /^\t*$/.test(lead(f)));
  if (tabsToSpaces) {
    const tabs = lead(pairs[0]![0]).length;
    const unit = tabs > 0 ? lead(pairs[0]![1]).length / tabs : 0;
    if (!Number.isInteger(unit) || unit <= 0) return null;
    if (!pairs.every(([n, f]) => lead(f).length === lead(n).length * unit)) return null;
    if (!body.every((l) => /^\t*$/.test(lead(l)) || /^ *$/.test(lead(l)))) return null;
    return newLines.map((l) => (l.trim() === "" || /^ *$/.test(lead(l)) ? l : " ".repeat(lead(l).length * unit) + l.slice(lead(l).length)));
  }
  if (spacesToTabs) {
    const tabs = lead(pairs[0]![1]).length;
    const unit = tabs > 0 ? lead(pairs[0]![0]).length / tabs : 0;
    if (!Number.isInteger(unit) || unit <= 0) return null;
    if (!pairs.every(([n, f]) => lead(n).length === lead(f).length * unit)) return null;
    if (!body.every((l) => /^\t*$/.test(lead(l)) || (/^ *$/.test(lead(l)) && lead(l).length % unit === 0))) return null;
    return newLines.map((l) => (l.trim() === "" || /^\t*$/.test(lead(l)) ? l : "\t".repeat(lead(l).length / unit) + l.slice(lead(l).length)));
  }
  return null;
}

function trimmedFallback(content: string, oldStr: string, newStr: string): EditOutcome {
  const fileLines = content.split("\n");
  const needle = oldStr.endsWith("\n") ? oldStr.slice(0, -1) : oldStr;
  const needleLines = needle.split("\n");
  const hits = findTrimmedBlock(fileLines, needleLines);
  if (hits.length > 1) {
    return { ok: false, error: `old_string matches ${hits.length} places ignoring indentation (lines ${hits.slice(0, 6).map((h) => h + 1).join(", ")}). Add surrounding context to make it unique.` };
  }
  if (hits.length === 0) {
    const near = closestLines(content, oldStr);
    return { ok: false, error: `old_string was not found.${near ? ` ${near}\nRetry with the exact text.` : " Re-read the file with read_file to verify its exact content."}` };
  }
  const at = hits[0]!;
  const block = fileLines.slice(at, at + needleLines.length);
  const replacement = newStr === "" ? [] : (newStr.endsWith("\n") ? newStr.slice(0, -1) : newStr).split("\n");
  const adapted = adaptIndent(block, needleLines, replacement);
  if (!adapted) {
    return {
      ok: false,
      error: `old_string matches lines ${at + 1}-${at + needleLines.length} except for indentation, and the indentation cannot be adjusted safely. The file has:\n${block.join("\n")}\nRetry with this exact text and matching indentation.`,
    };
  }
  const out = [...fileLines.slice(0, at), ...adapted, ...fileLines.slice(at + needleLines.length)];
  return { ok: true, text: out.join("\n"), note: "matched ignoring indentation; indentation adjusted to the file" };
}

export function applyEdit(content: string, oldStr: string, newStr: string, replaceAll: boolean): EditOutcome {
  const exact = spansOf(content, oldStr);
  if (exact.length === 1 || (exact.length > 1 && replaceAll)) return { ok: true, text: replaceSpans(content, exact, newStr, oldStr) };
  if (exact.length > 1) {
    return { ok: false, error: `old_string matched ${exact.length} times (lines ${exact.slice(0, 6).map(([at]) => lineOf(content, at)).join(", ")}${exact.length > 6 ? ", ..." : ""}). Add surrounding context to make it unique, or set replace_all: true.` };
  }

  const folded = spansOf(foldTypography(content), foldTypography(oldStr));
  if (folded.length === 1 || (folded.length > 1 && replaceAll)) {
    const style = preserveQuoteStyle(content.slice(folded[0]![0], folded[0]![1]), oldStr, newStr);
    return { ok: true, text: replaceSpans(content, folded, style, oldStr), note: "matched ignoring typographic quotes, dashes and special spaces" };
  }
  if (folded.length > 1) {
    return { ok: false, error: `old_string matched ${folded.length} times ignoring typographic quotes and dashes (lines ${folded.slice(0, 6).map(([at]) => lineOf(content, at)).join(", ")}). Add surrounding context to make it unique, or set replace_all: true.` };
  }

  const strippedOld = stripLineNumbers(oldStr);
  if (strippedOld !== null && strippedOld !== oldStr) {
    const strippedNew = stripLineNumbers(newStr) ?? newStr;
    const retry = applyEdit(content, strippedOld, strippedNew, replaceAll);
    if (retry.ok) return { ...retry, note: "removed the read_file line-number prefixes from old_string" };
    return retry;
  }
  return trimmedFallback(content, oldStr, newStr);
}
