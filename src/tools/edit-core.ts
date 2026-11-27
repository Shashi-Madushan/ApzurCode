export type EditOutcome = { ok: true; text: string; note?: string } | { ok: false; error: string };

const lead = (line: string): string => /^[ \t]*/.exec(line)![0];

function lineNumbersOf(content: string, needle: string, limit = 6): number[] {
  const out: number[] = [];
  let from = 0;
  while (out.length < limit) {
    const at = content.indexOf(needle, from);
    if (at < 0) break;
    out.push(content.slice(0, at).split("\n").length);
    from = at + Math.max(1, needle.length);
  }
  return out;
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
  if (hits.length !== 1) {
    return { ok: false, error: "old_string was not found. Re-read the file with read_file to verify its exact content." };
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
  const count = content.split(oldStr).length - 1;
  if (count === 1) return { ok: true, text: content.replace(oldStr, () => newStr) };
  if (count > 1) {
    if (!replaceAll) {
      return { ok: false, error: `old_string matched ${count} times (lines ${lineNumbersOf(content, oldStr).join(", ")}${count > 6 ? ", ..." : ""}). Add surrounding context to make it unique, or set replace_all: true.` };
    }
    return { ok: true, text: content.split(oldStr).join(newStr) };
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
