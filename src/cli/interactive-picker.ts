import { createInterface } from "node:readline";
import { ANSI } from "./renderer.ts";

export interface PickerItem<T> {
  label: string;
  detail?: string;
  searchText: string;
  value: T;
}

export interface PickerResult<T> {
  item: PickerItem<T>;
  action: "select" | "favorite" | "compaction" | "refresh";
}

function fuzzyMatch(query: string, target: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (t.includes(q)) return true;
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++;
  }
  return qi === q.length;
}

/**
 * Interactive fuzzy-searchable picker using raw stdin mode (with clean numbered fallback if not a TTY).
 */
export async function runFuzzyPicker<T>(options: {
  title: string;
  hint?: string;
  items: PickerItem<T>[];
  enableModelActions?: boolean;
}): Promise<PickerResult<T> | null> {
  const { title, hint, items, enableModelActions } = options;

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    // Non-TTY fallback
    console.log(`\n${title}`);
    items.slice(0, 20).forEach((item, idx) => {
      console.log(`  [${idx + 1}] ${item.label} ${item.detail ?? ""}`);
    });
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>((res) => rl.question("Select number (or empty to cancel): ", res));
    rl.close();
    const num = Number(answer.trim());
    if (num >= 1 && num <= items.length) {
      return { item: items[num - 1]!, action: "select" };
    }
    return null;
  }

  return new Promise((resolve) => {
    let query = "";
    let selectedIdx = 0;
    const maxVisible = 14;

    const getFiltered = () => items.filter((it) => fuzzyMatch(query, it.searchText));

    const render = () => {
      const filtered = getFiltered();
      if (selectedIdx >= filtered.length) selectedIdx = Math.max(0, filtered.length - 1);

      // Clear screen region
      process.stdout.write("\x1b[2J\x1b[H");
      console.log(`${ANSI.bold}${ANSI.cyan}${title}${ANSI.reset}`);
      console.log(
        `${ANSI.dim}${hint ?? "Type to filter · ↑/↓ navigate · Enter select · Esc cancel"}${ANSI.reset}`
      );
      console.log(`${ANSI.yellow}Search:${ANSI.reset} ${query}${ANSI.dim}▌${ANSI.reset}\n`);

      if (filtered.length === 0) {
        console.log(`  ${ANSI.dim}(no matching items)${ANSI.reset}`);
        return;
      }

      const start = Math.max(0, selectedIdx - Math.floor(maxVisible / 2));
      const slice = filtered.slice(start, start + maxVisible);

      slice.forEach((it, i) => {
        const absIdx = start + i;
        const active = absIdx === selectedIdx;
        const prefix = active ? `${ANSI.cyan}❯${ANSI.reset}` : " ";
        const label = active ? `${ANSI.bold}${ANSI.cyan}${it.label}${ANSI.reset}` : it.label;
        const detail = it.detail ? ` ${ANSI.dim}${it.detail}${ANSI.reset}` : "";
        console.log(`${prefix} ${label}${detail}`);
      });

      if (filtered.length > maxVisible) {
        console.log(`\n${ANSI.dim}Showing ${start + 1}-${start + slice.length} of ${filtered.length}${ANSI.reset}`);
      }
    };

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("data", onData);
      process.stdout.write("\x1b[2J\x1b[H");
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString("utf8");
      const filtered = getFiltered();

      // Ctrl+C or Escape
      if (key === "\x03" || key === "\x1b") {
        cleanup();
        resolve(null);
        return;
      }
      // Up arrow
      if (key === "\x1b[A") {
        selectedIdx = Math.max(0, selectedIdx - 1);
        render();
        return;
      }
      // Down arrow
      if (key === "\x1b[B") {
        selectedIdx = Math.min(Math.max(0, filtered.length - 1), selectedIdx + 1);
        render();
        return;
      }
      // Enter
      if (key === "\r" || key === "\n") {
        const picked = filtered[selectedIdx];
        cleanup();
        resolve(picked ? { item: picked, action: "select" } : null);
        return;
      }
      // Backspace
      if (key === "\x7f" || key === "\b") {
        query = query.slice(0, -1);
        selectedIdx = 0;
        render();
        return;
      }
      // Special shortcuts when query is empty for /model
      if (enableModelActions && query.length === 0 && filtered[selectedIdx]) {
        if (key === "f") {
          const picked = filtered[selectedIdx]!;
          cleanup();
          resolve({ item: picked, action: "favorite" });
          return;
        }
        if (key === "c") {
          const picked = filtered[selectedIdx]!;
          cleanup();
          resolve({ item: picked, action: "compaction" });
          return;
        }
        if (key === "r") {
          const picked = filtered[selectedIdx]!;
          cleanup();
          resolve({ item: picked, action: "refresh" });
          return;
        }
      }
      // Printable characters
      if (key.length === 1 && key >= " " && key <= "~") {
        query += key;
        selectedIdx = 0;
        render();
      }
    };

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onData);
    render();
  });
}

export async function askLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}
