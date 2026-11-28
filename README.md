<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="azcode by Apzur" width="300">
  </picture>
</p>

# azcode by Apzur — Local-First Multi-Provider Coding Agent

<p align="center">
  <img src="docs/images/tui-welcome.svg" alt="azcode startup screen with the azcode wordmark, model, mode and context" width="860">
</p>

**azcode** (by Apzur) is a zero-dependency, pure TypeScript terminal coding agent with a full-screen ANSI TUI, PWD-aware `@file`/`@folder` mentions, multi-provider OpenAI-compatible routing (with built-in free-tier presets and automatic `429` failover), crash-safe JSONL session trees, persistent project memory, and a 3-tier automatic context compaction pipeline.

---

## Screenshots

These are captured from the real TUI running against a scripted local provider (`scripts/screenshots/run.sh`), so they show actual output, not mock-ups.

**Startup.** The wordmark header is drawn with truecolor half-blocks, next to the active model, permission mode, context budget and compaction setting.

<p align="center"><img src="docs/images/tui-logo.svg" alt="The azcode terminal wordmark" width="420"></p>

**Edit, verify, report.** Tool calls appear as cards with their duration, and edits show a unified diff.

<img src="docs/images/tui-conversation.svg" alt="A finished turn: read_file, edit_file with a diff, bash, then the final report" width="860">

**Permission prompt.** Mutating tools that are not auto-approved stop for a decision in a compact strip right above the input, so the conversation stays visible: `y` once, `a` for the session, `n` to deny.

<img src="docs/images/tui-permission.svg" alt="Permission Required modal for bash(bun run lint)" width="860">

**Model picker and providers.** `Ctrl+P` and `/providers` (and `/sessions`) open full-width panels docked above the prompt.

<img src="docs/images/tui-model-picker.svg" alt="Full-width model picker docked above the prompt" width="860">

<img src="docs/images/tui-providers.svg" alt="Provider and API key manager docked above the prompt" width="860">

**AI-DLC workflow.** `/aidlc <request>` asks its questions and gates in panels docked above the prompt: pick an answer with a letter, the arrow keys or a click.

<img src="docs/images/tui-aidlc-questions.svg" alt="AI-DLC question panel with three answer options" width="860">

<img src="docs/images/tui-aidlc-gate.svg" alt="AI-DLC approval gate with Approve and Request changes" width="860">

**Subagents.** While subagents run, the prompt box shows how many are running and queued. `/agents` lists them: `Enter` opens one to see its activity and report, `x` stops it.

<img src="docs/images/tui-agents-running.svg" alt="Four background subagents in the chat, with the prompt box showing 3 subagents running and 1 queued" width="860">

<img src="docs/images/tui-agents-panel.svg" alt="The /agents panel listing three running subagents and one stopped" width="860">

<img src="docs/images/tui-agents-detail.svg" alt="Detail view of one subagent with its task and recent tool calls" width="860">

**Slash commands.** Type `/` for the command menu, or `@` to mention files and folders.

<img src="docs/images/tui-slash-menu.svg" alt="Slash command menu listing 18 commands" width="860">

**Narrow terminals.** Below 74 columns the header collapses to a two-line bar and the footer shortens its hints.

<img src="docs/images/tui-narrow.svg" alt="Compact header and short footer in a 70 column terminal" width="560">

**Mouse.** The wheel scrolls the conversation and moves through any panel list, including the `@` and `/` suggestion popups while they are open. A click on a permission choice answers it, on a model picks it, on a session or provider row selects it (click a session again to resume it), and on an `@` or `/` suggestion fills it into the prompt. Hold Shift (or Option in some terminals) to select text instead.

Regenerate them after UI changes with `scripts/screenshots/run.sh` (needs `bun` and `python3`).

---

## 1. Quick Start

### Prerequisites
- **Bun 1.1+** (recommended) or **Node.js 22.6+** (native TypeScript execution).
- Zero `npm install` required — azcode uses only built-in runtime APIs (`fetch`, `node:fs`, `node:child_process`, `node:crypto`).

### Configure a Provider & Launch
Export any free-tier API key (or run a local server such as Ollama or LM Studio):

```bash
# Pick any provider (examples)
export GEMINI_API_KEY="your-key"
export GROQ_API_KEY="your-key"
export OPENROUTER_API_KEY="your-key"

# Launch the full-screen interactive TUI
bun run bin/azcode.ts
# or with Node 22+:
node bin/azcode.ts
```

To run it as `azcode` from anywhere, link it once from the repo root (needs `bun` on your `PATH`, since the entry point uses a bun shebang):

```bash
npm link
azcode
```

You can also add custom OpenAI-compatible endpoints interactively inside the TUI using `/providers add`.

### CLI Flags & Headless Mode
```bash
azcode [options]
azcode -p "<prompt>" [--output-format text|json|stream-json]
azcode providers [list|refresh]
azcode router [status|probe [provider/model]|reset]
```

| Flag | Description |
| :--- | :--- |
| `-p, --prompt <text>` | Run a single non-interactive task and exit |
| `--output-format <fmt>` | Output format for `-p`: `text` (default), `json`, or `stream-json` (NDJSON events) |
| `-c, --continue` | Resume the most recent session for the current working directory |
| `--session <id>` | Resume a specific session by ID |
| `--provider <id>` | Override the active LLM provider (`gemini`, `groq`, `openrouter`, `ollama`, etc.) |
| `-m, --model <id>` | Override the active model ID |
| `--permission-mode <mode>` | Override permission mode: `plan`, `manual`, `accept-edits`, or `auto` |
| `--aidlc` | With `-p`: run the AI-DLC workflow on the prompt (requires `--auto-approve`) |
| `--auto-approve` | Let the model answer AI-DLC questions and approve every gate; logged in the audit |
| `-v, --version` | Print version |
| `-h, --help` | Print CLI help |

---

## 2. Architecture & How It Works

azcode separates its **full-screen TUI** (`src/tui/`) and **headless runner** (`src/core/headless.ts`) from the **agent runtime** (`src/core/agent.ts`) via a typed `EventBus` (`src/core/events.ts`).

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                           PRESENTATION LAYER                               │
│  Full-Screen ANSI TUI (src/tui/)          Headless Runner (headless.ts)    │
│  • 3-column header + pixel logo           • -p / --output-format           │
│  • Scrollable chat & diff viewport        • text | json | stream-json      │
│  • PWD @file/@folder & /cmd popups                                         │
│  • Floating modals (/model, /sessions, /tree, /providers, permissions)  │
└──────────────────────────┬─────────────────────────────┬───────────────────┘
                           │       EventBus (typed)      │
┌──────────────────────────▼─────────────────────────────▼───────────────────┐
│                          AGENT RUNTIME (src/core/)                         │
│  AgentLoop ──► Context Engine (3-Tier Compaction) ──► Session JSONL Tree   │
│      │                                                                     │
│      ├──► ToolRegistry + PermissionEngine + Pre-Edit Checkpoints           │
│      └──► ModelRouter (Rate-Limit Tracker + 429 Failover + SSE Parser)     │
└────────────────────────────────────────────────────────────────────────────┘
```

### Lifecycle of a Single Turn
1. **Input & Mention Expansion:** If your prompt references `@path/to/file` or `@folder/`, `expandFileMentions` attaches bounded file contents or `.gitignore`-filtered directory listings from your active `cwd`.
2. **Context Check & Compaction:** Active messages are reconstructed from the JSONL session tree.
   - At **≥ 60%** of the effective context window, **Tier 1** deterministic pruning runs at zero LLM cost.
   - At **≥ 75%**, **Tier 2** structured summarization + **Tier 3** live git reconciliation runs automatically.
3. **Cache-Stable Prompt Construction:** The system prompt prefix (core instructions + `AGENTS.md` + `MEMORY.md`) stays byte-for-byte stable for prompt caching; mutable per-turn metadata (`<env cwd="..." git_branch="..." />`) is attached to the latest user turn.
4. **Streaming & Failover:** `ModelRouter` streams responses through `OpenAICompatibleProvider` + `parseOpenAISSEStream`, reassembling fragmented `tool_calls` deltas and extracting `<think>` / `reasoning_content` blocks. On HTTP `429`/`503`, it backs off or fails over automatically to the next configured provider in `fallbackChain`. On HTTP `400` context-length overflow, it triggers emergency compaction and retries once.
5. **Tool Execution & Safety:** Read-only tools (`read_file`, `glob`, `grep`) run in parallel; mutating tools (`write_file`, `edit_file`, `bash`, `memory_write`) run serially through `PermissionEngine`, snapshotting files via `CheckpointManager` before any write/edit.
6. **Loop Guard & Steering:** Repeating the same failing tool call 3 times injects a corrective guard. Pressing `Esc` cancels mid-stream cleanly (recording cancelled tool results so `tool_call_id` pairs stay valid). Typing while streaming queues a **steering message** injected before the next LLM step.

---

## 3. Full-Screen TUI, Shortcuts & Slash Commands

### 3-Column Top Header
- **Column 1:** 5-row truecolor half-block pixel logo (configurable in `src/config/branding.ts`).
- **Column 2:** CLI name & version, active working directory + git branch, session ID, ready provider count, and `AGENTS.md` indicator.
- **Column 3:** Active model & provider/tier, color-coded permission mode dot (`● Plan`, `● Manual`, `● Accept Edits`, `● Auto`), live context usage bar, and compaction model (`auto @ 75%`).
- Adapts automatically to 2 columns on medium terminals (`< 80` cols) and a 2-line bar on short windows (`< 18` rows).

### PWD-Aware `@file` / `@folder` Mentions
- Type `@` anywhere in the composer to fuzzy-search files and directories in your current working directory (updating dynamically if `bash` changes `cwd`).
- Respects `.gitignore` (from both `cwd` and the git repo root) and optional `.apzurignore`, including directory rules, globs, and `!` negations.
- Press `Tab` or `Enter` to insert the highlighted path; file contents or directory listings attach automatically on submit.

### Keyboard Shortcuts
| Shortcut | Action |
| :--- | :--- |
| `Esc` | Dismiss suggestion popup / close modal / cancel in-flight LLM stream or shell command |
| `Shift+Tab` | Cycle permission mode (`plan` → `manual` → `accept-edits` → `auto`) |
| `Ctrl+P` | Open the fuzzy `/model` selector modal |
| `Ctrl+O` | Expand or collapse `[thinking]` blocks and verbose tool outputs |
| `PgUp` / `PgDn` / Mouse Wheel | Scroll conversation viewport (`End` jumps back to bottom) |
| `Alt+Enter` / `Shift+Enter` | Insert a newline in the prompt composer |
| `↑` / `↓` | Navigate suggestions/modals, or cycle prompt history when popup is closed |
| `Ctrl+U` | Clear the input composer |
| `Ctrl+C` | Abort active stream, or exit azcode when idle |

### Slash Commands
| Command | Purpose |
| :--- | :--- |
| `/model` | Open fuzzy model picker (`Enter` primary, `c` compaction model, `f` favorite, `r` refresh `/v1/models`) |
| `/router [status\|pools\|probe\|reset]` | Show routes, quota headroom, cache hit rate; probe tool support |
| `/providers [add\|list\|test\|remove]` | Open the provider panel, or add, list, test and remove providers (`/provider` works too) |
| `/mode [plan\|manual\|accept-edits\|auto]` | Set or cycle permission mode |
| `/sessions` or `/resume` | Open **Session History Manager** (fuzzy filter, `Space` multi-select, `a` select all, `d`/`Del` delete with confirmation, `Enter` resume & replay) |
| `/tree` | Browse the JSONL session tree and switch HEAD to any prior node (including pre-compaction) |
| `/fork` | Copy the active branch into a new independent session |
| `/compact [focus]` | Trigger structured context compaction immediately with optional focus guidance |
| `/context` | Print live token count, effective window, and total session tokens |
| `/rewind [nodeId]` | Restore pre-edit file snapshots from the last (or specified) assistant turn |
| `/aidlc <request>` | Run the built-in AI-DLC workflow (Inception stages with approval gates, state in `aidlc-docs/`); `/aidlc resume` continues a saved run. Progress: [docs/AIDLC_PROGRESS.md](docs/AIDLC_PROGRESS.md) |
| `/commit`, `/pr` | Built-in prompts for small focused commits and for a pull request description; override them with a file of the same name in `.apzur/commands/` |
| `/agents` | List this session's subagents (running first) with status, time, tool calls and tokens; `Enter` shows recent activity, the report and the transcript path, `x` stops one. While any run, the prompt box shows `⧉ N subagents running · M queued` |
| `/memory` | Show loaded `AGENTS.md`, `USER.md`, and `MEMORY.md` paths and contents |
| `/init` | Generate a starter `AGENTS.md` in the workspace root |
| `/clear` | Start a fresh session |
| `/help` | Display shortcuts and command reference |
| `/exit` | Save session and exit |

### AI-DLC Workflow (`/aidlc`)
`/aidlc <request>` runs the request through a built-in version of the [AI-DLC 1.x](https://github.com/awslabs/aidlc-workflows) workflow instead of one free-form turn. The model does the thinking inside each stage; code enforces the process: it runs the stages in order, checks each stage wrote its output file, collects answers, stops at an approval gate after each stage and keeps the state on disk, so a run can be stopped and resumed with `/aidlc resume`.

| Phase | Stages (conditional ones are marked) |
| :--- | :--- |
| Inception | Workspace Detection, Reverse Engineering (existing code only), Requirements Analysis, User Stories (conditional), Workflow Planning, Application Design (conditional), Units Generation (conditional) |
| Construction | Per unit, in build order: Functional Design, NFR Requirements, NFR Design, Infrastructure Design (all conditional), Code Generation. Then Build and Test once for all units |
| Operations | Placeholder, as in AI-DLC 1.x |

- **Plan, then generate.** User Stories, Application Design, Units Generation, the four conditional Construction stages and Code Generation first write a plan with `[ ]` checkboxes and its questions; you approve the plan, then the stage follows it and ticks the boxes.
- **Routing.** Earlier stages write lines like `- user-stories: skip — pure refactor` and the driver uses them to skip stages; you can override them at the Workflow Planning gate. One unit can be treated differently with `- functional-design@worker: skip`.
- **Questions** are written to a file as `A) … B) … X) Other` with an `[Answer]:` tag; the TUI shows them one at a time as a panel and writes your picks back into the file.
- **Gates.** `a` approves, `c` types the changes you want (the stage re-runs with your feedback), `Esc` cancels the run.
- **Files.** Documents and state go in `aidlc-docs/` (`aidlc-state.md`, `audit.md` with every input and approval, and one folder per phase). Application code goes in the workspace root. During documentation stages the file-editing tools can only write inside `aidlc-docs/`, and `bash` is limited to read-only commands (`ls`, `cat`, `head`, `tail`, `wc`, `rg`, `find`, read-only `git`) with no pipes or redirects. Code Generation and Build and Test may write and run builds, so turn on the opt-in sandbox if you want those confined too.
- **Headless.** `azcode -p "<request>" --aidlc --auto-approve` runs the whole workflow with no one at the keyboard. The model answers its own questions and every gate is approved, and each auto decision is marked in `audit.md`.
- **Your own stage prompts.** A file named `<stage-id>.md` (for example `requirements-analysis.md`) in `.apzur/aidlc/` or `~/.apzur/aidlc/` replaces that stage's prompt, and `<stage-id>.plan.md` replaces its planning prompt. The project folder wins. The routing instructions are kept either way. Repository files are trusted like `AGENTS.md`, so review them in repositories you do not control.

Build progress and design notes are in [docs/AIDLC_PROGRESS.md](docs/AIDLC_PROGRESS.md).

---

---

## 4. Built-in Tools & Safety

| Tool | Mutating | Parameters | Behavior & Guardrails |
| :--- | :---: | :--- | :--- |
| `read_file` | No | `path`, `offset?`, `limit?` | Line-numbered text read (`1 \| ...`), binary detection, configurable line count & per-line char truncation |
| `write_file` | Yes | `path`, `content` | Atomic write (temp file + rename) that keeps the file's mode and writes through symlinks, auto-creates parent dirs, pre-edit checkpoint snapshot. Overwriting needs a prior `read_file`; binary and non-UTF-8 files are refused |
| `edit_file` | Yes | `path`, `old_string`, `new_string`, `replace_all?` | Exact `str_replace` with a uniqueness check (the error lists the matching lines). Needs a prior `read_file`. Keeps CRLF/LF endings, file mode and symlinks, refuses binary and non-UTF-8 files. When the text is not found it retries treating curly quotes, dashes and non-breaking spaces as ASCII (keeping the file's quote style), then ignoring indentation (tabs/spaces, shifted depth) with your replacement re-indented to match, and otherwise refuses and shows the closest real lines. Placeholders like `// ... rest of code ...` are refused, a touched-but-unchanged file is not stale, and deleting a whole line leaves no blank one. See [docs/EDIT_TOOLS.md](docs/EDIT_TOOLS.md) for how pi, Gemini CLI, Codex, aider, opencode and Claude Code compare Pre-edit snapshot; the result is a unified diff with real hunks, capped at 120 changed lines |
| `glob` | No | `pattern`, `cwd?`, `limit?` | `.gitignore`-aware recursive file search sorted by modification time (newest first) |
| `grep` | No | `pattern`, `path?`, `case_insensitive?`, `limit?` | `.gitignore`-aware regex search skipping binary files and files over the size cap |
| `bash` | Yes* | `command`, `timeout_ms?`, `cwd?` | Persistent `cwd` across calls, live output streaming, 25% head + 75% tail byte cap to preserve stack traces, process-group kill on timeout/`Esc` |
| `memory_write` | Yes | `section`, `content?`, `scope?`, `action?`, `old_content?` | Locked, atomic updates to project `MEMORY.md` (`scope: "project"`) or cross-project `USER.md` (`scope: "user"`) with `append`, `replace`, and `delete` actions and fair per-section eviction |
| `shared_memory` | No | `action?`, `key?`, `value?` | Task-scoped blackboard (`set`/`get`/`delete`/`list`) shared across the main agent and subagents, journaled in the session tree |

*\*In `auto` mode, safe read-only shell commands (`ls`, `pwd`, `cat`, `git status/diff/log`, `rg`, etc.) run without prompting.*

### Subagents, Sandbox, Hooks & Usage
- **`task`:** delegates to a subagent. `isolation: "worktree"` runs it in its own git worktree on an `apzur/agent-*` branch (kept only if it changed files); `background: true` returns an id that `task_output` reads, waits on, or cancels. Esc stops background subagents along with the turn.
- **No step limit, with a loop guard:** a turn runs until the work is done, so long tasks are not cut off. Repeated identical calls, or repeated failures on one file, add a corrective note; after 3 such notes with no successful edit in between (`limits.agent.maxGuardHitsPerTurn`), the turn stops and waits for you. Esc stops a turn at any time. To set a cap, use `limits.agent.maxStepsPerTurn` or `limits.agent.maxTokensPerTurn` (0 means no limit, the default). Subagents stop at 80 steps (`subAgentMaxSteps`), the reviewer at 30, and `-p` runs at 200 unless you pass `--max-steps` (0 for no limit).
- **Bash sandbox:** on by default where available. It confines bash writes to the workspace, `allowedDirs`, temp dirs and package-manager caches (`~/.bun`, `~/.npm`, `~/.cache`, `~/.cargo`, `~/Library/Caches`), using seatbelt on macOS and bubblewrap on Linux. It does not limit network access. Set `"sandbox": false` in `~/.apzur/settings.json` to turn it off; the project cannot change it. Skipped if the tool is missing.
- **Automatic checks:** after a turn that edited files, the agent runs the project's checks and sends failures back to the model, at most twice. By default they are found from `package.json` (`check`, or `typecheck`, `lint` and `test`), `Cargo.toml` or `go.mod`. Set `"verify": ["bun run typecheck", "bun test"]` or `"verify": false` in `~/.apzur/settings.json`; the project cannot set it, because it runs commands. The checks run outside the bash sandbox.
- **Reviewer:** the `reviewer` agent reads `git diff` and reports problems. It can only run read-only commands. The main prompt asks the agent to call it when a change touches three or more files.
- **Hooks (global settings only):** `preToolUse`, `postToolUse`, `userPromptSubmit` and `stop`. Exit code 2 blocks; stdout on exit 0 is shown to the model.
- **Instructions:** `AGENTS.md` files are loaded from the git root down to the working directory, and a line `@file.md` imports a file from the same tree.
- **Safe saves:** `credentials.json`, `providers.json` and the quota file (`router-state.json`) are written under a lock file, from what is on disk at that moment, and swapped in atomically. Two sessions can change different providers, favorites or keys at once without one overwriting the other. Credentials stay mode 0600.
- **Problems:** settings, credentials and state files that cannot be read are reported as warnings (TUI and stderr) and logged to `~/.apzur/problems.log`. Corrupt credentials and provider files are moved aside as `*.corrupt-<time>` rather than overwritten.
- **Usage:** every model call is appended to `~/.apzur/usage.jsonl` (session, agent, model, tokens).

### Permission Modes & Pre-Edit Checkpoints
- **`plan`:** Read-only exploration; blocks all file edits and shell mutations.
- **`manual`:** Prompts via a floating modal (`←/→` + `Enter`, or `y`/`a`/`n`) before every mutating tool call.
- **`accept-edits` (default):** Auto-approves `write_file`, `edit_file`, and `memory_write`; prompts for `bash` (unless allowed by rules).
- **`auto`:** Auto-approves workspace edits and safe read-only shell commands; prompts for other shell commands.
- **Checkpoints (`/rewind`):** In a git repo, files changed by `bash` (edited, deleted or newly created) are also restored or removed. Before `write_file` or `edit_file` touches disk, original file bytes (or non-existence) are snapshotted under `~/.apzur/checkpoints/<session-id>/` so `/rewind` cleanly restores modified files and removes newly created ones.

---

## 5. Multi-Provider Engine & Free-Tier Presets

azcode connects to any OpenAI-compatible `/v1/chat/completions` endpoint and ships with built-in presets in `src/providers/presets.ts`:

| Preset ID | Endpoint Host & Path | Auth | Notes |
| :--- | :--- | :--- | :--- |
| `gemini` | `generativelanguage.googleapis.com/v1beta/openai/` | `GEMINI_API_KEY` | 1M context Flash models (free tier) |
| `groq` | `api.groq.com/openai/v1` | `GROQ_API_KEY` | Ultra-fast LPU free tier (30 RPM / 8K TPM) |
| `openrouter` | `openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | `:free` models + `openrouter/free` router |
| `nvidia-nim` | `integrate.api.nvidia.com/v1` | `NVIDIA_API_KEY` | NVIDIA Developer Program free endpoints |
| `cohere` | `api.cohere.ai/compatibility/v1` | `COHERE_API_KEY` | Trial API key (OpenAI compatibility layer) |
| `ollama` | `localhost:11434/v1` | None | Local unlimited inference |
| `lmstudio` | `localhost:1234/v1` | None | Local unlimited inference |
| `vllm` | `localhost:8000/v1` | Optional | Self-hosted / LAN inference |

The full list is in `src/providers/catalog.ts`: 50 providers. Enabled by default (each needs a key): Gemini, Groq, Cerebras, OpenRouter, Mistral, NVIDIA NIM, GitHub Models, SambaNova, Ollama Cloud, Z.ai, Hugging Face and Cloudflare Workers AI (key as `account_id:api_token`). Disabled until you turn them on: Cohere, Zhipu (bigmodel.cn), ModelScope, Pollinations, AI Horde (anonymous, no streaming, prompts visible to volunteer workers), Puter (native protocol), a self-hosted FreeLLMAPI gateway, and 28 community relays imported from FreeLLMAPI's registry. Relays and the other disabled providers carry no models in `auto`: enable one, run `/providers test <id>` to discover models, then add the ones you trust with `/router pool <name> provider/model ...` or the model picker's favorite key. Adding a provider is a data entry: base URL, key env var, quirks, and models with tier, family and limits.

- **Credentials:** Resolved from environment variables first, or saved in `~/.apzur/credentials.json` (`0600`). Several keys per provider are supported: `GROQ_API_KEY=key1,key2`. Use your own keys and respect each provider's terms; catalog entries with restrictions carry a `tosNote`.
- **Auto routing:** the default model is `auto`. azcode picks the best available route, pins it per conversation so the provider's prompt cache stays warm, and fails over only when that route is unusable (daily or per-minute limit, bad key, prompt too large, timeout, empty answer). Failover order: same model on another key, same model on another provider, same tier, lower tier. It rebalances only at cache breaks (after compaction, or when the pinned route is nearly out of quota). Pools: `auto`, `auto:fast` (used by explore subagents), `auto:long` (200k+ context), plus custom pools in `providers.json`. A concrete `provider/model` still works and fails over to same-family models first.
- **Limits:** a persistent ledger (`~/.apzur/router-state.json`) tracks requests and tokens per model and key for the minute and the UTC day, learns real limits from provider headers and error bodies, and uses cooldowns that grow with repeated failures. Routes whose limits cannot fit the prompt are skipped without a request.
- **Tools on any model:** tool schemas are adapted per provider, plain-text tool calls are rescued into real calls, and models without native tools use a text protocol. `azcode router probe` (or `/router probe`) tests each model.
- **Visibility:** `/router` and `azcode router status` show every route with state, remaining quota, cache hit rate and which route is serving. `azcode router reset` clears cooldowns. Headless JSON output includes the attempt trace and cached tokens.

---

## 6. Session Tree & Persistent Memory

### Append-Only JSONL Session Tree
Every turn, tool result, compaction block, and model switch is immediately appended to:
```text
~/.apzur/sessions/<sha256(workspaceRoot)>/<session-id>.jsonl
```
Each line is an independent JSON object with `id` and `parentId`:
- **Crash-safe:** A truncated trailing line after an unexpected terminal crash is safely ignored on reload.
- **Non-destructive branching:** `/tree` lets you jump `HEAD` to any historical node—even before a compaction—and branch a new attempt without losing earlier history.
- **Session History Manager (`/sessions`):** Multi-select with `Space` (`[x]`) or `a` (select all), delete one or more sessions with `d`/`Delete` + `[y]` confirmation (cleaning up both `.jsonl` files and checkpoint folders), or press `Enter` to resume and replay the conversation into the TUI.

### Persistent Memory Loading Order
At session start (and at the next turn or compaction after a memory write, preserving the provider prompt cache mid-turn), `loadProjectMemory` injects:
1. **Global instructions:** `~/.apzur/AGENTS.md` (capped by `limits.memory.maxGlobalInstructionsLines` / `Bytes`)
2. **Repository instructions:** Walks up from `cwd` to git root looking for `AGENTS.md`, `AGENT.md`, `agents.md`, `agent.md`, or `CLAUDE.md`
3. **User memory:** `~/.apzur/USER.md` (cross-project preferences written via `memory_write` with `scope: "user"`, labelled as untrusted data)
4. **Project memory:** `~/.apzur/projects/<project-id>/MEMORY.md` (updated via `memory_write` or promoted at compaction when `compaction.consolidateMemory` is enabled, capped at 200 lines / 25 KB with fair per-section eviction)

---

## 7. Context Window & 3-Tier Automatic Compaction

Effective window is computed as:
```text
effectiveWindow = contextWindow - min(maxOutputTokens, reservedOutputTokensCap, 25% of contextWindow)
```

1. **Tier 1 — Deterministic Structural Pruner (`≥ 60%`, zero LLM cost):**
   - Deduplicates repeated `read_file` outputs on the same `(path, offset, limit)`, keeping only the latest read.
   - Collapses resolved tool error traces once a subsequent call to the same tool succeeds.
   - Truncates aged verbose tool outputs outside the recent protected window (`prunerRecentProtectCount`).
2. **Tier 2 — Structured Anchored Summarization (`≥ 75%` or `/compact [focus]`):**
   - Summarizes older turns using the configured `compaction` model (defaulting to a fast model or `primary`) into 6 mandatory sections: `Session Intent & Constraints`, `Files Modified & Read`, `Key Architectural Decisions`, `Rejected Approaches & Resolved Pitfalls`, `Verification & Test Status`, and `Current State & Exact Next Step`.
   - Preserves the recent tail (`preserveRecentRatio`, min 4 messages) verbatim without splitting `tool_calls` from their `tool` results.
3. **Tier 3 — Ground-Truth Workspace Reconciliation:**
   - Deterministically appends the session's modified-files ledger and live `git status --short` as `## Verified Workspace State` so modified files are never forgotten across compactions.
4. **Thrashing Protection & Overflow Recovery:**
   - Halts auto-compaction if usage remains `≥ 85%` after `maxConsecutiveCompactions` (default 2) and prompts you to switch models or `/clear`.
   - Catches HTTP `400` context-length overflow errors mid-turn, runs emergency compaction, and retries once.

---

## 8. Customization: Branding, Limits & Settings

### Rebrand From One File (`src/config/branding.ts`)
Edit `BRAND` in `src/config/branding.ts` to customize the entire CLI and TUI from one place:
- `commandName`, `displayName`, `version`, `welcomeMessage`
- `accentRgb` (header title color)
- `wordmarkGrid` (pixel grid for the startup logo) and `wordmarkCaption`

### Tune Any Limit (`src/config/limits.ts` or `settings.json`)
All timeouts, token thresholds, file caps, retry delays, and TUI buffer limits live in `src/config/limits.ts` (`DEFAULT_LIMITS`) and can be overridden in `~/.apzur/settings.json` (global) or `.apzur/settings.json` (per-project):

```json
{
  "permissionMode": "accept-edits",
  "permissions": {
    "allow": ["bash(git status*)", "bash(bun test*)"],
    "deny": []
  },
  "limits": {
    "agent": { "maxStepsPerTurn": 0, "maxOutputTokensPerTurn": 8192 },
    "compaction": { "compactThresholdRatio": 0.75, "pruneThresholdRatio": 0.60 },
    "memory": { "maxMemoryLines": 200, "maxMemoryBytes": 25600 },
    "tools": { "readFileDefaultLines": 250, "bashDefaultTimeoutMs": 120000 },
    "router": { "maxRetryAttempts": 2, "defaultCooldownMs": 15000 },
    "tui": { "maxSuggestions": 8, "mentionMaxFileChars": 12000 }
  }
}
```

---

## 9. Project Structure & Testing

```text
cli-agent/
├── bin/azcode.ts                # CLI entrypoint (TUI, headless -p, providers CLI)
├── src/
│   ├── config/                 # branding.ts, limits.ts, settings.ts, credentials.ts, ignore.ts, paths.ts
│   ├── aidlc/                  # stages.ts, state.ts, driver.ts, questions.ts, overrides.ts, audit.ts
│   ├── core/                   # agent.ts, events.ts, headless.ts, prompt-builder.ts, types.ts
│   ├── providers/              # openai-compat.ts, sse-parser.ts, presets.ts, registry.ts, ledger.ts, planner.ts, router.ts
│   ├── tools/                  # read-file, write-file, edit-file, glob, grep, bash, memory-write, permissions, checkpoints, registry
│   ├── session/                # store.ts (JSONL DAG + delete), tree.ts, project-memory.ts
│   ├── context/                # token-counter.ts, pruner.ts, compaction-prompt.ts, compactor.ts
│   └── tui/                    # app.ts, header.ts, screen.ts, keyparser.ts, suggestions.ts, modals.ts
└── tests/unit/
    ├── core.test.ts            # SSE, tools, checkpoints, pruner, session tree/delete, memory, 429 E2E failover
    └── tui.test.ts             # Keyparser, screen/header fit, .gitignore PWD @mentions & /commands
```

Run the test suite:
```bash
bun test tests/unit/core.test.ts tests/unit/tui.test.ts
```

### Integration tests
`bun run test:integration` runs the real `Agent` against a scripted local HTTP server that speaks the OpenAI streaming protocol (`tests/integration/harness.ts`), with real tools in a temp workspace. It covers multi-step edit flows, plan-mode refusal, truncated tool calls, 429 failover, the loop guard, subagent delegation, compaction probes (planted facts must reach the summarizer and survive), overflow recovery, orphaned tool-call repair and an edit-format matrix, and the AI-DLC workflow end to end (interactive driver and headless `--aidlc`). No API keys or network are needed.

### Evals against a real model
`bun run eval -- --provider <id> -m <model>` runs six small tasks (fix a failing test, add a function with a test, rename across files, find a config bug, a multi-file feature, a one-line change that must not touch anything else) headless in temp git repos and prints pass or fail with steps and tokens. `--task <id>` runs one. It needs a configured provider and spends real tokens.

## Brand assets

`assets/logo-dark.svg`, `assets/logo-light.svg` and `assets/icon.svg` hold the logo, its light-background version and the small icon. The terminal wordmark is a pixel grid in `src/config/branding.ts`.

## Naming and migration

azcode is the product and the command, made by Apzur. The old `azli` and `apzur` commands still work as aliases. Config lives in `~/.apzur` (override with `APZUR_HOME`). On first run an existing `~/.forge` folder is copied over, and `FORGE_HOME`, per-project `.forge/` and `.forgeignore` are still honoured as fallbacks.
