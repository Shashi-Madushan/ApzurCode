import { readFileSync, writeFileSync } from "node:fs";

interface Cell {
  ch: string;
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
}

const BASIC = ["#1b1f2a", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#d6deeb"];
const BRIGHT = ["#5c6370", "#ff7b86", "#b5e890", "#ffd68a", "#7ec0ff", "#e08bf5", "#6fd3df", "#ffffff"];
const DEFAULT_FG = "#d6deeb";
const DEFAULT_BG = "#0f1218";

function xterm256(n: number): string {
  if (n < 8) return BASIC[n]!;
  if (n < 16) return BRIGHT[n - 8]!;
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const i = n - 16;
  const lvl = (x: number) => (x === 0 ? 0 : 55 + x * 40);
  return `rgb(${lvl(Math.floor(i / 36))},${lvl(Math.floor(i / 6) % 6)},${lvl(i % 6)})`;
}

export function emulate(data: string, cols: number, rows: number): Cell[][] {
  const blank = (): Cell => ({ ch: " ", fg: null, bg: null, bold: false, dim: false, italic: false, underline: false });
  const grid: Cell[][] = Array.from({ length: rows }, () => Array.from({ length: cols }, blank));
  let r = 0;
  let c = 0;
  let pen = blank();
  const reset = () => (pen = blank());

  const sgr = (params: number[]) => {
    if (params.length === 0) params = [0];
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      if (p === 0) reset();
      else if (p === 1) pen.bold = true;
      else if (p === 2) pen.dim = true;
      else if (p === 3) pen.italic = true;
      else if (p === 4) pen.underline = true;
      else if (p === 7) {
        const f = pen.fg;
        pen.fg = pen.bg ?? DEFAULT_BG;
        pen.bg = f ?? DEFAULT_FG;
      } else if (p === 22) (pen.bold = false), (pen.dim = false);
      else if (p === 23) pen.italic = false;
      else if (p === 24) pen.underline = false;
      else if (p === 27 || p === 39) pen.fg = null;
      else if (p === 49) pen.bg = null;
      else if (p >= 30 && p <= 37) pen.fg = BASIC[p - 30]!;
      else if (p >= 90 && p <= 97) pen.fg = BRIGHT[p - 90]!;
      else if (p >= 40 && p <= 47) pen.bg = BASIC[p - 40]!;
      else if (p >= 100 && p <= 107) pen.bg = BRIGHT[p - 100]!;
      else if (p === 38 || p === 48) {
        const target = p === 38 ? "fg" : "bg";
        if (params[i + 1] === 2) {
          pen[target] = `rgb(${params[i + 2]},${params[i + 3]},${params[i + 4]})`;
          i += 4;
        } else if (params[i + 1] === 5) {
          pen[target] = xterm256(params[i + 2]!);
          i += 2;
        }
      }
    }
  };

  const chars = Array.from(data);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "\x1b") {
      const next = chars[i + 1];
      if (next === "[") {
        let j = i + 2;
        let body = "";
        while (j < chars.length && !/[@-~]/.test(chars[j]!)) body += chars[j++];
        const final = chars[j]!;
        i = j;
        if (body.startsWith("?")) continue;
        const nums = body.split(";").map((x) => (x === "" ? 0 : Number(x)));
        if (final === "m") sgr(nums);
        else if (final === "H" || final === "f") {
          r = Math.min(rows - 1, Math.max(0, (nums[0] || 1) - 1));
          c = Math.min(cols - 1, Math.max(0, (nums[1] || 1) - 1));
        } else if (final === "K") {
          const mode = nums[0] ?? 0;
          const from = mode === 0 ? c : 0;
          const to = mode === 1 ? c + 1 : cols;
          for (let x = from; x < to; x++) grid[r]![x] = { ...blank(), bg: pen.bg };
        } else if (final === "J") {
          for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) grid[y]![x] = blank();
        } else if (final === "A") r = Math.max(0, r - (nums[0] || 1));
        else if (final === "B") r = Math.min(rows - 1, r + (nums[0] || 1));
        else if (final === "C") c = Math.min(cols - 1, c + (nums[0] || 1));
        else if (final === "D") c = Math.max(0, c - (nums[0] || 1));
        else if (final === "G") c = Math.min(cols - 1, Math.max(0, (nums[0] || 1) - 1));
      } else if (next === "]") {
        let j = i + 2;
        while (j < chars.length && chars[j] !== "\x07" && !(chars[j] === "\x1b" && chars[j + 1] === "\\")) j++;
        i = chars[j] === "\x07" ? j : j + 1;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "\r") c = 0;
    else if (ch === "\n") r = Math.min(rows - 1, r + 1);
    else if (ch === "\b") c = Math.max(0, c - 1);
    else if (ch >= " ") {
      if (c < cols) grid[r]![c] = { ...pen, ch };
      c++;
    }
  }
  return grid;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function toSvg(grid: Cell[][], title: string): string {
  const rows = grid.length;
  const cols = grid[0]!.length;
  const cw = 8.4;
  const ch = 18;
  const pad = 18;
  const top = 40;
  const w = Math.round(cols * cw + pad * 2);
  const h = Math.round(rows * ch + top + pad);
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">`);
  out.push(`<rect width="${w}" height="${h}" rx="10" fill="${DEFAULT_BG}" stroke="#2a3140"/>`);
  out.push(`<circle cx="22" cy="20" r="6" fill="#ff5f57"/><circle cx="42" cy="20" r="6" fill="#febc2e"/><circle cx="62" cy="20" r="6" fill="#28c840"/>`);
  out.push(`<text x="${w / 2}" y="24" fill="#6b7686" font-family="ui-monospace,Menlo,Consolas,monospace" font-size="12" text-anchor="middle">${esc(title)}</text>`);
  out.push(`<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,'DejaVu Sans Mono',monospace" font-size="14">`);
  for (let y = 0; y < rows; y++) {
    const row = grid[y]!;
    let x = 0;
    while (x < cols) {
      const bg = row[x]!.bg;
      let e = x;
      while (e < cols && row[e]!.bg === bg) e++;
      if (bg) out.push(`<rect x="${(pad + x * cw).toFixed(1)}" y="${top + y * ch}" width="${((e - x) * cw + 0.6).toFixed(1)}" height="${ch}" fill="${bg}"/>`);
      x = e;
    }
  }
  for (let y = 0; y < rows; y++) {
    const row = grid[y]!;
    let x = 0;
    while (x < cols) {
      const a = row[x]!;
      if (a.ch === " ") {
        x++;
        continue;
      }
      let e = x;
      let text = "";
      while (e < cols) {
        const b = row[e]!;
        if (b.fg !== a.fg || b.bold !== a.bold || b.dim !== a.dim || b.italic !== a.italic || b.underline !== a.underline) break;
        text += b.ch;
        e++;
      }
      const trimmed = text.replace(/ +$/, "");
      if (trimmed) {
        const attrs = [
          `x="${(pad + x * cw).toFixed(1)}"`,
          `y="${top + y * ch + 13}"`,
          `fill="${a.fg ?? DEFAULT_FG}"`,
          `textLength="${(trimmed.length * cw).toFixed(1)}"`,
          `lengthAdjust="spacing"`,
          a.bold ? `font-weight="700"` : "",
          a.dim ? `opacity="0.6"` : "",
          a.italic ? `font-style="italic"` : "",
          a.underline ? `text-decoration="underline"` : "",
          `xml:space="preserve"`,
        ].filter(Boolean);
        out.push(`<text ${attrs.join(" ")}>${esc(trimmed)}</text>`);
      }
      x = e;
    }
  }
  out.push("</g></svg>");
  return out.join("\n");
}

if (import.meta.main) {
  const [input, output, cols, rows, title, crop] = process.argv.slice(2);
  let grid = emulate(readFileSync(input!, "utf8"), Number(cols), Number(rows));
  if (crop) {
    const [keepRows, keepCols] = crop.split("x").map(Number) as [number, number];
    grid = grid.slice(0, keepRows).map((row) => row.slice(0, keepCols));
  }
  writeFileSync(output!, toSvg(grid, title ?? "Apzur Code"));
  console.log(`wrote ${output}`);
}
