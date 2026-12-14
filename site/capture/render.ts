// Turns saved terminal output into SVG. Blocks and box lines are drawn as shapes so they join up in any font.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emulate } from "../../scripts/screenshots/render.ts";

const [rawDir, outDir] = process.argv.slice(2) as [string, string];
const FG = "#d6deeb";
const BG = "#0c1626";
const CW = 8.4;
const CH = 19;
const PAD = 16;

// The start screen and the full task keep the app header. Other shots are cropped to the part they explain.
const KEEP_HEADER = new Set(["welcome", "edit"]);
const PANEL_ONLY = new Set(["mentions", "slash", "models", "providers", "provider-key"]);

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const n = (v: number) => String(Math.round(v * 100) / 100);

function shape(ch: string, x: number, y: number, fg: string): string | null {
  const mx = x + CW / 2;
  const my = y + CH / 2;
  const right = x + CW;
  const bottom = y + CH;
  const rect = (rx: number, ry: number, w: number, h: number) => `<rect x="${n(rx)}" y="${n(ry)}" width="${n(w + 0.3)}" height="${n(h)}" fill="${fg}"/>`;
  const line = (d: string, w = 1.2) => `<path d="${d}" fill="none" stroke="${fg}" stroke-width="${w}"/>`;
  switch (ch) {
    case "█": return rect(x, y, CW, CH);
    case "▀": return rect(x, y, CW, CH / 2);
    case "▄": return rect(x, my, CW, CH / 2);
    case "▌": return rect(x, y + 2, CW / 2, CH - 4);
    case "─": return line(`M${n(x)} ${n(my)}H${n(right)}`);
    case "━": return line(`M${n(x)} ${n(my)}H${n(right)}`, 2.6);
    case "│": return line(`M${n(mx)} ${n(y)}V${n(bottom)}`);
    case "╭": case "┌": return line(`M${n(right)} ${n(my)}Q${n(mx)} ${n(my)} ${n(mx)} ${n(bottom)}`);
    case "╮": case "┐": return line(`M${n(x)} ${n(my)}Q${n(mx)} ${n(my)} ${n(mx)} ${n(bottom)}`);
    case "╰": case "└": return line(`M${n(right)} ${n(my)}Q${n(mx)} ${n(my)} ${n(mx)} ${n(y)}`);
    case "╯": case "┘": return line(`M${n(x)} ${n(my)}Q${n(mx)} ${n(my)} ${n(mx)} ${n(y)}`);
    default: return null;
  }
}

for (const file of readdirSync(rawDir).filter((f) => f.endsWith(".ansi"))) {
  const name = file.replace(/\.ansi$/, "");
  const [cols, rows] = readFileSync(join(rawDir, `${name}.size`), "utf8").split(" ").map(Number) as [number, number];
  const screen = emulate(readFileSync(join(rawDir, file), "utf8"), cols, rows);
  const scene = name.replace(/-(wide|mid|small)$/, "");
  const panelTop = screen.findIndex((row) => row.some((c) => c.ch === "╭"));
  const top = KEEP_HEADER.has(scene) ? 0 : PANEL_ONLY.has(scene) ? Math.max(0, panelTop) : cols < 74 ? 3 : 7;
  const grid = screen.slice(top);
  const w = Math.round(cols * CW + PAD * 2);
  const h = Math.round(grid.length * CH + PAD * 2);
  const boxes: string[] = [];
  const shapes: string[] = [];
  const texts: string[] = [];
  grid.forEach((row, r) => {
    const y = PAD + r * CH;
    for (let c = 0; c < cols; ) {
      const bg = row[c]!.bg;
      let e = c;
      while (e < cols && row[e]!.bg === bg) e++;
      if (bg) boxes.push(`<rect x="${n(PAD + c * CW)}" y="${y}" width="${n((e - c) * CW + 0.3)}" height="${CH + 0.3}" fill="${bg}"/>`);
      c = e;
    }
    for (let c = 0; c < cols; ) {
      const a = row[c]!;
      const x = PAD + c * CW;
      const fg = a.fg ?? FG;
      const drawn = shape(a.ch, x, y, fg);
      if (a.ch === "─" || a.ch === "━") {
        let e = c;
        while (e < cols && row[e]!.ch === a.ch && row[e]!.fg === a.fg) e++;
        shapes.push(`<path d="M${n(x)} ${n(y + CH / 2)}H${n(PAD + e * CW)}" stroke="${fg}" stroke-width="${a.ch === "━" ? 2.6 : 1.2}"${a.dim ? ' opacity=".6"' : ""}/>`);
        c = e;
        continue;
      }
      if (drawn) {
        shapes.push(drawn);
        c++;
        continue;
      }
      if (a.ch === " ") {
        c++;
        continue;
      }
      let e = c;
      let text = "";
      while (e < cols) {
        const b = row[e]!;
        if (b.fg !== a.fg || b.bold !== a.bold || b.dim !== a.dim || b.italic !== a.italic || shape(b.ch, 0, 0, "")) break;
        if (b.ch === " " && row[e + 1]?.ch === " ") break;
        text += b.ch;
        e++;
      }
      const t = text.trimEnd();
      texts.push(
        `<text x="${n(x)}" y="${n(y + 14)}" fill="${fg}" textLength="${n(Array.from(t).length * CW)}"${a.bold ? ' font-weight="700"' : ""}${a.dim ? ' opacity=".65"' : ""}${a.italic ? ' font-style="italic"' : ""}>${esc(t)}</text>`
      );
      c = Math.max(e, c + 1);
    }
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${BG}"/>${boxes.join("")}${shapes.join("")}<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,'DejaVu Sans Mono',monospace" font-size="14" xml:space="preserve">${texts.join("")}</g></svg>\n`;
  writeFileSync(join(outDir, `${name}.svg`), svg);
}
