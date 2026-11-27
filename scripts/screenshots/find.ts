import { readFileSync } from "node:fs";
import { emulate } from "./render.ts";

const [file, cols, rows, needle] = process.argv.slice(2);
const grid = emulate(readFileSync(file!, "utf8"), Number(cols), Number(rows));
for (let y = grid.length - 1; y >= 0; y--) {
  const text = grid[y]!.map((c) => c.ch).join("");
  const x = text.indexOf(needle!);
  if (x >= 0) {
    console.log(`${x + 1} ${y + 1}`);
    process.exit(0);
  }
}
process.exit(1);
