import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getGlobalAidlcDir, getProjectAidlcDir } from "../config/paths.ts";

export function loadOverride(root: string, name: string): string | null {
  for (const dir of [getProjectAidlcDir(root), getGlobalAidlcDir()]) {
    const file = join(dir, `${name}.md`);
    if (!existsSync(file)) continue;
    try {
      const text = readFileSync(file, "utf8").trim();
      if (text) return text;
    } catch {
      continue;
    }
  }
  return null;
}
