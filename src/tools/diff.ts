type Op = { kind: " " | "-" | "+"; text: string; oldNo: number; newNo: number };

const CONTEXT = 2;
const MAX_EDIT_DISTANCE = 1000;
const MAX_SHOWN_CHANGES = 120;

function myers(a: string[], b: string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + off]! < v[k + 1 + off]!) ? v[k + 1 + off]! : v[k - 1 + off]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + off] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return null;

  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const vd = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && vd[k - 1 + off]! < vd[k + 1 + off]!) ? k + 1 : k - 1;
    const prevX = vd[prevK + off]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: " ", text: a[x - 1]!, oldNo: x, newNo: y });
      x--;
      y--;
    }
    if (x === prevX) ops.push({ kind: "+", text: b[y - 1]!, oldNo: x, newNo: y });
    else ops.push({ kind: "-", text: a[x - 1]!, oldNo: x, newNo: y });
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ kind: " ", text: a[x - 1]!, oldNo: x, newNo: y });
    x--;
    y--;
  }
  return ops.reverse();
}

function blockOps(a: string[], b: string[], aStart: number, bStart: number): Op[] {
  const inner = myers(a, b);
  if (inner) return inner.map((o) => ({ ...o, oldNo: o.oldNo + aStart, newNo: o.newNo + bStart }));
  return [
    ...a.map((text, i) => ({ kind: "-" as const, text, oldNo: aStart + i + 1, newNo: bStart })),
    ...b.map((text, i) => ({ kind: "+" as const, text, oldNo: aStart + a.length, newNo: bStart + i + 1 })),
  ];
}

export function buildDiff(filePath: string, oldText: string, newText: string): string {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ kind: " ", text: a[i]!, oldNo: i + 1, newNo: i + 1 });
  ops.push(...blockOps(a.slice(start, endA), b.slice(start, endB), start, start));
  for (let i = 0; i < a.length - endA; i++) ops.push({ kind: " ", text: a[endA + i]!, oldNo: endA + i + 1, newNo: endB + i + 1 });

  const out = [`--- a/${filePath}`, `+++ b/${filePath}`];
  const changed = ops.map((o, i) => (o.kind === " " ? -1 : i)).filter((i) => i >= 0);
  if (changed.length === 0) return out.join("\n");

  const hunks: Array<[number, number]> = [];
  for (const idx of changed) {
    const from = Math.max(0, idx - CONTEXT);
    const to = Math.min(ops.length - 1, idx + CONTEXT);
    const last = hunks[hunks.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else hunks.push([from, to]);
  }

  let shown = 0;
  let hidden = 0;
  for (const [from, to] of hunks) {
    const slice = ops.slice(from, to + 1);
    if (shown >= MAX_SHOWN_CHANGES) {
      hidden += slice.filter((o) => o.kind !== " ").length;
      continue;
    }
    const oldLen = slice.filter((o) => o.kind !== "+").length;
    const newLen = slice.filter((o) => o.kind !== "-").length;
    const oldStart = (slice.find((o) => o.kind !== "+") ?? slice[0]!).oldNo;
    const newStart = (slice.find((o) => o.kind !== "-") ?? slice[0]!).newNo;
    out.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`);
    for (const o of slice) {
      if (shown >= MAX_SHOWN_CHANGES && o.kind !== " ") {
        hidden++;
        continue;
      }
      if (o.kind !== " ") shown++;
      out.push(`${o.kind}${o.text}`);
    }
  }
  if (hidden > 0) out.push(`... [diff truncated: ${hidden} more changed line(s) not shown]`);
  return out.join("\n");
}
