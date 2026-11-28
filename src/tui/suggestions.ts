import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createIgnoreMatcher } from "../config/ignore.ts";
import { DEFAULT_LIMITS } from "../config/limits.ts";

export interface SuggestionItem {
  kind: "command" | "subcommand" | "file" | "dir";
  label: string;
  description: string;
  insertText: string;
  replaceStart: number;
  replaceEnd: number;
  hasSubcommands?: boolean;
}

export interface SlashCommandSpec {
  name: string;
  description: string;
  subcommands?: Array<{ name: string; description: string }>;
}

export const SLASH_COMMANDS: SlashCommandSpec[] = [
  { name: "/model", description: "Open fuzzy model selector (primary, compaction, favorites, refresh)" },
  {
    name: "/providers",
    description: "Providers, API keys and the fallback chain (also /provider)",
    subcommands: [
      { name: "manage", description: "Open the provider panel (same as /providers alone)" },
      { name: "add", description: "Add a preset or custom OpenAI-compatible provider" },
      { name: "list", description: "Print configured providers and API key status" },
      { name: "test", description: "Discover models and test the connection: test [id]" },
      { name: "remove", description: "Remove a provider: remove <id>" },
    ],
  },
  {
    name: "/router",
    description: "Show routing status, manage model pools, probe tool support",
    subcommands: [
      { name: "status", description: "Show every route, its quota and cooldown" },
      { name: "pools", description: "List the auto pools" },
      { name: "pool", description: "Set a pool: pool <name> <provider/model>... or pool <name> clear" },
      { name: "probe", description: "Check which models can call tools" },
      { name: "reset", description: "Clear all route cooldowns" },
    ],
  },
  {
    name: "/mode",
    description: "Switch permission mode (or press Shift+Tab)",
    subcommands: [
      { name: "plan", description: "Read-only exploration; blocks edits and shell mutations" },
      { name: "manual", description: "Prompt before every file edit and shell command" },
      { name: "accept-edits", description: "Auto-approve workspace edits; prompt for bash" },
      { name: "auto", description: "Auto-approve edits and safe read-only shell commands" },
    ],
  },
  { name: "/compact", description: "Run structured context compaction now (optional focus text)" },
  { name: "/context", description: "Show live token budget & context window breakdown" },
  { name: "/tree", description: "Browse & switch branches in the JSONL session tree" },
  { name: "/fork", description: "Fork the current session branch into a new session" },
  { name: "/resume", description: "Resume or delete saved sessions (also /sessions)" },
  { name: "/agents", description: "List subagent profiles and custom commands" },
  { name: "/aidlc", description: "Run the AI-DLC workflow: /aidlc <request> or /aidlc resume" },
  { name: "/rewind", description: "Undo the file changes of the last turn" },
  { name: "/memory", description: "Inspect loaded AGENTS.md and MEMORY.md" },
  { name: "/init", description: "Create a starter AGENTS.md in the current directory" },
  { name: "/clear", description: "Start a fresh conversation session" },
  { name: "/help", description: "Show keyboard shortcuts and command reference" },
  { name: "/exit", description: "Exit Apzur Code" },
];

export const BUILTIN_SLASH_NAMES = new Set([...SLASH_COMMANDS.map((c) => c.name), "/sessions", "/provider", "/quit"]);

export interface IndexedPath {
  relPath: string;
  isDir: boolean;
  sizeBytes?: number;
}

export class WorkspacePathIndex {
  private cachedCwd = "";
  private cachedAt = 0;
  private entries: IndexedPath[] = [];
  private readonly ttlMs = DEFAULT_LIMITS.tui.pathIndexTtlMs;
  private readonly maxEntries = DEFAULT_LIMITS.tui.pathIndexMaxEntries;

  getEntries(cwd: string, force = false): IndexedPath[] {
    const now = Date.now();
    if (!force && this.cachedCwd === cwd && now - this.cachedAt < this.ttlMs) {
      return this.entries;
    }

    const isIgnored = createIgnoreMatcher(cwd);
    const found: IndexedPath[] = [];
    const queue: string[] = [cwd];

    while (queue.length > 0 && found.length < this.maxEntries) {
      const dir = queue.shift()!;
      let items;
      try {
        items = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const item of items) {
        const full = join(dir, item.name);
        const rel = relative(cwd, full).replace(/\\/g, "/");
        if (isIgnored(rel, item.isDirectory())) continue;
        if (item.isDirectory()) {
          found.push({ relPath: `${rel}/`, isDir: true });
          queue.push(full);
        } else if (item.isFile()) {
          let sizeBytes: number | undefined;
          try {
            sizeBytes = statSync(full).size;
          } catch {
            // ignore
          }
          found.push({ relPath: rel, isDir: false, sizeBytes });
        }
        if (found.length >= this.maxEntries) break;
      }
    }

    this.cachedCwd = cwd;
    this.cachedAt = now;
    this.entries = found;
    return found;
  }
}

function fuzzyScore(query: string, target: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (t === q) return 1000;
  if (t.startsWith(q)) return 600 - (t.length - q.length);
  const idx = t.indexOf(q);
  if (idx !== -1) return 350 - idx * 2 - (t.length - q.length) * 0.2;

  let qi = 0;
  let consecutive = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      consecutive++;
      score += 10 + consecutive * 4;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : -1;
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

/**
 * Computes PWD-aware suggestions for:
 * 1. `@file` / `@folder` mentions anywhere in the input at cursorPos (filtered by .gitignore)
 * 2. `/` slash commands & subcommands at the start of the input
 */
export function getSuggestionsForInput(
  input: string,
  cursorPos: number,
  cwd: string,
  index: WorkspacePathIndex,
  limit = DEFAULT_LIMITS.tui.maxSuggestions,
  customCommands: SlashCommandSpec[] = []
): SuggestionItem[] {
  const beforeCursor = input.slice(0, cursorPos);

  // 1. Check for @mention token immediately before cursor
  const mentionMatch = beforeCursor.match(/(?:^|\s)(@([^\s]*))$/);
  if (mentionMatch) {
    const fullToken = mentionMatch[1]!;
    const query = mentionMatch[2] ?? "";
    const replaceStart = cursorPos - fullToken.length;
    const entries = index.getEntries(cwd);

    return entries
      .map((entry) => ({ entry, score: fuzzyScore(query, entry.relPath) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.entry.isDir !== b.entry.isDir) return a.entry.isDir ? -1 : 1;
        return a.entry.relPath.localeCompare(b.entry.relPath);
      })
      .slice(0, limit)
      .map(({ entry }) => ({
        kind: entry.isDir ? "dir" : "file",
        label: `@${entry.relPath}`,
        description: entry.isDir ? "folder" : formatBytes(entry.sizeBytes),
        insertText: entry.isDir ? `@${entry.relPath}` : `@${entry.relPath} `,
        replaceStart,
        replaceEnd: cursorPos,
      }));
  }

  // 2. Check for slash command at start of input
  if (beforeCursor.startsWith("/")) {
    const parts = beforeCursor.split(/\s+/);
    if (parts.length === 1) {
      const cmdQuery = parts[0]!;
      const extra = customCommands.filter((c) => !BUILTIN_SLASH_NAMES.has(c.name));
      return [...SLASH_COMMANDS, ...extra].map((cmd) => ({ cmd, score: fuzzyScore(cmdQuery, cmd.name) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map(({ cmd }) => ({
          kind: "command",
          label: cmd.name,
          description: cmd.description,
          insertText: cmd.subcommands ? `${cmd.name} ` : cmd.name,
          replaceStart: 0,
          replaceEnd: cursorPos,
          hasSubcommands: Boolean(cmd.subcommands),
        }));
    }

    const baseCmd = SLASH_COMMANDS.find((c) => c.name === parts[0]);
    if (baseCmd?.subcommands && parts.length === 2) {
      const subQuery = parts[1] ?? "";
      const replaceStart = beforeCursor.length - subQuery.length;
      return baseCmd.subcommands
        .map((sub) => ({ sub, score: fuzzyScore(subQuery, sub.name) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ sub }) => ({
          kind: "subcommand",
          label: `${baseCmd.name} ${sub.name}`,
          description: sub.description,
          insertText: sub.name,
          replaceStart,
          replaceEnd: cursorPos,
        }));
    }
  }

  return [];
}

/**
 * Expands `@path` mentions in a submitted user prompt by attaching bounded file contents
 * or .gitignore-filtered directory listings from the active PWD.
 */
export function expandFileMentions(
  prompt: string,
  cwd: string
): { expandedPrompt: string; attachedPaths: string[]; readFiles: Array<{ path: string; content: string }> } {
  const readFiles: Array<{ path: string; content: string }> = [];
  const regex = /(?:^|\s)@([^\s]+)/g;
  const attachedPaths: string[] = [];
  const blocks: string[] = [];
  const seen = new Set<string>();
  const isIgnored = createIgnoreMatcher(cwd);

  let match: RegExpExecArray | null;
  while ((match = regex.exec(prompt)) !== null) {
    const rel = match[1]!.replace(/[.,;:!?)]+$/, "");
    if (!rel || seen.has(rel)) continue;
    const full = resolve(cwd, rel);
    if (!existsSync(full)) continue;
    seen.add(rel);

    try {
      const st = statSync(full);
      if (st.isDirectory()) {
        const list = readdirSync(full, { withFileTypes: true })
          .filter((e) => !isIgnored(join(rel, e.name), e.isDirectory()))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .slice(0, DEFAULT_LIMITS.tui.mentionMaxDirEntries);
        blocks.push(`<mentioned_directory path="${rel}">\n${list.join("\n")}\n</mentioned_directory>`);
        attachedPaths.push(rel);
      } else if (st.isFile()) {
        const buf = readFileSync(full);
        if (buf.subarray(0, 1024).includes(0)) continue;
        const text = buf.toString("utf8");
        const maxChars = DEFAULT_LIMITS.tui.mentionMaxFileChars;
        const clipped =
          text.length > maxChars
            ? `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars; use read_file for full file]`
            : text;
        if (text.length <= maxChars) readFiles.push({ path: full, content: text });
        blocks.push(`<mentioned_file path="${rel}">\n${clipped}\n</mentioned_file>`);
        attachedPaths.push(rel);
      }
    } catch {
      // ignore unreadable paths
    }
  }

  if (blocks.length === 0) {
    return { expandedPrompt: prompt, attachedPaths: [], readFiles };
  }

  return {
    expandedPrompt: `${prompt}\n\n${blocks.join("\n\n")}`,
    attachedPaths,
    readFiles,
  };
}
