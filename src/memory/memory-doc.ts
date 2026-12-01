/**
 * Pure functions for the agent-written memory files (project MEMORY.md, user USER.md).
 *
 * The file stays readable Markdown so people can read and edit it. The contract is:
 * a `- ` bullet under a `## Section` heading is an agent-written note; every other
 * line was written by a person and is never rewritten or evicted by the agent.
 */

export type MemoryBlock = { kind: "text"; lines: string[] } | { kind: "section"; title: string; lines: string[] };

export interface MemoryDoc {
  blocks: MemoryBlock[];
}

export type NoteMatch = "ok" | "ambiguous" | "not_found";

const HEADING = /^##\s+(.*?)\s*$/;
const BULLET = /^\s*-\s+/;
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export const NOTE_LIMITS = { sectionChars: 60, noteChars: 300, notesPerWrite: 8 } as const;

export function newMemoryDoc(title: string): MemoryDoc {
  return { blocks: [{ kind: "text", lines: [`# ${title}`, ""] }] };
}

export function parseMemoryDoc(text: string): MemoryDoc {
  const blocks: MemoryBlock[] = [];
  let current: MemoryBlock = { kind: "text", lines: [] };
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push(current);
      current = { kind: "section", title: heading[1]!, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  blocks.push(current);
  return { blocks };
}

export function serializeMemoryDoc(doc: MemoryDoc): string {
  const lines: string[] = [];
  for (const block of doc.blocks) {
    if (block.kind === "section") lines.push(`## ${block.title}`);
    lines.push(...block.lines);
  }
  return lines.join("\n");
}

export function sanitizeSectionTitle(raw: string): string {
  return raw.replace(/[\r\n#]+/g, " ").replace(/\s+/g, " ").trim().slice(0, NOTE_LIMITS.sectionChars);
}

export function sanitizeNotes(raw: string, maxNotes = NOTE_LIMITS.notesPerWrite): string[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.replace(CONTROL_CHARS, "").replace(/^[\s#>*-]+/, "").trim().slice(0, NOTE_LIMITS.noteChars))
    .filter(Boolean)
    .slice(0, maxNotes);
}

/** Whitespace- and case-insensitive identity of a note, used for de-duplication. */
function normalizeNote(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/[.。]+$/, "").toLowerCase();
}

function noteText(line: string): string | null {
  return BULLET.test(line) ? line.replace(BULLET, "").trim() : null;
}

function contentEnd(lines: string[]): number {
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  return end;
}

function findSection(doc: MemoryDoc, title: string): MemoryBlock | undefined {
  return doc.blocks.find((b) => b.kind === "section" && b.title.trim().toLowerCase() === title.trim().toLowerCase());
}

function ensureSection(doc: MemoryDoc, title: string): MemoryBlock & { kind: "section" } {
  const existing = findSection(doc, title);
  if (existing) return existing as MemoryBlock & { kind: "section" };
  const last = doc.blocks[doc.blocks.length - 1];
  if (last && last.lines.length > 0 && last.lines[last.lines.length - 1]!.trim() !== "") {
    doc.blocks.push({ kind: "text", lines: [""] });
  }
  const section: MemoryBlock = { kind: "section", title, lines: [] };
  doc.blocks.push(section);
  return section;
}

function findNote(lines: string[], find: string): { index: number } | Exclude<NoteMatch, "ok"> {
  const notes = lines.map((line, index) => ({ index, text: noteText(line) })).filter((n): n is { index: number; text: string } => n.text !== null);
  const want = normalizeNote(find);
  const exact = notes.filter((n) => normalizeNote(n.text) === want);
  if (exact.length === 1) return { index: exact[0]!.index };
  if (exact.length > 1) return "ambiguous";
  const needle = find.trim().toLowerCase();
  const partial = needle ? notes.filter((n) => n.text.toLowerCase().includes(needle)) : [];
  if (partial.length === 1) return { index: partial[0]!.index };
  return partial.length > 1 ? "ambiguous" : "not_found";
}

export interface AppendResult {
  added: string[];
  touched: string[];
}

/** Adds notes that are not recorded anywhere yet; a note that already exists is moved to the end of its section. */
export function appendNotes(doc: MemoryDoc, section: string, notes: string[]): AppendResult {
  const known = new Map<string, { block: MemoryBlock & { kind: "section" }; line: number; text: string }>();
  for (const block of doc.blocks) {
    if (block.kind !== "section") continue;
    block.lines.forEach((line, i) => {
      const text = noteText(line);
      if (text !== null && !known.has(normalizeNote(text))) known.set(normalizeNote(text), { block, line: i, text });
    });
  }

  const added: string[] = [];
  const touched: string[] = [];
  let target: (MemoryBlock & { kind: "section" }) | undefined;
  for (const note of notes) {
    const existing = known.get(normalizeNote(note));
    if (!existing) {
      const dest = (target ??= ensureSection(doc, section));
      const at = contentEnd(dest.lines);
      dest.lines.splice(at, 0, `- ${note}`);
      known.set(normalizeNote(note), { block: dest, line: at, text: note });
      added.push(note);
      continue;
    }
    // Re-confirming a fact refreshes it: it moves to the end so it is evicted last.
    const lines = existing.block.lines;
    const [line] = lines.splice(existing.line, 1);
    // Notes after it in the same section shift up by one.
    for (const entry of known.values()) if (entry.block === existing.block && entry.line > existing.line) entry.line--;
    existing.line = contentEnd(lines);
    lines.splice(existing.line, 0, line!);
    touched.push(existing.text);
  }
  return { added, touched };
}

/** Replaces one existing note with the given notes (none means delete). */
export function replaceNote(doc: MemoryDoc, section: string, find: string, replacement: string[]): NoteMatch {
  const target = findSection(doc, section);
  if (!target || target.kind !== "section") return "not_found";
  const found = findNote(target.lines, find);
  if (found === "ambiguous" || found === "not_found") return found;
  target.lines.splice(found.index, 1, ...replacement.map((r) => `- ${r}`));
  return "ok";
}

/**
 * Adds `note` to a section, replacing the note there that ends with `marker` (so one line per
 * thread stays current), keeps only the newest `keep` notes of that section and, when the file is
 * over its caps, drops this section's oldest notes first (never its last one).
 */
export function upsertMarkedNote(doc: MemoryDoc, section: string, marker: string, note: string, keep: number, maxLines: number, maxBytes: number): void {
  const block = ensureSection(doc, section);
  const firstNote = () => block.lines.findIndex((l) => noteText(l) !== null);
  const existing = block.lines.findIndex((l) => noteText(l)?.endsWith(marker));
  if (existing >= 0) block.lines.splice(existing, 1);
  block.lines.splice(contentEnd(block.lines), 0, `- ${note}`);
  while (bulletCount(block) > keep) block.lines.splice(firstNote(), 1);
  for (;;) {
    const text = serializeMemoryDoc(doc);
    const lines = text === "" ? 0 : text.split("\n").length;
    if ((lines <= maxLines && Buffer.byteLength(text, "utf8") <= maxBytes) || bulletCount(block) <= 1) return;
    block.lines.splice(firstNote(), 1);
  }
}

function bulletCount(block: MemoryBlock): number {
  return block.kind === "section" ? block.lines.filter((l) => noteText(l) !== null).length : 0;
}

/**
 * Brings the file back under its line and byte caps by evicting the oldest note of the
 * largest section, again and again, so one busy section cannot empty another. Headings
 * whose section becomes empty are removed. Lines written by people are never touched.
 */
export function enforceMemoryCap(doc: MemoryDoc, maxLines: number, maxBytes: number): number {
  let evicted = 0;
  for (;;) {
    const text = serializeMemoryDoc(doc);
    const lines = text === "" ? 0 : text.split("\n").length;
    if (lines <= maxLines && Buffer.byteLength(text, "utf8") <= maxBytes) return evicted;

    let target: (MemoryBlock & { kind: "section" }) | undefined;
    for (const block of doc.blocks) {
      if (block.kind !== "section") continue;
      if (!target || bulletCount(block) >= bulletCount(target)) target = block;
    }
    if (!target || bulletCount(target) === 0) return evicted;

    const first = target.lines.findIndex((l) => noteText(l) !== null);
    target.lines.splice(first, 1);
    if (contentEnd(target.lines) === 0) {
      const idx = doc.blocks.indexOf(target);
      doc.blocks.splice(idx, 1);
      // Drop the blank separator block inserted by ensureSection so empty lines do not accumulate.
      const prev = idx > 0 ? doc.blocks[idx - 1] : undefined;
      if (prev && prev.kind === "text" && prev.lines.length === 1 && prev.lines[0] === "") {
        doc.blocks.splice(idx - 1, 1);
      }
    }
    evicted++;
  }
}
