<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="azcode by Apzur" width="300">
  </picture>
</p>

<p align="center">
  <b>A local-first, multi-provider coding agent for your terminal.</b><br>
  Pure TypeScript · zero runtime dependencies · runs on Node 22.18+
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#using-the-tui">Using the TUI</a> ·
  <a href="#subagents">Subagents</a> ·
  <a href="#providers-and-routing">Providers</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="docs/images/tui-welcome.svg" alt="azcode startup screen with the azcode wordmark, model, mode and context" width="860">
</p>

## Highlights

- **Full-screen terminal UI** with a docked prompt, `@file` / `@folder` mentions, `/` commands, panels and mouse support.
- **Any OpenAI-compatible provider.** 50 providers in the catalog, free-tier presets, several keys per provider, and automatic failover on rate limits.
- **Subagents** that run in parallel or in the background, each in its own git worktree if you like. You can watch and stop them from `/agents`.
- **Safe by default.** Permission modes, a bash sandbox, snapshots before every edit (`/rewind`), and automatic checks after each change.
- **Sessions that survive.** An append-only JSONL session tree you can branch, fork and resume, plus project memory and three-tier context compaction.
- **AI-DLC workflow.** `/aidlc` runs a request through staged requirements, design and code generation, with approval gates.

---

## Quick start

**Requirements:** macOS or Linux, and [Node.js](https://nodejs.org) 22.18+.

```bash
# 1. Install it
npm install -g azcode

# 2. Give it a key for any provider (or run Ollama / LM Studio locally)
export GEMINI_API_KEY="your-key"     # or GROQ_API_KEY, OPENROUTER_API_KEY, ...

# 3. Start it in your project
azcode
```

To try it without installing, run `npx azcode`. To run it from the source code, see [Development](#development).

You can also add providers and keys from inside the TUI with `/providers`.

### Command line

```bash
azcode [options]                                     # interactive TUI
azcode -p "<prompt>" [--output-format text|json|stream-json]
azcode providers [list|refresh]
azcode router [status|probe [provider/model]|reset]
```

| Flag | Description |
| :--- | :--- |
| `-p, --prompt <text>` | Run one task without the TUI and exit |
| `--output-format <fmt>` | Output for `-p`: `text` (default), `json`, or `stream-json` (NDJSON events) |
| `-c, --continue` | Resume the latest session for this folder |
| `--session <id>` | Resume a session by id |
| `--provider <id>` / `-m, --model <id>` | Choose the provider and model |
| `--permission-mode <mode>` | `plan`, `manual`, `accept-edits` or `auto` |
| `--max-steps <n>` | Step cap for `-p` runs (default 200, `0` for none) |
| `--aidlc` | With `-p`: run the AI-DLC workflow (needs `--auto-approve`) |
| `--auto-approve` | Let the model answer AI-DLC questions and approve gates; logged in the audit |
| `-v, --version` / `-h, --help` | Version and help |

---

## Screenshots

<table>
  <tr>
    <td width="50%"><b>Edit, verify, report</b><br>Tool calls show as cards with their duration; edits show a diff.<br><br><img src="docs/images/tui-conversation.svg" alt="A finished turn: read_file, edit_file with a diff, bash, then the final report"></td>
    <td width="50%"><b>Permission prompt</b><br><code>y</code> once, <code>a</code> for the session, <code>n</code> to deny.<br><br><img src="docs/images/tui-permission.svg" alt="Permission prompt for bash(bun run lint)"></td>
  </tr>
  <tr>
    <td><b>Subagents at work</b><br>The prompt box shows how many are running and queued.<br><br><img src="docs/images/tui-agents-running.svg" alt="Four background subagents, with the prompt box showing 3 running and 1 queued"></td>
    <td><b><code>/agents</code> panel</b><br>See every subagent, open one, or stop it with <code>x</code>.<br><br><img src="docs/images/tui-agents-panel.svg" alt="The /agents panel listing three running subagents and one stopped"></td>
  </tr>
  <tr>
    <td><b>Subagent detail</b><br>Its task, recent tool calls, report and transcript.<br><br><img src="docs/images/tui-agents-detail.svg" alt="Detail view of one subagent with its task and recent tool calls"></td>
    <td><b>Slash commands</b><br>Type <code>/</code> for commands or <code>@</code> for files.<br><br><img src="docs/images/tui-slash-menu.svg" alt="Slash command menu"></td>
  </tr>
  <tr>
    <td><b>Model picker</b> (<code>Ctrl+P</code>)<br><br><img src="docs/images/tui-model-picker.svg" alt="Model picker docked above the prompt"></td>
    <td><b>Providers and keys</b> (<code>/providers</code>)<br><br><img src="docs/images/tui-providers.svg" alt="Provider and API key manager"></td>
  </tr>
  <tr>
    <td><b>AI-DLC questions</b><br>Answer with a letter, the arrow keys or a click.<br><br><img src="docs/images/tui-aidlc-questions.svg" alt="AI-DLC question panel with three answer options"></td>
    <td><b>AI-DLC approval gate</b><br><br><img src="docs/images/tui-aidlc-gate.svg" alt="AI-DLC approval gate with Approve and Request changes"></td>
  </tr>
</table>

---

## Using the TUI

### Keyboard

| Key | Action |
| :--- | :--- |
| `Esc` | Close a popup or panel, or cancel the running turn (including background subagents) |
| `Shift+Tab` | Cycle permission mode: `plan` → `manual` → `accept-edits` → `auto` |
| `Ctrl+P` | Model picker |
| `Ctrl+O` | Show or hide thinking and full tool output |
| `PgUp` / `PgDn` / wheel | Scroll the conversation (`End` jumps to the bottom) |
| `Alt+Enter` / `Shift+Enter` | New line in the prompt |
| `↑` / `↓` | Move in popups and panels, or walk prompt history |
| `Ctrl+U` | Clear the prompt |
| `Ctrl+C` | Cancel the running turn; press twice to exit when idle |

**Typing while it works** queues a steering message that is sent before the model's next step.

**Mouse.** The wheel scrolls the conversation and any open list. Click a permission choice, a model, a session, a provider or a suggestion to pick it. Hold Shift (or Option) to select text.

**Mentions.** Type `@` to fuzzy-search files and folders in the current directory. It respects `.gitignore` and `.apzurignore`. File contents or folder listings are attached when you send.

### Slash commands

| Command | Purpose |
| :--- | :--- |
| `/model` | Model picker (`Enter` use, `c` compaction model, `f` favorite, `r` refresh) |
| `/providers [add\|list\|test\|remove]` | Manage providers and API keys |
| `/router [status\|pools\|probe\|reset]` | Routes, remaining quota, cache hit rate, tool support probes |
| `/mode [plan\|manual\|accept-edits\|auto]` | Set or cycle the permission mode |
| `/agents` | See, inspect and stop subagents |
| `/sessions`, `/resume` | Session history: filter, multi-select with `Space`, delete with `d`, resume with `Enter` |
| `/tree` | Browse the session tree and move HEAD to any earlier point |
| `/fork` | Copy the current branch into a new session |
| `/compact [focus]` | Compact the context now, optionally with a focus |
| `/context` | Token usage and window size |
| `/rewind [nodeId]` | Restore files from before the last (or a given) turn |
| `/aidlc <request>` | Run the AI-DLC workflow; `/aidlc resume` continues a saved run |
| `/commit`, `/pr` | Prompts for a focused commit or a PR description (override in `.apzur/commands/`) |
| `/memory` | Show the loaded `AGENTS.md`, `USER.md` and `MEMORY.md` |
| `/init` | Create a starter `AGENTS.md` |
| `/clear`, `/help`, `/exit` | New session, help, save and quit |

Custom commands: put `<name>.md` in `.apzur/commands/` and it shows up as `/<name>`.

---

## Subagents

The agent delegates with the `task` tool. Built-in profiles are `explore` (fast, read-only), `general` and `reviewer` (reads `git diff` and reports problems).

- **Parallel and background.** Up to 3 run at once and the rest queue. `background: true` returns an id that `task_output` reads, waits on or cancels.
- **Isolation.** `isolation: "worktree"` runs a subagent in its own git worktree on an `apzur/agent-*` branch, kept only if it changed files.
- **Seeing them.** While any are active, the prompt box shows `⧉ 3 subagents running · 1 queued · /agents`.
- **Managing them.** `/agents` lists every subagent in the session with status, time, tool calls and tokens. `Enter` opens one (recent activity, report, transcript path); `x` stops it, even while queued. `Esc` on the main turn stops them all.
- **Shared memory.** The `shared_memory` tool is a task-scoped blackboard shared by the main agent and its subagents.

---

## AI-DLC workflow

`/aidlc <request>` runs a request through a built-in version of the [AI-DLC 1.x](https://github.com/awslabs/aidlc-workflows) workflow. The model does the work inside each stage; the code runs the stages in order, checks each output file, collects your answers, stops at an approval gate after each stage, and saves state so `/aidlc resume` can continue.

| Phase | Stages |
| :--- | :--- |
| Inception | Workspace Detection, Reverse Engineering (existing code), Requirements Analysis, User Stories*, Workflow Planning, Application Design*, Units Generation* |
| Construction | Per unit: Functional Design*, NFR Requirements*, NFR Design*, Infrastructure Design*, Code Generation; then Build and Test |
| Operations | Placeholder, as in AI-DLC 1.x |

<sub>* conditional: earlier stages decide whether it runs, and you can override that at the Workflow Planning gate.</sub>

- **Gates:** `a` approves, `c` asks for changes (the stage re-runs with your note), `Esc` cancels.
- **Files:** documents, state and `audit.md` go in `aidlc-docs/`; code goes in the workspace. Documentation stages can only write inside `aidlc-docs/` and run read-only shell commands.
- **Headless:** `azcode -p "<request>" --aidlc --auto-approve` runs the whole workflow, marking each automatic decision in `audit.md`.
- **Your own prompts:** `<stage-id>.md` or `<stage-id>.plan.md` in `.apzur/aidlc/` or `~/.apzur/aidlc/` replaces a stage's prompt.

Design notes: [docs/AIDLC_PROGRESS.md](docs/AIDLC_PROGRESS.md).

---

## Tools and safety

| Tool | Writes | What it does |
| :--- | :---: | :--- |
| `read_file`, `list_dir`, `glob`, `grep` | No | Read with line numbers; list folders; `.gitignore`-aware file and regex search |
| `write_file` | Yes | Atomic write that keeps file mode and symlinks; overwriting needs a prior read |
| `edit_file`, `multi_edit` | Yes | Exact string replacement with a uniqueness check, tolerant of quote, dash and indentation differences; returns a diff ([how it compares](docs/EDIT_TOOLS.md)) |
| `bash`, `bash_output`, `bash_kill` | Yes* | Shell with a persistent `cwd`, live output, background jobs and process-group kill |
| `web_fetch` | No | Fetch a page as text |
| `task`, `task_output` | – | Start subagents and read their results |
| `todo_write`, `ask_user`, `exit_plan_mode` | No | Track steps, ask you a question, leave plan mode |
| `recall` | No | Search this project's past sessions, or read one's digest (first request, last answer, files, open todos) |
| `memory_write`, `shared_memory` | Yes | Project `MEMORY.md` / user `USER.md`, and the subagent blackboard |

<sub>* In `auto` mode, read-only shell commands (`ls`, `cat`, `git status`, `rg`, …) run without asking.</sub>

### Permission modes

| Mode | Behaviour |
| :--- | :--- |
| `plan` | Read-only. No edits or shell changes |
| `manual` | Asks before every tool that writes |
| `accept-edits` (default) | Edits are approved; shell commands ask |
| `auto` | Workspace edits and read-only shell commands are approved; other commands ask |

Allow or deny rules such as `bash(git status*)` go in `settings.json`.

### Guardrails

- **Checkpoints.** Files are snapshotted before every write or edit, so `/rewind` restores them (and removes new ones). In a git repo, changes made by `bash` are restored too.
- **Bash sandbox.** On by default where available (seatbelt on macOS, bubblewrap on Linux), for foreground and background commands and the automatic checks. Writes are limited to the workspace, temp folders and package caches. Network is not limited. Turn it off with `"sandbox": false` in `~/.apzur/settings.json`.
- **Automatic checks.** After a turn that edited files, the project's checks run (`check`, `typecheck`, `lint`, `test` from `package.json`, or `Cargo.toml` / `go.mod`) and failures go back to the model, at most twice. If the agent changed the `package.json` scripts, running them needs the same approval as `bash`. Set `"verify"` in `~/.apzur/settings.json` to change or disable this.
- **Loop guard.** There is no step limit by default. Repeated identical calls or repeated failures add a corrective note, and after 3 notes without progress the turn stops for you. Caps: `limits.agent.maxStepsPerTurn` and `maxTokensPerTurn`.
- **Secrets.** Reading or searching files such as `.env` or SSH keys asks first, in every mode. Folder searches leave them out and say so. API keys in tool output are redacted.
- **Hooks** (global settings only): `preToolUse`, `postToolUse`, `userPromptSubmit`, `stop`. Exit code 2 blocks.
- **Problems** with settings or state files are shown as warnings and logged to `~/.apzur/problems.log`; corrupt files are moved aside, never overwritten.

---

## Providers and routing

azcode talks to any OpenAI-compatible `/v1/chat/completions` endpoint.

| Preset | Endpoint | Key | Notes |
| :--- | :--- | :--- | :--- |
| `gemini` | `generativelanguage.googleapis.com/v1beta/openai/` | `GEMINI_API_KEY` | 1M-context Flash models, free tier |
| `groq` | `api.groq.com/openai/v1` | `GROQ_API_KEY` | Fast free tier |
| `openrouter` | `openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | `:free` models |
| `nvidia-nim` | `integrate.api.nvidia.com/v1` | `NVIDIA_API_KEY` | NVIDIA developer endpoints |
| `cohere` | `api.cohere.ai/compatibility/v1` | `COHERE_API_KEY` | Trial key |
| `ollama` / `lmstudio` / `vllm` | `localhost` | None | Local inference |

The full catalog (`src/providers/catalog.ts`) has 50 providers, including Cerebras, Mistral, GitHub Models, SambaNova, Hugging Face and Cloudflare Workers AI. Community relays are off until you enable them.

- **Keys** come from environment variables or `~/.apzur/credentials.json` (mode `0600`). Several keys per provider work: `GROQ_API_KEY=key1,key2`.
- **Auto routing.** The default model `auto` picks the best available route and pins it per conversation to keep the prompt cache warm. It fails over only when that route stops working: same model on another key, then another provider, then the same tier, then a lower tier. Pools: `auto`, `auto:fast`, `auto:long`, plus your own.
- **Quota tracking.** `~/.apzur/router-state.json` tracks requests and tokens per model and key, learns real limits from responses, and skips routes that cannot fit the prompt.
- **Tools on any model.** Tool schemas are adapted per provider, and models without native tool calling use a text protocol. `azcode router probe` tests each model.
- **Status.** `/router` or `azcode router status` shows every route with its state, quota and cache hit rate.

---

## Sessions and memory

**Session tree.** Every turn, tool result and compaction is appended to `~/.apzur/sessions/<project>/<session-id>.jsonl`. Each line has an `id` and `parentId`, so the file is crash-safe and branchable: `/tree` moves HEAD to any earlier point (even before a compaction), `/fork` copies a branch, and `/sessions` resumes or deletes sessions.

**Memory loaded at start:**

1. `~/.apzur/AGENTS.md`: your global instructions
2. `AGENTS.md` (or `CLAUDE.md`) from the git root down to the working folder; `@file.md` lines import other files
3. `~/.apzur/USER.md`: preferences the agent saved about you
4. `~/.apzur/projects/<id>/MEMORY.md`: project notes the agent saved (capped at 200 lines / 25 KB)
5. A generated **Project state** block, rebuilt at the start of every turn (at most 60 lines / 6 KiB; marked as possibly stale, untrusted data): git branch and uncommitted files, recent commits, this project's recent threads and their open todos, the AI-DLC stage and running background commands.

**Progress log.** After a turn that changed files, completed a todo or failed its checks, azcode adds or refreshes one line for the session under `## Recent work` in `MEMORY.md` (newest 12 kept), tagged `(t:abcd1234)`. Turn it off with `{"memory": {"recordProgress": false}}` in settings. The agent can look up earlier sessions with the read-only `recall` tool. The desktop app shares these files and the same formats.

## Context compaction

1. **Prune** at 60% of the window, at no cost: duplicate reads are dropped, resolved errors collapsed and old verbose output trimmed.
2. **Summarize** at 75% (or with `/compact`): older turns become a structured summary of intent, files, decisions, dead ends, test status and the next step. The recent tail is kept as is.
3. **Reconcile:** the list of modified files and live `git status` are appended, so changes are never forgotten.

If usage stays above 85% after two compactions, it stops and asks you to switch models or `/clear`. A context-length error mid-turn triggers an emergency compaction and one retry.

---

## Configuration

Settings live in `~/.apzur/settings.json` (global) and `.apzur/settings.json` (per project). Every limit has a default in `src/config/limits.ts`.

```json
{
  "permissionMode": "accept-edits",
  "permissions": { "allow": ["bash(git status*)", "bash(bun test*)"], "deny": [] },
  "mcpServers": { "files": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] } },
  "limits": {
    "agent": { "maxStepsPerTurn": 0 },
    "compaction": { "compactThresholdRatio": 0.75, "pruneThresholdRatio": 0.6 },
    "tools": { "readFileDefaultLines": 250, "bashDefaultTimeoutMs": 120000 }
  }
}
```

`permissionMode`, `permissions`, `mcpServers`, `hooks`, `sandbox`, `verify` and `allowedDirs` are honoured only in the global file, since they control what runs on your machine; a project file can still tune `limits` and add `permissions.deny` rules. Every model call is logged to `~/.apzur/usage.jsonl`.

**Branding.** The name, version, colours and the pixel wordmark all come from `BRAND` in `src/config/branding.ts`. Logo files are in `assets/` (`logo-dark.svg`, `logo-light.svg`, `icon.svg`).

---

## Development

You need [Bun](https://bun.sh) to build and test.

```bash
git clone https://github.com/Shashi-Madushan/ApzurCode.git
cd ApzurCode
bun install
bun run dev                # start the TUI from source
npm link                   # or make `azcode` run this copy; run `bun run build` after each change
```

```text
bin/azcode.ts        CLI entry point (TUI, -p, providers and router commands)
src/core/            agent loop, events, headless runner, profiles, verify, worktrees
src/tui/             app, header, chat view, panels (model, providers, sessions, agents, AI-DLC)
src/providers/       catalog, registry, router, quota ledger, SSE parser
src/tools/           file, shell, search, web, task and memory tools, permissions, sandbox
src/context/         token counting, pruning, compaction
src/session/         JSONL session store and tree
src/aidlc/           AI-DLC stages, driver, state and audit
src/memory/, src/mcp/, src/config/
tests/unit/, tests/integration/, tests/tui/, tests/eval/
```

```bash
bun run check              # typecheck + unit, integration and TUI tests
bun test                   # unit tests
bun run test:integration   # real agent against a scripted local provider, no keys needed
bun run eval -- --provider <id> -m <model>   # six small tasks against a real model
scripts/screenshots/run.sh                   # regenerate the screenshots in docs/images
```

**Release.** Set the same version in `package.json` and `src/config/branding.ts`, then run `npm publish`. It runs all the checks and builds `dist/azcode.js` first.

<p align="center">
  <img src="docs/images/tui-narrow.svg" alt="Compact header in a 70 column terminal" width="480"><br>
  <sub>Narrow terminals get a compact header and shorter hints.</sub>
</p>

**Names.** azcode is made by Apzur. The older `azli` and `apzur` commands still work. Config lives in `~/.apzur` (override with `APZUR_HOME`).
