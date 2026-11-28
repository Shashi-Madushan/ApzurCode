# How the file-editing tools work, and what we copied

azcode's `edit_file`, `multi_edit` and `write_file` follow what the best open-source agents do. This page records what I read, what we adopted and what we left out on purpose.

Sources marked (code) are the real source files read on 27 Nov 2026. Sources marked (write-up) are third-party descriptions; their details may lag behind the current releases.

## What each tool does

| Tool | Matching | Staleness and reads | Line endings | Other |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** (write-up of its source) | Exact, then quote normalization; straight quotes in the new text are converted back to the file's curly style | Must read before editing; mtime check, then a mtime plus content check right before writing | Detected, matched in LF, restored on write; UTF-16 handled | Strips `read_file` line-number prefixes from both strings; deleting a whole line also removes its newline |
| **pi** (code: `edit-diff.ts`) | Exact, then fuzzy: strip trailing whitespace, smart quotes, dashes and special spaces to ASCII | n/a in this file | Edits applied to the original bytes; new line breaks take the ending of the line where the edit starts; BOM kept | Several edits per call, all matched against the original, must be unique and not overlap; "no change" is an error; unified diff with line numbers |
| **Gemini CLI** (code: `edit.ts`) | Exact, then line-trimmed with re-indent, then token regex, then Levenshtein within 10 percent, then an LLM fixer | SHA-256 of the content | Detected and restored; trailing newline restored | `allow_multiple`, an `instruction` field, a detector for "rest of code ..." placeholders, a per-path lock |
| **Codex** (code: `seek_sequence.rs`) | `apply_patch` hunks located by exact, then trailing-whitespace, then trimmed, then Unicode-punctuation matching | n/a | n/a | One patch can add, update, delete and move several files |
| **aider** (code: `editblock_coder.py`) | Exact, then missing-leading-whitespace, then dropping a stray blank first line, then `...` elision | n/a | n/a | When a block fails it shows the nearest real lines ("Did you mean ...") and says whether the new text is already in the file |
| **opencode** (write-up) | Nine replacers in a row: exact, line-trimmed, block anchor, whitespace-normalized, indentation-flexible, escape-normalized, trimmed boundary, context-aware, multi-occurrence | Read timestamp per session | n/a | LSP diagnostics after each edit; a separate patch tool; a documented case where the block-anchor replacer corrupted files |

## What we do now

Matching goes from strict to loose and stops at the first step that finds exactly one place:

1. **Exact** text.
2. **Typographic folding:** curly quotes, en and em dashes, minus signs and non-breaking spaces count as their ASCII forms. The match can be a fragment of a line. If the file used curly quotes, quotes in the new text follow that style (Claude Code, pi, Codex).
3. **Line-number prefixes** copied from `read_file` are removed (Claude Code, opencode's write-up).
4. **Ignoring indentation,** whole lines at a time, only when the indentation can be mapped safely (tabs to spaces, spaces to tabs, shifted depth). Otherwise the edit is refused and the real lines are shown (Gemini CLI, aider).
5. **Nothing found:** the error shows the closest real lines with their numbers when they are similar enough (aider).

Every fuzzy step needs exactly one match, because several matches mean the model must say which one. Ambiguity errors list the matching line numbers.

Around the match:

- **Read first.** Editing or overwriting an existing file needs a prior `read_file` (Claude Code, opencode). We allow partial reads, because forcing full reads of large files costs too much context.
- **Staleness by content.** A changed timestamp with identical content, such as a formatter or `touch`, is not stale; changed content is (Claude Code, Gemini CLI).
- **File properties kept:** CRLF or LF, BOM, executable bit and other permissions, symlinks. Binary and non-UTF-8 files are refused.
- **No placeholders.** New text containing lines like `// ... rest of the code ...` is refused unless the old text had them (Gemini CLI).
- **Clean deletion.** Deleting a whole line also removes its line break, but deleting text inside a line does not join lines (Claude Code).
- **Small diffs.** The result is a real unified diff with separate hunks, correct line numbers and a cap of 120 changed lines (pi, Gemini CLI).
- **Atomic writes** through a temp file and rename, with a `/rewind` snapshot first.

## What we left out, and why

- **LLM self-correction (Gemini CLI):** adds a model call and up to 40 seconds for a mistake the main model can fix from a good error message.
- **Levenshtein fuzzy replacement (Gemini CLI) and block anchors (opencode):** they replace text that is only similar. opencode's write-up describes file corruption from this. We show the similar lines as a hint and let the model retry.
- **Aider's `...` elision and Codex's patch format:** they suit models trained on those formats. Models here are trained on `old_string` and `new_string`.
- **Edits matched against the original text only (pi):** our `multi_edit` applies edits in order, like Claude Code's MultiEdit, so a later edit can build on an earlier one.
- **Refusing edits after a partial read (Claude Code):** see above.
- **Mixed-line-ending files:** edited with exact matching only. pi maps offsets so any edit works; that is more code than these files justify.
- **LSP diagnostics after each edit (opencode):** useful, but a separate project.
- **Tag desanitization (Claude Code):** specific to Anthropic's API.

## Sources

- pi: [`edit-diff.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/tools/edit-diff.ts)
- Gemini CLI: [`edit.ts`](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/edit.ts) and [`omissionPlaceholderDetector.ts`](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/omissionPlaceholderDetector.ts)
- Codex: [`seek_sequence.rs`](https://github.com/openai/codex/blob/main/codex-rs/apply-patch/src/seek_sequence.rs)
- aider: [`editblock_coder.py`](https://github.com/Aider-AI/aider/blob/main/aider/coders/editblock_coder.py)
- Claude Code: [Why Claude Code's Edit Tool Doesn't Mangle Your Files](https://finisky.github.io/en/claude-code-edit-tool)
- opencode: [opencode's nine-strategy edit tool](https://lzwjava.com/opencode-nine-strategy-edits-en)
