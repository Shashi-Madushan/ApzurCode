# CLI Coding Agent — Product Requirements Document (PRD) & System Design

> Status: original specification; some file names are out of date. The current audit is [docs/AGENT_AUDIT.md](docs/AGENT_AUDIT.md).

> **Document Purpose:** Implementation-ready specification for building a local-first, multi-provider CLI coding agent in TypeScript with session tree memory, full file/bash tool execution, automatic context compaction, OpenAI-compatible provider management (optimized for free-tier LLM inference endpoints), and an interactive model selector.

---

## 1. Executive Summary & Product Vision

Modern terminal coding agents—such as [Claude Code](https://code.claude.com/docs/en/how-claude-code-works), [OpenCode](https://github.com/anomalyco/opencode), [Gemini CLI](https://github.com/google-gemini/gemini-cli), [Codex CLI](https://github.com/openai/codex), and [Pi (`pi-mono`)](https://github.com/earendil-works/pi)—have converged on a clear architectural pattern: a thin, deterministic **agentic harness** wrapping an LLM reasoning loop with local filesystem/shell tools, crash-safe session persistence, and proactive context-window management.

However, most mainstream CLI agents are either locked to a single paid vendor or treat free-tier OpenAI-compatible inference providers as second-class citizens—failing on strict rate limits (`429` RPM/TPM caps), inconsistent streaming tool-call formats, or missing model metadata.

**Vision:** Build a fast, extensible, local-first CLI coding agent (working name: **`azli`**) in **pure TypeScript** that:
1. Delivers a complete, reliable **Read / Write / Edit / Search / Bash** coding loop with safety permissions and file-level undo checkpoints.
2. Persists conversations as an **append-only JSONL session tree** with cross-session memory (`AGENTS.md` + `MEMORY.md`) so users can resume, branch, and recover from any point.
3. Implements a **multi-tier automatic context compaction pipeline** designed to prevent quadratic token growth, context rot, and artifact tracking loss across long sessions.
4. Treats **multi-provider & OpenAI-compatible endpoints** as a first-class primitive—with built-in presets for permanent free-tier inference APIs (Google Gemini, Groq, OpenRouter, NVIDIA NIM, Cloudflare Workers AI, Cohere, OVHcloud, local Ollama/LM Studio/vLLM), live `/v1/models` discovery, per-provider rate-limit tracking, and automatic `429` failover chains.
5. Provides a responsive **interactive model selector (`/model`)** and terminal UI (TUI) plus headless scripting mode (`-p`, `--output-format stream-json`).

---

## 2. Research Synthesis: How Production CLI Coding Agents Are Built

Before finalizing requirements, we analyzed leading open-source and commercial terminal coding agents alongside 2025–2026 research on edit interfaces and context compaction.

| Dimension | [Claude Code](https://code.claude.com/docs/en/how-claude-code-works) | [OpenCode](https://github.com/anomalyco/opencode) | [Pi (`pi-mono`)](https://github.com/useopencompany/agent-engineering-radar/blob/main/research/agent-engineering/pi-mono.md) | [Gemini CLI](https://github.com/google-gemini/gemini-cli) | **Design Decision for `azli`** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Core Loop** | Gather context → Act → Verify; `Esc` interrupt + queued steering | Dual built-in agents (`build` vs `plan` via `Tab`) + subagents | Minimalist loop; distinct steering vs follow-up queues; transactional tool batches | ReAct tool loop; interactive TUI + headless `-p` / `stream-json` | Single transparent loop with `build`/`plan` modes, `Esc` abort, and mid-turn steering queue |
| **Session Storage** | Plaintext JSONL per directory (`~/.claude/projects/`), resume & fork | Local-first session store + optional local Hono HTTP/SSE server | **Append-only JSONL tree** (`id` + `parentId`) with `/tree` visual navigation | Checkpointing & session resume | **Append-only JSONL tree** (`id`/`parentId`) for crash safety and non-destructive branching |
| **Persistent Memory** | `CLAUDE.md` / `AGENTS.md` + auto-loaded `MEMORY.md` (first 200 lines / 25KB) | `AGENTS.md` project instructions | File-based extensions & `AGENTS.md` | `GEMINI.md` context files | Project `AGENTS.md` + auto-loaded `~/.apzur/projects/<hash>/MEMORY.md` (capped at 200 lines / 25KB) |
| **Context Compaction** | Auto-compact near limit + `/compact [focus]` + thrashing error guard | Session compaction | Lossy `/compact` backed by recoverable JSONL tree | Token caching & context management | **3-Tier Pipeline**: deterministic structural pruning → structured anchored summary at 75% → git artifact reconciliation |
| **Safety & Undo** | Pre-edit file snapshots (`/rewind`), 4 permission modes (`Manual`, `Accept edits`, `Plan`, `Auto`) | `plan` mode denies edits & asks before bash | Minimal core; security via container/extensions | Sandboxing & Trusted Folders | Pre-edit snapshots (`/rewind`) + 4 permission modes (`plan`, `manual`, `accept-edits`, `auto`) + allow/deny rules |
| **Provider Layer** | Anthropic-only | Multi-provider + custom OpenAI-compatible endpoints | Modular `pi-ai` provider layer | Google OAuth / Gemini API / Vertex AI | **Native OpenAI-Compatible Core** + Anthropic adapter + free-tier preset registry & `429` failover |

### Key Empirical Findings Incorporated Into This Design
1. **Context Compaction Must Preserve Artifact State:** In [Factory.ai's compression study](https://factory.com/articles/coding-agent-context-compaction) across 36,611 engineering messages, *artifact tracking* (remembering which files were modified) was the weakest dimension across all summarization methods (scoring 2.19–2.45/5.0). Our design therefore uses **structured section templates** AND **reconciles the compaction summary against the live git working tree / file-change ledger**.
2. **Compact Early (70–75%), Prune Deterministically First, and Protect Prompt Caches:** Per [Zylos Research on long-running agent compaction](https://zylos.ai/research/2026-04-21-agent-context-compaction-long-running-sessions/), triggering compaction at ~75% prevents "context anxiety" and leaves output headroom for high-fidelity summaries; deduplicating repeated file reads and purging resolved errors saves 15–30% tokens for free before any LLM summary call; and keeping the system prompt prefix byte-for-byte stable (moving timestamps/dynamic state into the latest user turn) preserves prompt caching.
3. **Edit Tool Format Directly Controls Reliability Across Open-Weight Models:** Research on [harness edit interfaces](https://levelup.gitconnected.com/harness-engineering-apply-patch-vs-str-replace-vs-unified-diff-the-edit-format-as-a-harness-92ce33b45c1d) and [adaptive code editing](https://arxiv.org/html/2604.26102v2) shows that `apply_patch` fails outside GPT-trained models and unified diffs fail on line-number drift, while **`str_replace` (exact search/replace)** paired with **whole-file `write_file`** for new files or heavy refactors provides the highest cross-model reliability—especially across heterogeneous free-tier models.

---

## 3. Product Requirements Document (PRD)

### 3.1 Target Users & Goals
- **Primary User:** Solo developers, indie hackers, and engineers building in the terminal who want Claude Code / OpenCode-grade agentic coding without vendor lock-in.
- **Core Goal:** Enable seamless switching across free-tier cloud inference providers, paid frontier APIs, and local models (Ollama/LM Studio/vLLM) inside one unified, resilient coding harness.

### 3.2 Functional Requirements

#### FR-1: CLI & Interactive Terminal UI (TUI)
- **FR-1.1 Interactive Mode (`azli`):** Full-screen or streaming terminal UI displaying active provider/model, live context window utilization bar (`42.1K / 128K [33%]`), token/request counters, streaming assistant responses (including collapsible reasoning/thinking blocks), collapsible tool-call cards with syntax-highlighted diffs, and an input prompt with multiline editing and `/` slash-command autocomplete.
- **FR-1.2 Interrupt & Steer:** Pressing `Esc` immediately cancels an in-flight LLM stream or running shell command via `AbortController`. Typing and submitting a message while tools are executing queues it as a **steering message** injected before the next LLM turn.
- **FR-1.3 Headless / Scripting Mode:** Support `azli -p "<prompt>"` with `--output-format text | json | stream-json` (NDJSON events) and `--non-interactive` / `--permission-mode` flags for CI/CD and shell pipelines.
- **FR-1.4 Built-in Slash Commands:** `/model`, `/provider`, `/compact [focus]`, `/context`, `/resume`, `/fork`, `/tree`, `/rewind`, `/mode <plan|manual|accept-edits|auto>`, `/memory`, `/init`, `/clear`, `/help`.

#### FR-2: Multi-Provider LLM Engine & OpenAI-Compatible Endpoints
- **FR-2.1 Universal OpenAI-Compatible Adapter:** Connect to any `/v1/chat/completions` endpoint with configurable `baseUrl`, `apiKey` (literal, env var reference, or optional/none for anonymous/local endpoints), custom HTTP headers, and per-provider compatibility flags (e.g., `max_tokens` vs `max_completion_tokens`, `developer` vs `system` role, strict tool-schema support).
- **FR-2.2 Built-in Free-Tier & Local Provider Presets:** Ship pre-configured templates (users only supply an API key where required) for major free-tier and local OpenAI-compatible endpoints documented in [awesome-free-llm-apis](https://github.com/mnfst/awesome-free-llm-apis) and [Claude-Mem / NeuroLink provider guides](https://docs.claude-mem.ai/usage/openai-compatible-provider):
  - Google Gemini (AI Studio OpenAI-compatible endpoint)
  - Groq
  - OpenRouter (including `:free` models & `openrouter/free`)
  - NVIDIA NIM
  - Cloudflare Workers AI
  - Cohere (OpenAI compatibility endpoint)
  - OVHcloud AI Endpoints (anonymous tier or keyed)
  - Kilo Code Gateway
  - Local servers: Ollama, LM Studio, vLLM, llama.cpp
- **FR-2.3 Custom Provider Onboarding:** Interactive `/provider add` wizard and CLI subcommands (`azli provider add|list|test|remove`) that validate connectivity via `GET /v1/models` (or a minimal probe request) and persist credentials securely (`0600` file permissions or env var references).
- **FR-2.4 Free-Tier Rate-Limit Awareness & Failover Chains:** Track per-provider RPM/TPM/RPD usage and `Retry-After` headers locally. On HTTP `429` or `503`, apply exponential backoff with jitter or automatically fail over to the next configured provider/model in a user-defined **fallback chain** (inspired by [free-llm-router](https://github.com/waseemnasir2k26/free-llm-router)).

#### FR-3: Interactive Model Selector & Capability Registry
- **FR-3.1 Live Model Discovery:** Query `GET {baseUrl}/models` on demand (`/model refresh`) and merge with a local capability registry (`models-catalog.json`) supplying `contextWindow`, `maxOutputTokens`, `supportsTools`, `supportsStreaming`, `supportsReasoning`, `supportsVision`, and `freeTier` badges.
- **FR-3.2 Fuzzy Searchable Model Picker (`/model`):** Keyboard-navigable TUI modal with fuzzy search across provider + model ID, filtering by tags (`free`, `local`, `tools`, `reasoning`, `favorites`), pinning favorite models, and instant mid-session switching without losing conversation state.
- **FR-3.3 Role-Based Model Assignment:** Allow users to configure distinct models for:
  - `primary`: main coding & reasoning loop
  - `compaction`: fast/cheap/large-context model for context summarization (e.g., Gemini Flash or Groq)
  - `fallback[]`: ordered failover list when `primary` hits `429` rate limits

#### FR-4: Core Coding Tool Suite
- **FR-4.1 File Read (`read_file`):** Read file contents with `offset` (1-indexed line) and `limit`, returning line-numbered output (`12 | code...`), binary-file detection, and byte/line truncation guards.
- **FR-4.2 File Write (`write_file`):** Create new files or perform full-file rewrites (automatically creating parent directories), preceded by a checkpoint snapshot if the file already exists.
- **FR-4.3 Surgical File Edit (`edit_file`):** Exact search-and-replace (`old_string` → `new_string`, optional `replace_all`) with mandatory uniqueness verification, optional normalized-whitespace rescue (with explicit warning), and unified diff output returned to the TUI and model.
- **FR-4.4 Codebase Search (`glob` & `grep`):** Fast file discovery (`glob` respecting `.gitignore`) and content regex search (`grep` powered by bundled/system `ripgrep` with fallback to pure JS search), returning capped, relevance-sorted matches.
- **FR-4.5 Shell Execution (`bash`):** Execute shell commands in a persistent working directory with configurable timeout (default 120s), live stdout/stderr streaming to the TUI, combined head+tail output truncation (preserving error tracebacks at the tail), exit code reporting, and `AbortController` cancellation support.
- **FR-4.6 Memory Tool (`memory_write`):** Explicit tool allowing the agent to record durable project conventions, architecture decisions, and user preferences directly into `MEMORY.md` on write (rather than waiting for compaction).

#### FR-5: Session Memory, Persistence & Branching
- **FR-5.1 Append-Only JSONL Session Tree:** Every message, tool call, tool result, compaction event, and model-switch event is immediately appended to `~/.apzur/sessions/<project-hash>/<session-id>.jsonl` with `id` and `parentId`.
- **FR-5.2 Session Management:** Support `azli --continue` (resume most recent session for CWD), `azli --resume` (interactive picker), `/fork` (branch from current or earlier node into a new branch/session), and `/tree` (visual ASCII branch selector to jump back before a bad turn or compaction).
- **FR-5.3 Cross-Session Project Context:** Automatically load `AGENTS.md` (and fallback to `CLAUDE.md` if present) from repository root + `~/.apzur/AGENTS.md` global instructions + project `MEMORY.md` (capped at 200 lines or 25KB).

#### FR-6: Automatic Context Compaction
- **FR-6.1 Live Token Accounting:** Track exact `prompt_tokens` / `completion_tokens` from provider responses; fall back to local token estimation (`~chars / 3.8` or BPE tokenizer) when a provider omits usage fields.
- **FR-6.2 Three-Tier Compaction Pipeline:**
  1. **Tier 1 (Zero-Cost Structural Pruning):** Before hitting the compaction threshold, deterministically deduplicate repeated `read_file` outputs for unchanged files, collapse resolved tool error traces, and truncate aged verbose tool outputs beyond a recency window.
  2. **Tier 2 (Structured Anchored Summarization):** Automatically trigger at **75%** of `effectiveWindow` (`contextWindow - reservedOutputTokens`, configurable), preserving the system prompt and the most recent `N` turns (default 6 messages / ~15% budget) verbatim while summarizing older turns into a strict structured template.
  3. **Tier 3 (Ground-Truth Artifact Reconciliation):** Append a deterministic repository state block (`git status --short`, modified files ledger from tool history) to the compacted summary so the agent never hallucinates file state.
- **FR-6.3 Compaction Controls & Thrashing Guard:** Support manual `/compact [custom focus instructions]`, emit a visible compaction marker in the TUI, retain full pre-compaction history in the JSONL tree (recoverable via `/tree`), and halt auto-compaction with a clear error if context exceeds 85% immediately after 2 consecutive compactions (thrashing protection).

#### FR-7: Safety, Permissions & Checkpointing
- **FR-7.1 Permission Modes:** `plan` (read-only; blocks writes/edits/mutating bash), `manual` (prompts before every file write/edit and bash command), `accept-edits` (auto-approves file edits in project workspace; prompts for bash), `auto` (auto-approves workspace edits and safe read-only bash; prompts/blocks high-risk destructive shell commands).
- **FR-7.2 Granular Rules:** Project and global `.apzur/settings.json` allow/deny glob patterns (e.g., auto-allowing test runners and read-only git commands while denying destructive deletes or force pushes).
- **FR-7.3 File Checkpoints & `/rewind`:** Before any `write_file` or `edit_file` modifies disk, store a content-addressed snapshot linked to the session node ID. `/rewind` restores modified files to any prior turn's snapshot cleanly.

#### FR-8: Extensibility (Phase 2 / Optional in v1)
- **FR-8.1 MCP Client Support:** Connect to local `stdio` Model Context Protocol servers configured in `.apzur/mcp.json`, deferring full tool schemas until needed to avoid bloating context.
- **FR-8.2 Custom Slash Commands:** Load reusable markdown prompt templates from `.apzur/commands/*.md`.

### 3.3 Non-Functional Requirements
- **Startup Time:** Cold start to interactive prompt in `< 250ms` (using Bun or bundled ESM on Node 22+).
- **Crash Safety:** Every turn/tool event flushed immediately via append-only JSONL writes; terminal crash loses at most the currently streaming token.
- **Security:** API keys stored in environment variables or `~/.apzur/credentials.json` with `0600` permissions; never logged to session JSONL or telemetry; path traversal outside workspace root requires explicit confirmation.
- **Portability:** Works natively on macOS and Linux (with WSL support on Windows); zero mandatory external databases or Docker dependencies.

### 3.4 Out of Scope (v1)
- Hosted cloud execution VMs or remote browser UI proxy.
- Built-in vector database / embedding RAG server (structured `MEMORY.md` + `ripgrep` covers v1).
- IDE extensions (VS Code / JetBrains plugins).

---

## 4. System Design & Architecture

### 4.1 High-Level Architecture

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│                          PRESENTATION LAYER                                  │
│  ┌────────────────────────────────────┐  ┌────────────────────────────────┐  │
│  │ Interactive TUI (Ink / React CLI)  │  │ Headless CLI (-p / stream-json)│  │
│  │ • Chat stream & diff renderer      │  │ • Non-interactive runner       │  │
│  │ • /model & /provider modals        │  │ • NDJSON event emitter         │  │
│  │ • Permission prompt & /tree view   │  │ • Exit codes for CI/scripts    │  │
│  └─────────────────┬──────────────────┘  └───────────────┬────────────────┘  │
└────────────────────┼─────────────────────────────────────┼───────────────────┘
                     │        EventBus (Typed Async Events)│
┌────────────────────▼─────────────────────────────────────▼───────────────────┐
│                          AGENT RUNTIME (CORE)                                │
│  ┌──────────────────────┐   ┌───────────────────────┐   ┌─────────────────┐  │
│  │ Agentic Loop Engine  │◄─►│ Context & Compaction  │◄─►│ Session Tree &  │  │
│  │ • Turn state machine │   │ • Token budgeter      │   │ Memory Store    │  │
│  │ • Abort & Steer queue│   │ • Tier 1 Pruner       │   │ • JSONL DAG     │  │
│  │ • Tool batch runner  │   │ • Tier 2 Summarizer   │   │ • AGENTS.md     │  │
│  │ • Loop detector      │   │ • Tier 3 Git Reconcile│   │ • MEMORY.md     │  │
│  └──────────┬───────────┘   └───────────────────────┘   └─────────────────┘  │
│             │                                                                │
│  ┌──────────▼───────────────────────┐   ┌─────────────────────────────────┐  │
│  │ Tool Runtime & Permission Engine │   │ LLM Provider & Router Layer     │  │
│  │ • Policy evaluator (allow/deny)  │   │ • OpenAI-Compatible SSE Client  │  │
│  │ • Pre-edit Checkpoint Manager    │   │ • Anthropic Native Adapter (opt)│  │
│  │ • Built-in Tools:                │   │ • Model Catalog & /v1/models    │  │
│  │   read, write, edit, glob, grep, │   │ • Rate-Limit Tracker (RPM/TPM)  │  │
│  │   bash, memory_write             │   │ • 429 Exponential Backoff &     │  │
│  │ • Optional MCP stdio Bridge      │   │   Fallback Chain Router         │  │
│  └──────────────────────────────────┘   └─────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────┘
                                     │
                 ┌───────────────────┴────────────────────┐
                 ▼                                        ▼
     Local Workspace & OS Shell              External / Local LLM Endpoints
     (fs, git, ripgrep, child_process)       (Groq, Gemini, OpenRouter, NIM,
                                              Cloudflare, Ollama, vLLM, etc.)
```

### 4.2 Implemented Tech Stack (Zero External Runtime Dependencies)
- **Language & Runtime:** TypeScript 5.x (strict mode) running natively on **Bun** and **Node.js 22+** with **zero external npm runtime dependencies**.
- **TUI Engine:** Custom zero-flicker alternate-screen ANSI TUI (`src/tui/`) using synchronized frame flushes (`\x1b[?2026h`), wrap-safe row positioning (`\x1b[?7l`), truecolor 24-bit pixel art (`▀`/`▄`), SGR mouse-wheel scrolling, CSI-u/ANSI key parsing, and floating overlay modals.
- **Single-Source Branding:** `src/config/branding.ts` controls CLI name, version, welcome text, accent RGB color, and 10×10 pixel-art logo from one place.
- **HTTP / SSE Streaming:** Native `fetch` + custom zero-dependency SSE (`text/event-stream`) parser with fragmented `tool_calls` delta reassembly, `<think>`/`reasoning_content` extraction, `Retry-After` parsing, and `AbortSignal` cancellation.
- **Diffing & Search:** Built-in unified diff builder in `edit_file`, pure-TS `.gitignore`-aware recursive `glob`, and regex `grep`.

### 4.3 Implemented Repository Structure

```text
cli-agent/
├── package.json
├── tsconfig.json
├── PRD_AND_SYSTEM_DESIGN.md
├── bin/
│   └── apzur.ts                      # CLI entrypoint (TUI, headless -p, providers CLI)
├── src/
│   ├── config/
│   │   ├── branding.ts               # Single source of truth for name, version, and pixel logo
│   │   ├── credentials.ts            # Secure API key resolution ($ENV or 0600 credentials.json)
│   │   ├── paths.ts                  # ~/.apzur/ and .apzur/ path resolution
│   │   └── settings.ts               # Merged global + project settings loader
│   ├── core/
│   │   ├── agent.ts             # Turn state machine, steering queue, loop guard, overflow recovery
│   │   ├── events.ts                 # Typed EventBus (stream, tool, compact, failover, error)
│   │   ├── headless.ts               # Non-interactive -p runner (text | json | stream-json)
│   │   ├── prompt-builder.ts         # Cache-stable system prefix + dynamic per-turn <env> tag
│   │   └── types.ts                  # Canonical Message, ToolCall, Usage, Session types
│   ├── providers/
│   │   ├── types.ts                  # LLMProvider, ProviderConfig, ModelSpec, ProviderHttpError
│   │   ├── openai-compat.ts          # Universal OpenAI-compatible SSE & tool-call client
│   │   ├── sse-parser.ts             # Resilient SSE chunk, tool_calls delta & <think> parser
│   │   ├── presets.ts                # Built-in free-tier & local presets + model capability catalog
│   │   ├── registry.ts               # Provider CRUD, /v1/models discovery, favorites, credential cleanup
│   │   ├── ledger.ts                 # Persistent quota ledger & cooldowns
│   │   └── router.ts                 # Retry, Retry-After backoff, and 429 fallback-chain router
│   ├── tools/
│   │   ├── types.ts                  # ToolDefinition, ToolResult, ToolExecutionContext
│   │   ├── registry.ts               # Tool registration, JSON schema export, permission dispatch
│   │   ├── permissions.ts            # 4 modes (plan/manual/accept-edits/auto) + glob allow/deny
│   │   ├── checkpoints.ts            # Content-addressed pre-edit snapshots & /rewind restore
│   │   ├── read-file.ts
│   │   ├── write-file.ts
│   │   ├── edit-file.ts              # str_replace + whitespace fallback + unified diff
│   │   ├── glob.ts
│   │   ├── grep.ts
│   │   ├── bash.ts                   # Persistent cwd shell, streaming, 16KB head+tail cap
│   │   └── memory-write.ts           # Writes durable facts to MEMORY.md
│   ├── context/
│   │   ├── token-counter.ts          # Token estimator, effective window & display formatting
│   │   ├── pruner.ts                 # Tier 1: read dedup, resolved error purge, aged output cap
│   │   ├── compactor.ts              # Tier 2: structured summary + Tier 3: git reconciliation
│   │   └── compaction-prompt.ts      # Anchored structured template prompt
│   ├── session/
│   │   ├── store.ts                  # Append-only JSONL DAG persistence & multi-session delete
│   │   ├── tree.ts                   # Branching, fork, ancestor path reconstruction, /tree render
│   │   └── project-memory.ts         # AGENTS.md / CLAUDE.md / MEMORY.md loader & /init
│   └── tui/
│       ├── app.ts                    # Full-screen TUI app, hotkeys, and overlay modal controllers
│       ├── header.ts                 # 3-column top header (Logo | Name & PWD | Model, Mode, Ctx)
│       ├── screen.ts                 # Synchronized alternate-screen buffer & wide-char width math
│       ├── keyparser.ts              # ANSI/VT100, CSI-u, Shift+Tab, mouse-wheel & paste parser
│       ├── suggestions.ts            # PWD-aware @file/@folder mentions & /command autocomplete
│       └── modals.ts                 # Non-destructive centered overlay modal compositor
└── tests/
    └── unit/
        ├── core.test.ts              # SSE, tools, checkpoints, pruner, session delete, 429 E2E
        └── tui.test.ts               # Keyparser, screen/header fit, PWD @mentions & /commands
```

---

## 5. Deep-Dive Subsystem Specifications

### 5.1 Agentic Execution Loop

The core loop executes deterministically inside `src/core/agent.ts`:

```text
User Input (or Steering Queue)
        │
        ▼
[1. Context Check] ──► Run Tier 1 Pruner; if tokens >= 75% effectiveWindow ─► Run Compactor
        │
        ▼
[2. Build Request] ──► Stable System Prefix + Active Tree Messages + Dynamic Turn Metadata
        │
        ▼
[3. Stream LLM via Router] ──► Emit text/thinking deltas to UI; assemble tool_calls
        │                      (On 429/503: backoff or failover to next model in chain)
        ▼
[4. Persist Assistant Node] ──► Append to JSONL session tree (id, parentId, usage)
        │
        ├── No tool_calls ──► Turn complete (return control to user)
        │
        └── Has tool_calls ──► [5. Permission Check & Tool Execution]
                                 • Read-only tools (read_file, glob, grep): run in parallel
                                 • Mutating tools (write_file, edit_file, bash): run serially
                                 • Before write/edit: capture file checkpoint
                                 • Append each tool_result node to JSONL
                                 • Drain steering queue if user sent mid-turn correction
                                 • Check max-step guard (default 25 steps) & identical-call loop guard
                                 └──► Loop back to [1. Context Check]
```

**Loop & Thrashing Protections:**
- **Identical Tool Call Guard:** If the model invokes the exact same tool + normalized arguments 3 consecutive times with identical errors, inject a system hint instructing the model to change approach or ask the user.
- **Interrupt Semantics (`Esc`):** Aborts the active `AbortController`. Any already-completed tool results in the batch are preserved; canceled tools record `{ status: "cancelled_by_user" }` so the conversation history stays valid (every `tool_call_id` must have a matching `tool` message—critical for OpenAI-compatible APIs that reject orphaned tool calls).

---

### 5.2 Multi-Provider LLM Adapter & Free-Tier Router

#### Canonical Internal Interface
All providers normalize into one internal streaming interface:

```ts
export interface LLMProvider {
  readonly id: string;
  streamChat(request: ChatRequest, signal: AbortSignal): AsyncGenerator<StreamEvent>;
  listModels(signal?: AbortSignal): Promise<DiscoveredModel[]>;
}

export type StreamEvent =
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call_delta"; index: number; id?: string; name?: string; argumentsDelta: string }
  | { type: "usage"; promptTokens: number; completionTokens: number; cachedTokens?: number }
  | { type: "done"; finishReason: "stop" | "tool_calls" | "length" | "content_filter" | "error" };
```

#### Handling OpenAI-Compatible Provider Quirks
Free and open-weight endpoints diverge subtly from OpenAI's reference spec. `openai-compat.ts` handles these via per-provider `quirks` flags:
1. **Fragmented Tool-Call Streams:** Some providers send `id` and `name` in chunk 0 and `arguments` across subsequent chunks; others omit `index` on single tool calls. The SSE assembler keys by `delta.index ?? 0` and concatenates `arguments` strings before `JSON.parse`.
2. **Reasoning / Thinking Tokens:** Support both `delta.reasoning_content` (DeepSeek, GLM, Qwen, vLLM, OpenRouter) and inline `<think>...</think>` tags parsed into `thinking_delta` events.
3. **Strict Message Alternation & Orphaned Tool Calls:** Providers like Gemini's OpenAI compatibility layer and Mistral reject consecutive `user` messages or assistant `tool_calls` without matching `role: "tool"` messages. A request normalizer runs immediately before HTTP dispatch to guarantee spec compliance.
4. **Token Limit Parameter Naming:** Support `max_tokens` (standard) vs `max_completion_tokens` (OpenAI reasoning models) via provider config.
5. **Models Without Native Tool Calling:** If `supportsTools === false`, warn the user in `/model` or optionally degrade to a structured prompt-based tool-call fallback.

#### Built-in Free-Tier & Local Provider Preset Registry
Endpoints and limits below are grounded in [mnfst/awesome-free-llm-apis](https://github.com/mnfst/awesome-free-llm-apis) and [Claude-Mem OpenAI-Compatible Presets](https://docs.claude-mem.ai/usage/openai-compatible-provider):

| Preset ID | Provider | OpenAI-Compatible Endpoint Host & Path | Auth Required | Notable Free-Tier Limits / Notes |
| :--- | :--- | :--- | :--- | :--- |
| `gemini` | Google Gemini (AI Studio) | `generativelanguage.googleapis.com/v1beta/openai/` | API Key (env var) | No card; 1M context Flash models; rate limits visible in AI Studio |
| `groq` | Groq | `api.groq.com/openai/v1` | API Key (env var) | No card; ultra-fast LPU; 30 RPM, 1,000 RPD, 8K TPM, 200K TPD |
| `openrouter` | OpenRouter | `openrouter.ai/api/v1` | API Key (env var) | 17+ `:free` models + `openrouter/free` router; 20 RPM, 50 RPD (1,000 RPD w/ $10 credit) |
| `nvidia-nim` | NVIDIA NIM | `integrate.api.nvidia.com/v1` | API Key (env var) | Free w/ NVIDIA Developer Program; 100+ models (e.g., Nemotron) |
| `cloudflare` | Cloudflare Workers AI | `api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1` | Token + Account ID | 10,000 Neurons/day free across 60+ models |
| `cohere` | Cohere | `api.cohere.ai/compatibility/v1` | API Key (env var) | Free trial key; 20 RPM, 1,000 calls/month (non-commercial) |
| `ovhcloud` | OVHcloud AI Endpoints | `oai.endpoints.kepler.ai.cloud.ovh.net/v1` | Optional (anonymous) | Anonymous EU-hosted tier: 2 RPM/IP/model; no signup required |
| `kilo` | Kilo Code Gateway | `api.kilo.ai/api/gateway` | Optional | Free model pool (`kilo-auto/free`), 200 req/hr per IP |
| `ollama` | Ollama (Local) | `localhost:11434/v1` | None | Unlimited local inference; auto-discovers pulled models |
| `lmstudio` | LM Studio (Local) | `localhost:1234/v1` | None | Unlimited local inference |
| `vllm` | vLLM (Self-Hosted) | `localhost:8000/v1` | Optional | High-throughput local/LAN server |
| `custom` | Custom OpenAI-Compatible | User-supplied URL | Optional | Any OpenAI-compatible gateway, proxy, or corporate endpoint |

*(Prepend `https://` for cloud providers and `http://` for local servers in `providers.json`.)*

#### Rate-Limit & `429` Failover Router
Free-tier providers frequently hit tight RPM/TPM limits (e.g., Groq's 8,000 TPM or OpenRouter's 20 RPM). `router.ts` implements:
1. **Sliding-Window Quota Guard:** Tracks requests/tokens per provider in the last 60s; displays a subtle cooldown indicator if approaching configured RPM/TPM.
2. **Error Classification:**
   - `429 Rate Limit` / `503 Overloaded`: Parse `Retry-After` (or `x-ratelimit-reset-requests`). If wait ≤ 5s, sleep and retry once; if wait > 5s or retries exhausted, mark provider in cooldown for `retryAfterMs` and **fail over** to the next model in `fallbackChain`.
   - `400 Context Length Exceeded`: Trigger emergency Tier 2 compaction once and retry the same provider.
   - `401/403 Auth Error`: Surface actionable message (`/provider test <id>`) without retrying.

#### Sample `~/.apzur/providers.json`
```json
{
  "defaultPrimary": { "providerId": "gemini", "modelId": "gemini-2.5-flash" },
  "defaultCompaction": { "providerId": "groq", "modelId": "qwen/qwen3.8-27b" },
  "fallbackChain": [
    { "providerId": "gemini", "modelId": "gemini-2.5-flash" },
    { "providerId": "groq", "modelId": "openai/gpt-oss-120b" },
    { "providerId": "openrouter", "modelId": "openrouter/free" },
    { "providerId": "ollama", "modelId": "qwen2.5-coder:14b" }
  ],
  "providers": [
    {
      "id": "gemini",
      "name": "Google Gemini (AI Studio)",
      "type": "openai-compatible",
      "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai/",
      "authEnvVar": "YOUR_GEMINI_KEY_ENV",
      "freeTier": true,
      "quirks": { "maxTokensField": "max_tokens", "strictAlternation": true }
    },
    {
      "id": "groq",
      "name": "Groq",
      "type": "openai-compatible",
      "baseUrl": "https://api.groq.com/openai/v1",
      "authEnvVar": "YOUR_GROQ_KEY_ENV",
      "freeTier": true,
      "rateLimits": { "rpm": 30, "tpm": 8000, "rpd": 1000 }
    },
    {
      "id": "ollama",
      "name": "Ollama Local",
      "type": "openai-compatible",
      "baseUrl": "localhost:11434/v1",
      "apiKeyRequired": false,
      "local": true
    }
  ]
}
```

---

### 5.3 Model Selector & Capability Registry

```ts
export interface ModelSpec {
  id: string;                      // e.g. "qwen/qwen3.8-27b"
  providerId: string;              // e.g. "groq"
  displayName: string;
  contextWindow: number;           // e.g. 131072
  maxOutputTokens: number;         // e.g. 16384
  supportsTools: boolean;
  supportsReasoning: boolean;
  supportsVision: boolean;
  isFreeTier: boolean;
  isFavorite?: boolean;
  rpmLimit?: number;
  tpmLimit?: number;
}
```

**UX Flow for `/model`:**
- Opens an interactive fuzzy-search overlay listing all discovered + configured models across enabled providers.
- Shows columns: `★` (favorite), `Provider / Model`, `Context` (`1M`, `262K`, `128K`), `Capabilities` (`[tools] [reason] [free] [local]`).
- Shortcuts: `Enter` select as primary model, `c` assign as compaction model, `f` toggle favorite, `r` refresh `/v1/models` from providers, `Tab` filter by provider or `free`/`local`.
- Mid-session switching appends a `{ type: "model_change", providerId, modelId }` entry to the JSONL session tree and recalculates the context bar against the new model's `contextWindow` (triggering compaction if the new model has a smaller window).

---

### 5.4 Tool Runtime & Built-in Tools Specification

All tools validate inputs via Zod and return structured `{ ok: boolean, output: string, metadata?: Record<string, unknown> }`.

| Tool Name | Mode | Key Parameters | Behavioral Contract & Guardrails |
| :--- | :--- | :--- | :--- |
| `read_file` | Read-only | `path`, `offset?` (default 1), `limit?` (default 250) | Resolves path inside workspace; detects binary files; returns `lineNum \| content`; truncates lines > 2,000 chars and warns if file has more lines. |
| `write_file` | Mutating | `path`, `content` | Snapshots existing file to Checkpoint Store first; creates missing parent dirs; writes atomically via temp file + rename; returns line count & diff summary. |
| `edit_file` | Mutating | `path`, `old_string`, `new_string`, `replace_all?` | Requires `old_string` to match **exactly once** (unless `replace_all: true`). On 0 matches, tries line-trimmed whitespace fallback only if unique; otherwise returns a helpful error with nearest line numbers so the model can self-correct. Snapshots before writing; returns unified diff. |
| `glob` | Read-only | `pattern`, `cwd?`, `limit?` (default 100) | Respects `.gitignore` + `.apzurignore`; sorts by mtime descending; caps output to prevent context flooding. |
| `grep` | Read-only | `pattern`, `path?`, `glob?`, `case_insensitive?`, `limit?` (default 100) | Uses `rg --json` (or pure-TS fallback); returns `file:line:content` capped at 100 matches and 200 chars/line. |
| `bash` | Mutating* | `command`, `timeout_ms?` (default 120000), `cwd?` | Persists `cwd` across calls via a lightweight sentinel (`pwd` capture); streams stdout/stderr to TUI; caps tool return at **16KB** using **head (4KB) + tail (12KB)** truncation so stack traces at the end are preserved; terminates child process group cleanly on timeout or `Esc`. |
| `memory_write` | Mutating | `section`, `content` | Appends or updates durable project facts in `~/.apzur/projects/<hash>/MEMORY.md` immediately upon discovery. |

*\*Note:* In `auto` permission mode, a lightweight read-only command allowlist (`ls`, `cat`, `git status`, `git diff`, `git log`, `pwd`, `rg`, `which`) can run without prompting, while all other shell commands follow the active permission policy.

### 5.5 Session Tree & Persistent Memory Architecture

Inspired by [Pi's append-only JSONL session tree](https://github.com/useopencompany/agent-engineering-radar/blob/main/research/agent-engineering/pi-mono.md) and [Claude Code's session persistence](https://code.claude.com/docs/en/how-claude-code-works):

```ts
export type SessionEntryType =
  | "session_meta"
  | "user_message"
  | "assistant_message"
  | "tool_result"
  | "compaction"
  | "model_change"
  | "checkpoint_ref";

export interface SessionEntry {
  id: string;               // ULID or nanoid
  parentId: string | null;  // Forms a tree (DAG) for /tree and /fork
  timestamp: string;        // ISO-8601
  type: SessionEntryType;
  payload: unknown;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
  };
}
```

- **Active Path Reconstruction:** Maintain a `leafId` pointer. To reconstruct the active LLM conversation, walk `leafId → parentId → ... → root`, stopping at the most recent `compaction` node (using its structured summary + all subsequent nodes after it).
- **Non-Destructive Recovery:** Because every pre-compaction and pre-branch node stays in the append-only `.jsonl` file, `/tree` lets the user jump back to *any* historical node—even before a lossy compaction—and branch a new attempt without losing work.
- **Persistent Memory Loading Order (at session start):**
  1. Global instructions: `~/.apzur/AGENTS.md` (if exists)
  2. Repository instructions: `<repo-root>/AGENTS.md` (fallback: `CLAUDE.md`)
  3. Auto-memory: `~/.apzur/projects/<sha256(repo-root)>/MEMORY.md` (first 200 lines or 25KB)

---

### 5.6 Context Engine & Automatic Compaction Pipeline

#### Prompt-Cache-Friendly Message Layout
To maximize prompt-cache hit rates (41–80% savings per [Zylos Research](https://zylos.ai/research/2026-04-21-agent-context-compaction-long-running-sessions/)):
- **System Prompt Prefix (Byte-for-Byte Stable):** Core instructions + tool schemas + `AGENTS.md` + `MEMORY.md` snapshot loaded at session start. Never put timestamps, current time, or mutable token counts in the system prompt.
- **Dynamic Turn Context (Attached to Latest User Message):** Current `cwd`, active `git branch`, and any file-modified-externally notices are injected into the latest user turn, leaving the cached prefix intact.

#### Token Budget Formula
```text
effectiveWindow   = model.contextWindow - Math.min(model.maxOutputTokens, 16384)
pruneThreshold    = effectiveWindow * 0.60   // Run Tier 1 zero-cost structural cleanup
compactThreshold  = effectiveWindow * 0.75   // Run Tier 2+3 structured compaction
preserveRecent    = effectiveWindow * 0.15   // Keep last N turns verbatim (min 4 messages)
```

#### Three-Tier Compaction Pipeline
1. **Tier 1 — Deterministic Structural Pruner (Zero LLM Cost, runs at ≥ 60%):**
   - **File-Read Deduplication:** If `read_file` was called multiple times on the same `(path, offset, limit)` without intervening edits, replace older tool outputs with `[deduplicated: superseded by later read of <path>]`.
   - **Resolved Error Purging:** If a `bash` or `edit_file` returned an error and a subsequent call to the same target succeeded, collapse the old error output to a 1-line stub.
   - **Aged Tool Output Capping:** Tool results older than the last 6 messages exceeding 2,000 chars are truncated to 400 chars with `[truncated; full output in session log node <id>]`.
2. **Tier 2 — Structured Anchored Summarization (runs at ≥ 75% or `/compact [focus]`):**
   - Uses the configured `compaction` model (falling back to `primary`).
   - Sends the older slice (everything before the preserved recent turns) with a strict template prompt requiring these exact sections:
     - `## Session Intent & Constraints` (user goals, explicit rules, style/scope constraints)
     - `## Files Modified & Read` (exact paths + what changed in each)
     - `## Key Architectural Decisions` (choices made and why)
     - `## Rejected Approaches & Resolved Pitfalls` (failed attempts/reviewer rejections so the agent never repeats them)
     - `## Verification & Test Status` (commands run, passing/failing checks)
     - `## Current State & Exact Next Step` (what to do immediately next)
   - Writes a `compaction` entry to the JSONL tree with `compactedUpToId`.
3. **Tier 3 — Ground-Truth Artifact Reconciliation (Deterministic):**
   - Immediately after Tier 2 completes, runs `git status --short` and merges it with the session's tool-recorded modified-files ledger, appending a `## Verified Workspace State` block to the compaction summary. This directly addresses the artifact-tracking weakness identified in [Factory.ai's study](https://factory.com/articles/coding-agent-context-compaction).
4. **Thrashing Protection:**
   - Track `consecutiveCompactionsWithoutProgress`. If context usage remains `>= 85%` immediately after 2 consecutive compactions (e.g., a single massive file read or tiny free-tier 8K model window), halt auto-compaction and display a clear recovery prompt (`/model` to switch to a larger-context model, or `/clear`).

---

### 5.7 Permission Engine & Checkpointing

- **Evaluation Order:** `Explicit Deny Rule` → `Explicit Allow Rule` → `Active Permission Mode` (`plan`, `manual`, `accept-edits`, `auto`) → `Interactive User Prompt`.
- **Interactive Prompt Options:** `[y] Allow once` | `[a] Always allow for this session` | `[n] Deny (tell agent why)`.
- **Checkpointing:** Before `write_file` or `edit_file` mutates a file, copy the pre-edit bytes to `~/.apzur/checkpoints/<session-id>/<entry-id>/<sha256>` with a manifest mapping original path + existence flag (so newly created files can be cleanly deleted on `/rewind`).

---

### 5.8 Implemented Terminal UI (3-Column Header, PWD Mentions & Session Manager)

```text
  ████████   Apzur Code 0.2.0              │  Model:   Gemini 2.5 Flash-Lite (gemini · Free)
 ████████    ~/Projects/cli-agent (main)  │  Mode:    ● Accept Edits
 ███         Session: sess_mwsk4no        │  Context: ━━━━━━━━── 173/1.0M (0%)
 ███████     Ready:   3 providers         │  Compact: groq/qwen3.8-27b (auto @ 75%)
 ███

❯ Fix the retry backoff bug in @src/providers/router.ts and run tests

▸ [thinking · 142 chars · press Ctrl+O to expand]
✓ read_file src/providers/router.ts (0.01s)
✓ edit_file src/providers/router.ts (0.02s)
✓ bash bun test tests/unit/core.test.ts (0.21s)

╭─ Prompt ─────────────────────────────────────────────────────────────────────╮
│ ❯ _                                                                          │
╰──────────────────────────────────────────────────────────────────────────────╯
 Esc: cancel │ Shift+Tab: cycle mode │ Ctrl+P: switch model │ Ctrl+O: details │ @: files │ /: commands │ Ctrl+C: exit
```

- **PWD-Aware `@file` / `@folder` Mentions:** Typing `@` anywhere fuzzy-searches files and folders in the live working directory (`cwd`) and attaches bounded contents directly to the submitted prompt.
- **Session History Manager (`/sessions` or `/resume`):** Floating overlay supporting fuzzy filtering, `Space` multi-select (`[x]`), `a` select-all, `d`/`Delete` with `[y]` confirmation (removing `.jsonl` + checkpoints), and `Enter` to resume and replay chat history into the viewport.

---

## 6. Configuration & Data Schemas

### `.apzur/settings.json` (Project or Global)
```json
{
  "permissionMode": "accept-edits",
  "compaction": {
    "autoCompact": true,
    "pruneThresholdRatio": 0.60,
    "compactThresholdRatio": 0.75,
    "preserveRecentRatio": 0.15,
    "maxConsecutiveCompactions": 2
  },
  "permissions": {
    "allow": ["bash(git status*)", "bash(git diff*)", "bash(bun test*)", "bash(npm test*)"],
    "deny": ["bash(destructive-pattern*)"]
  },
  "bash": {
    "defaultTimeoutMs": 120000,
    "maxOutputBytes": 16384
  }
}
```

---

## 7. Testing, Evaluation & Verification Strategy

1. **Unit Tests (`tests/unit/`):**
   - `sse-parser.test.ts`: Chunked/split UTF-8 frames, fragmented `tool_calls` deltas across 5+ chunks, `<think>` tag extraction, malformed JSON handling.
   - `edit-file.test.ts`: Exact match, multiple-match rejection, whitespace fallback, atomic rollback on failure, checkpoint creation & `/rewind`.
   - `pruner.test.ts`: Duplicate file-read collapse, resolved-error purging, aged tool output capping.
   - `session-tree.test.ts`: Append-only recovery from truncated final line, `/fork`, `/tree` leaf switching across compaction boundaries.
   - `router.test.ts`: `429` exponential backoff with `Retry-After`, cooldown skipping, fallback chain traversal.
2. **Integration Tests (`tests/integration/`):**
   - Spin up a local mock OpenAI-compatible HTTP/SSE server simulating multi-turn tool calls, `429` errors, and context-length overflow to test the full agent loop end-to-end without burning API quotas.
3. **Compaction Probe Evaluations (`tests/evals/compaction-probes.ts`):**
   - Following [Factory.ai's probe methodology](https://factory.com/articles/coding-agent-context-compaction), run synthetic 40-turn coding sessions across a compaction boundary and assert retention across 4 probes: **Recall** (original constraint), **Artifact Trail** (exact modified file paths), **Decision Retention** (rejected approach stays rejected), and **Continuation** (agent takes the correct next step without re-reading unchanged files).
4. **Edit-Format Compatibility Matrix:**
   - Run 20 real repository edits across at least 3 free-tier models (e.g., Gemini Flash, Groq Qwen/GPT-OSS, local Ollama) measuring first-try edit acceptance rate and output tokens per edit, as recommended in [Harness Engineering: Edit Formats](https://levelup.gitconnected.com/harness-engineering-apply-patch-vs-str-replace-vs-unified-diff-the-edit-format-as-a-harness-92ce33b45c1d).

---

## 8. Implementation Status & Roadmap

| Phase | Milestone | Status | Key Deliverables |
| :--- | :--- | :--- | :--- |
| **Phase 0** | **Project Scaffold & Branding** | **Done** | `package.json`, `tsconfig.json`, `bin/azli.ts`, `src/config/{branding,paths,settings,credentials}.ts` |
| **Phase 1** | **OpenAI-Compat Engine & Core Loop** | **Done** | `sse-parser.ts`, `openai-compat.ts`, `agent.ts`, `prompt-builder.ts`, `headless.ts` |
| **Phase 2** | **Core Tool Suite & Safety** | **Done** | `read_file`, `write_file`, `edit_file`, `glob`, `grep`, `bash`, `memory_write`, `permissions.ts`, `checkpoints.ts` (`/rewind`) |
| **Phase 3** | **Session Tree, History Manager & Memory** | **Done** | Append-only JSONL `store.ts` (with multi-delete), `tree.ts` (`/tree`, `/fork`, `/sessions`), `AGENTS.md` + `MEMORY.md` |
| **Phase 4** | **Automatic 3-Tier Context Compaction** | **Done** | `token-counter.ts`, Tier 1 `pruner.ts`, Tier 2 `compactor.ts`, Tier 3 git reconciliation, `/compact`, thrashing guard |
| **Phase 5** | **Provider Manager, Free-Tier Router & `/model`** | **Done** | `presets.ts`, `registry.ts` (`/v1/models`), `rate-limiter.ts`, `router.ts` (`429` failover), `/provider add`, `/model` fuzzy modal |
| **Phase 6** | **Full-Screen TUI, PWD Mentions & Headless Mode** | **Done** | Zero-dependency ANSI TUI (`app.ts`, 3-column `header.ts`, `screen.ts`, `keyparser.ts`, PWD `@mentions`, `modals.ts`), `-p` / `stream-json` |
| **Phase 7** | **Optional Extensions (Future)** | **Planned** | Local `stdio` MCP client bridge (`.apzur/mcp.json`) and custom markdown slash commands (`.apzur/commands/*.md`) |

---

## 9. References

- [How Claude Code Works — Anthropic Documentation](https://code.claude.com/docs/en/how-claude-code-works)
- [OpenCode — Open-Source AI Coding Agent (GitHub)](https://github.com/anomalyco/opencode)
- [Gemini CLI — Open-Source Terminal Agent (GitHub)](https://github.com/google-gemini/gemini-cli)
- [OpenAI Codex CLI — Lightweight Terminal Coding Agent (GitHub)](https://github.com/openai/codex)
- [Pi (`pi-mono`) Coding Agent Architecture & Session Tree Analysis](https://github.com/useopencompany/agent-engineering-radar/blob/main/research/agent-engineering/pi-mono.md)
- [Agent Context Compaction for Long-Running Sessions — Zylos Research](https://zylos.ai/research/2026-04-21-agent-context-compaction-long-running-sessions/)
- [Context Compaction Must Preserve the Next Step — Factory.ai](https://factory.com/articles/coding-agent-context-compaction)
- [Harness Engineering: `apply_patch` vs `str_replace` vs Unified Diff](https://levelup.gitconnected.com/harness-engineering-apply-patch-vs-str-replace-vs-unified-diff-the-edit-format-as-a-harness-92ce33b45c1d)
- [Rethinking Code Editing for Efficient SWE-Agent — arXiv](https://arxiv.org/html/2604.26102v2)
- [Awesome Free LLM APIs — Permanent Free Tiers & OpenAI-Compatible Endpoints (GitHub)](https://github.com/mnfst/awesome-free-llm-apis)
- [OpenAI-Compatible Provider Presets — Claude-Mem Docs](https://docs.claude-mem.ai/usage/openai-compatible-provider)
- [Free-LLM Router — Quota Tracking & 429 Failover Pattern (GitHub)](https://github.com/waseemnasir2k26/free-llm-router)
