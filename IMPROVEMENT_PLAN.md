# Apzur Code — Weak-Point Audit & Improvement Plan

> Status: most items are done or partial (see each row). The current audit and plan is [docs/AGENT_AUDIT.md](docs/AGENT_AUDIT.md).

Audited on `main` at `43304a9` (2026-11-27). Baseline: `tsc --noEmit` clean, `bun test` 107/107.

Companion documents: `PRD_AND_SYSTEM_DESIGN.md` (what the agent is specified to do), `AUDIT_AND_ROADMAP.md` (the first audit and what it fixed) and `PROVIDER_ROUTING_PLAN.md` (routing). This one covers what is still missing relative to a production-grade coding agent, the target architecture for memory and the agent runtime, and the order to build it in.

"Production-grade" here means the bar set by Claude Code, OpenAI Codex CLI, OpenCode and Gemini CLI.

## 1. Summary

The engineering foundation is strong. Provider routing (persistent quota ledger, cache-aware pins, pools, capability gating) is ahead of most open-source agents. The session tree, the three-tier compaction pipeline and the safety work from the first audit are real and tested.

The weak points cluster in three places:

1. **Memory is the weakest subsystem.** It is a single flat file that can only grow, is trimmed blindly, has no locking and no way to correct a note. Nothing learned inside a session reaches it unless the model remembers to call a tool, and no memory is shared between agents.
2. **Safety has bypasses on the configuration paths.** The default allow rules auto-approve reads of secrets outside the workspace, and a crash at the wrong moment makes a session unresumable.
3. **State that is not the transcript gets lost.** Todo lists vanish at compaction, successful subagents leave no trace, and every memory write throws away the prompt cache.

## 2. Method

Read: every file under `src/`, `bin/` and `tests/`, and the three design documents.

Verified by running, on the default configuration: the permission engine against sensitive reads (`S1`), and memory eviction under a cap (`M1`). Everything else marked *verified* was reproduced by reading the code path end to end. Nothing was run against real providers (no API keys were used), and the TUI was not driven interactively.

## 3. Scorecard

| Capability | Apzur Code today | Production bar | Verdict |
| :--- | :--- | :--- | :--- |
| Provider routing and failover | Quota ledger, per-session pins, pools, 50-provider catalog | Single vendor or a fixed fallback list | **Strong** |
| Session persistence | Append-only JSONL tree, fork, tree navigation, resume | JSONL or SQLite with resume | **Strong**, one crash-safety hole (`R1`) |
| Context management | Three-tier prune and compact, calibrated estimate, thrash guard | Auto-compact, pre-emptive compaction, real tokenizer | **Adequate** |
| Project memory | Flat append-only `MEMORY.md`, blind eviction, no lock | Structured notes, maintenance, scoped layers | **Weak** |
| Shared memory between agents | None; one report per subagent | Shared task list or mailbox | **Missing** |
| User memory | None; only the hand-written global `AGENTS.md` | User-level memory across projects | **Missing** |
| Instruction files | One file, walk up to the git root | Hierarchy, imports, nested lazy loading | **Weak** |
| Core tools | Read, write, edit, multi-edit, glob, grep, bash, list, fetch, task, todo, ask | Plus notebook, web search, diagnostics | **Adequate** |
| Subagents | Profiles, depth and parallel limits, scoped tools | Plus background agents, kept transcripts, worktree isolation | **Adequate** |
| Safety | Modes, rules, path guard, env scrub, checkpoints | Plus OS sandbox, allowlisted env, bash checkpoints | **Weak** |
| Extensibility | MCP stdio tools, two hook events, commands, profiles | Full hook lifecycle, MCP resources and prompts | **Adequate** |
| Engineering | 107 unit tests, strict `tsc`, CI | Plus an integration harness and evals | **Adequate** |

## 4. Findings

Severity: **P0** security or data loss, **P1** wrong or lossy behaviour a user will hit, **P2** capability gap against the production bar, **P3** hygiene.

### 4.1 Memory

| ID | Sev | Finding | Evidence | Fix | Status |
| :-- | :-- | :--- | :--- | :--- | :--- |
| M1 | P1 | Eviction is blind. At the cap, the first bullet in the file is removed whatever it is, so a burst of low-value notes erases the most valuable section first and leaves empty headings. | Reproduced: both `Architecture` notes deleted, heading left empty, `## Scratch` kept | Evict the oldest note of the largest section; drop headings that become empty | This branch |
| M2 | P1 | No lock on `MEMORY.md`. `memory_write` is read, modify, rename with no serialisation, and the file is shared by parent, `general` subagents, parallel subagents and every process on a worktree of the same remote. One writer silently drops another's notes. | `src/tools/memory-write.ts:41-74`; `general` profile has `tools: "all"` | In-process queue plus a cross-process lock file with stale detection | This branch |
| M3 | P1 | Notes can only be appended. An outdated fact cannot be corrected or removed, so contradictions accumulate until one is evicted at random. | The tool has only `section` and `content` | `action: replace` and `action: delete` | This branch |
| M4 | P2 | Project memory grows only when the model chooses to call the tool. Decisions and pitfalls that compaction already extracts ("Key Architectural Decisions", "Rejected Approaches") die with the session. | `src/context/compactor.ts:172-224` writes only a `compaction` entry | Extract durable notes at compaction and promote them through the normal memory permission | This branch |
| M5 | P1 | Every memory write rebuilds system prompt mid-turn, invalidating the provider prompt cache the router is built to protect. | `src/core/agent.ts:540` | Reload at the next turn or compaction (compaction is already a cache break) | This branch |
| M6 | P2 | No memory is shared between agents. A subagent returns one report; siblings repeat each other's exploration and the parent never sees intermediate findings. | `src/tools/task.ts` returns `res.finalText` only | Task-scoped blackboard shared by the whole agent tree, journaled in the session | This branch |
| M7 | P2 | No user-level memory. Preferences learned in one project never reach another. | `src/core/prompt-builder.ts:9-18` | `scope: "user"` writing `~/.apzur/USER.md` | This branch |
| M8 | P2 | Memory is injected whole, up to 200 lines / 25 KB into every request of every agent, with no relevance filtering and no detail files to load on demand. | `src/core/prompt-builder.ts:15-17` | Index plus topic files, retrieved by relevance | Phase 3 |
| M9 | P2 | One instruction file, found by walking up to the git root. Sub-project `AGENTS.md` files in a monorepo and `@import` references are unsupported. | `src/session/project-memory.ts:33-47` | Root-to-cwd chain and `@imports` done; lazy loading of nested files still open | Partial |
| M10 | P2 | Auto memory sits in the system prompt, the most trusted position, and is written without review in `auto` mode. A prompt injection can persist into every later session. Sanitising and labelling reduce this but do not prevent it. | `src/core/prompt-builder.ts:16`, `src/tools/permissions.ts:87-92` | Provenance per note, a review command, separation of instructions from facts | Phase 3 |

### 4.2 Agent runtime and multi-agent

| ID | Sev | Finding | Evidence | Fix | Status |
| :-- | :-- | :--- | :--- | :--- | :--- |
| R1 | P0 | A crash or kill between appending an assistant tool-call message and its tool results makes the session unresumable: the next request carries `tool_calls` with no matching `tool` messages, which OpenAI-compatible APIs reject. Nothing repairs it. | No repair in `src/session/tree.ts:46-81`; `src/providers/openai-compat.ts:29-69` forwards the orphan | Synthesise "[interrupted]" tool results when the history is rebuilt | This branch |
| R2 | P2 | Successful subagents leave no transcript. Failures are dumped to a flat directory with no retention. | `src/core/agent.ts:297-300` | Always persist under the session's log directory and prune | This branch |
| R3 | P2 | `todo_write` is stateless: it echoes a checklist and keeps nothing, so the list is lost at compaction. | `src/tools/interaction.ts:90-97` | Keep the list on the agent and restore it after compaction | This branch |
| R4 | P2 | Parallel `general` subagents edit the same working tree. | `AUDIT_AND_ROADMAP.md` "Not done" | Run mutating subagents in git worktrees | Done: `task(isolation: "worktree")`, `src/core/worktree.ts` |
| R5 | P2 | Subagents run synchronously and once: no background agents, no follow-up questions. | `src/tools/task.ts` | Background task tool, resumable children | Partial: `task(background)` and `task_output` done; resuming a finished child still open |
| R6 | P1 | Wiring is duplicated. TUI and headless each assemble the services, and the TUI rebuilds the agent in five places, so shared state has no single owner. | `src/core/headless.ts:59-80`, `src/tui/app.ts:153-154, 364-376, 586-589, 635-637` | One runtime container that outlives the agent | This branch gives shared state an owner; the full container is Phase 2 |
| R7 | P2 | Loop protection only catches the same failing call. Read, failed edit, re-read cycles with changing arguments are not detected. | `src/core/agent.ts:559-587` | Sequence-based loop detector | Done (`src/core/loop-detector.ts`) |
| R8 | P2 | A hard step budget (25) and no token, cost or time budget. | `src/config/limits.ts:131` | Budget object shared by the agent tree | Partial: `limits.agent.maxTokensPerTurn` counts the turn plus its subagents; cost and time budgets open |

### 4.3 Safety

| ID | Sev | Finding | Evidence | Fix | Status |
| :-- | :-- | :--- | :--- | :--- | :--- |
| S1 | P0 | Wildcard allow rules skip the sensitive-path guard. In the **default** mode, `bash(git diff*)` and `bash(ls*)` auto-approve `git diff --no-index ~/.ssh/id_rsa /dev/null`, `git diff --no-index .env /dev/null` and `ls -la ~/.ssh`. The first audit closed this for `auto` mode only. | Reproduced with `createDefaultConfig()` in `accept-edits`: all four probe commands returned `allow` | A wildcard rule never matches a command that names a sensitive path | This branch |
| S2 | P1 | No OS sandbox. Bash runs with the user's full permissions. | `src/tools/bash.ts:59-63` | Opt-in `sandbox` setting: seatbelt (macOS) and bubblewrap (Linux), writes confined | Partial (network not restricted, off by default) |
| S3 | P1 | Secret scrubbing is a blocklist regex. A key named without `API_KEY`, `TOKEN`, `SECRET` and so on (for example `AWS_ACCESS_KEY_ID`) is handed to every command. | `src/tools/shell-env.ts:1` | Blocklist widened (cloud keys, cookies, DSNs); full allowlist still open | Partial |
| S4 | P2 | `/rewind` restores the files of one node. The conversation is not rewound and bash side effects are invisible. | `src/tui/slash-commands.ts:194-203` | Bash side effects checkpointed in git repos (edited, deleted, new files restored by `/rewind`); conversation rewind still open | Partial |
| S5 | P2 | Denying a permission gives the model no reason. | `src/tools/permissions.ts:167` | Already returns the denial reason to the model | Done |
| S6 | P2 | Every MCP tool is marked mutating, so read-only MCP tools always prompt in `accept-edits` and never run in parallel. The protocol version offered is `2024-11-05`. | `src/mcp/client.ts:93, 109` | Honour `annotations.readOnlyHint`; offer a current protocol version | This branch |

### 4.4 Context engine

| ID | Sev | Finding | Evidence | Fix | Status |
| :-- | :-- | :--- | :--- | :--- | :--- |
| C1 | P2 | Compaction is synchronous and reactive: the user waits for it at 75%. | `src/context/context-manager.ts:127-131` | Pre-emptive or background compaction | Phase 3 |
| C2 | P3 | Token counts are chars / 3.8 with one calibration ratio. | `src/context/token-counter.ts:6` | A real tokenizer per model family | Phase 3 |
| C3 | P3 | Blocking I/O on the event loop: `execFileSync("git")` per turn and per compaction, synchronous directory walks, `appendFileSync` per entry. | `src/core/prompt-builder.ts:32`, `src/context/compactor.ts:61`, `src/tools/glob.ts:65`, `src/session/store.ts:90` | Async calls, walks in a worker, batched durable appends | Phase 3 |
| C4 | P3 | A tool result changing from full to truncated rewrites the prompt prefix for everything after it, costing a cache hit each time a large result ages out. | `src/context/pruner.ts:97-101` | Evaluate pruning only at cache breaks | Phase 3 |

### 4.5 Capability and extensibility

| ID | Sev | Finding | Evidence | Fix | Status |
| :-- | :-- | :--- | :--- | :--- | :--- |
| X1 | P2 | No web search, image input, notebook editing or editor diagnostics. | `src/tools/registry.ts` | Add tools | Phase 5 |
| X2 | P2 | Hooks cover only `preToolUse` and `postToolUse`, block by exit code, and their output never reaches the model. | `src/tools/hooks.ts` | `userPromptSubmit` and `stop` hooks added; post-tool output now reaches the model; session and compaction hooks open | Partial |
| X3 | P2 | MCP is tools over stdio only: no resources, prompts, roots, reconnects or list-changed. | `src/mcp/client.ts` | Wider client | Phase 5 |
| X4 | P2 | The system prompt is thin: no guidance on memory, verification discipline or progress reporting, and no tuning for small free-tier models. | `src/core/profiles.ts:19-43` | Memory, repeat-call, failure and finish-check guidance added; per-model tuning open | Partial |

### 4.6 Engineering

| ID | Sev | Finding | Evidence | Fix | Status |
| :-- | :-- | :--- | :--- | :--- | :--- |
| E1 | P2 | No integration or evaluation suite. Every test mocks `fetch`; the compaction probes and edit-format matrix in PRD §7 were never built, so agent quality cannot be measured across models. | `tests/unit/` | Fake-provider HTTP server, compaction and repair probes, edit-format matrix | Partial: `tests/integration/`; a matrix across real models still open |
| E2 | P3 | Sessions have no title or summary index, no cross-session search, and entries carry no schema version. | `src/session/store.ts:15-29, 55-59` | Session index, versioned entries | Phase 7 |
| E3 | P3 | No cost accounting, tracing or telemetry. | None present | Token ledger `~/.apzur/usage.jsonl` with summaries; cost and tracing open | Partial |
| E4 | P3 | Docs drift: README and PRD still reference `agent-loop.ts`, `rate-limiter.ts` and `forge`; `engines.node >= 22.6` predates default type stripping. | `README.md`, `package.json` | README memory and tool sections updated here; the rest in Phase 6 | This branch (partial) |

## 5. Target architecture

### 5.1 Memory: layers with one rule each

```text
          WRITTEN BY        SCOPE              LIVES FOR         LOADED
  ┌─────────────────────────────────────────────────────────────────────────┐
  │ ~/.apzur/AGENTS.md          user       all projects     until edited    │ always   TRUSTED
  │ <repo>/AGENTS.md            user       this repo        until edited    │ always   TRUSTED
  ├─────────────────────────────────────────────────────────────────────────┤
  │ ~/.apzur/USER.md            agent      all projects     until corrected │ always   DATA
  │ ~/.apzur/projects/<id>/     agent +    this repo        until corrected │ always   DATA
  │   MEMORY.md                 consolidation
  ├─────────────────────────────────────────────────────────────────────────┤
  │ task memory                 every      one session      one session      │ pushed   DATA
  │ (blackboard)                agent in                                      │ once per
  │                             the tree                                       │ write
  ├─────────────────────────────────────────────────────────────────────────┤
  │ transcript                  the loop   one session      one session      │ working  —
  │ (JSONL tree)                                                               │ set
  └─────────────────────────────────────────────────────────────────────────┘
```

The rules that keep the layers apart:

- **Instructions are written by people; memory is written by agents.** Agent-written text is always labelled as data in the prompt and is sanitised on the way in.
- **Project memory holds what is true across sessions.** The transcript holds what happened. Task memory holds what agents need right now.
- **Memory moves up, never down.** Facts flow transcript → task memory → project memory. Nothing is written back into instruction files.
- **A write is a correction, not only an append.** Every agent-written note can be replaced or deleted.
- **Each layer has a budget.** Instruction files, user memory, project memory and task memory each have their own cap, so no layer can starve another.

### 5.2 Project and user memory files

The on-disk format stays a readable Markdown file, so people can read and edit it:

```markdown
# Project Memory

## Architecture
- The provider catalog is data in src/providers/catalog.ts; adding a provider is an entry, not code.
- Routing pins live in RoutePlanner and are cleared only at cache breaks.

## Conventions
Tests use bun:test.            <- written by a person: never evicted or rewritten by the agent
- Prefer bun over npm.
```

Invariants:

1. Agent-written notes are `- ` bullets under a `## Section` heading. Any other line is treated as user-authored and is left alone.
2. Eviction removes the **oldest bullet of the largest section**, then removes a heading once its section is empty. One busy section cannot empty another.
3. Writing a note that already exists moves it to the end of its section, so notes the agent keeps confirming stay fresh.
4. Every read-modify-write runs under a lock: a per-file queue inside the process and a lock file between processes, with stale locks broken after a timeout.
5. Writes are atomic (temp file and rename) and happen only through `src/memory/`.

### 5.3 Shared task memory

A `SharedMemory` instance is created by the root agent and handed to every child. It is a small key/value store with a version counter.

- **Write:** any agent sets a key with the `shared_memory` tool. Keys and values are capped, and the oldest entry is evicted past a maximum count.
- **Propagate:** at the start of each step an agent receives the entries written by *other* agents since its last look, exactly once, as a system-originated message in its own history. A new subagent therefore starts with the whole board; a sibling sees new findings mid-run; the parent sees what its children posted.
- **Persist:** every operation is journaled as a `shared_memory` entry in the session tree, so the board survives resume and is copied by fork. Switching HEAD with `/tree` rewinds it with the conversation.

### 5.4 When memory is read and written

```text
user turn starts ─► reload prompts if memory changed since last turn      (cache-safe: one prefix per turn)
        │
        ▼
   each step ─► inject unseen task-memory entries from other agents
        │
        ▼
   memory_write ─► locked write ─► mark prompts stale (no rebuild mid-turn)
        │
        ▼
   compaction (already a full cache break)
        ├► summarise older turns
        ├► extract "Durable Project Memory" from the summary and strip it from the working set
        ├► promote those notes (through the memory permission, never silently)
        └► rebuild prompts, restore the todo list
```

Compaction is the natural promotion point: the cache is being rebuilt anyway, and the summariser has just read everything that is about to leave the working set.

### 5.5 Agent runtime

Shared state (the blackboard, the concurrency limiter, the profiles) belongs to an object that outlives any one `Agent`, because the TUI replaces the agent on fork, clear, resume and delete. This branch gives the blackboard that owner. Phase 2 generalises it into a runtime container built once per process and handed to both the TUI and headless mode.

## 6. Roadmap

| Phase | Scope | Findings |
| :--- | :--- | :--- |
| **0. Stop the losses** | Allow-rule bypass, orphaned tool-call repair, MCP read-only hints | S1, R1, S6 |
| **1. Memory architecture** | Locked structured memory, replace and delete, fair eviction, user scope, shared task memory, consolidation at compaction, cache-safe reload, todo restore, subagent transcripts | M1–M7, R2, R3, R6 |
| **2. Agent runtime** | Runtime container, worktree isolation, background subagents, loop detector, budgets | R4, R5, R7, R8, R6 |
| **3. Memory depth and context** | Index plus topic files, relevance retrieval, note provenance and review, pre-emptive compaction, real tokenizer, async I/O | M8, M10, C1–C4 |
| **4. Safety posture** | OS sandbox, allowlisted environment, bash checkpoints, rewind of files and conversation, deny with feedback | S2–S5 |
| **5. Capability** | Instruction-file hierarchy, web search, image input, diagnostics, full hooks, wider MCP, prompt tuning | M9, X1–X4, X4 |
| **6. Quality engineering** | Fake-provider integration server, compaction probes, edit-format matrix, packaging, doc refresh | E1, E4 |
| **7. Observability** | Cost ledger, session index, optional tracing | E2, E3 |

Phase 0 and 1 are independent of the rest. Phase 3 depends on Phase 1's memory module. Phase 4 is the largest and should be scheduled on its own.

## 7. This branch: Phase 0 and Phase 1

| Area | Change | Tests |
| :--- | :--- | :--- |
| `src/memory/memory-doc.ts` | Parse, serialise, append, replace, delete, fair eviction; user-authored lines preserved | `tests/unit/memory.test.ts` |
| `src/memory/file-lock.ts` | Per-file in-process queue and cross-process lock file with stale detection | `memory.test.ts` (in-process and two-process races) |
| `src/memory/memory-store.ts` | Locked read-modify-write, project and user scopes | `memory.test.ts` |
| `src/memory/shared-memory.ts` | Versioned blackboard, journaled in the session tree | `tests/unit/shared-memory.test.ts` |
| `memory_write` | `scope`, `action: append / replace / delete`, `old_content` | `memory.test.ts` |
| `shared_memory` tool | `set / get / delete / list` | `shared-memory.test.ts` |
| Compaction | Durable notes extracted, stripped and promoted through the permission engine | `tests/unit/context.test.ts` |
| Agent loop | Per-step propagation of task memory, cache-safe prompt reload, todo restore | `agent.test.ts`, `shared-memory.test.ts` |
| Session tree | Orphaned tool calls repaired on reconstruction | `tests/unit/session-repair.test.ts` |
| Permissions | Wildcard rules cannot auto-approve sensitive paths | `tests/unit/safety.test.ts` |
| MCP | `readOnlyHint` honoured | `safety.test.ts` |
| Subagents | Transcripts kept per session | `agent.test.ts` |

Verification results are recorded at the end of this file.

## 8. Decisions and trade-offs

- **Markdown file, not a database, for memory.** People read and edit these files. The cost is that locking is cooperative; any writer that bypasses `src/memory/` can still race.
- **One file per scope, not topic files yet.** Topic files with an index (the approach Claude Code moved to) scale further. They need a read tool and a retrieval policy, so they are Phase 3; the structured operations built here are what that upgrade will reuse.
- **Consolidation goes through the permission engine.** Memory writes prompt in `manual` and `accept-edits` today. Promoting notes silently at compaction would change the trust model, so it does not happen: in those modes the user is asked once per compaction, in `auto` it is allowed, and `compaction.consolidateMemory: false` turns it off.
- **Task memory is pushed, not pulled.** Small free-tier models do not reliably call a read tool. Injecting each foreign write once costs tokens; it is bounded by the per-value and per-board caps.
- **Exact-match deduplication only.** Fuzzy matching merges notes that differ by one important token (a port, a URL, a version). Paraphrase control is left to the model, which can see the existing notes in its prompt.

### Open questions

1. Should the sandbox (Phase 4) be on by default for bash, as Codex CLI does, or opt-in? On by default is safer; it breaks workflows that need the network or writes outside the workspace.
2. Should project memory carry provenance (which session, which agent, user-approved or auto)? It adds a sidecar index and makes hand edits harder; it is the cleanest answer to `M10`.
3. Should `maxStepsPerTurn` stay at 25? It is low for a real refactor. The free-tier focus argues for a budget object (`R8`) rather than a larger fixed number.

## 9. Verification (Phase 0 and Phase 1)

- `tsc --noEmit`: clean (0 errors).
- `bun test`: 141/141 passing across 12 test files (707 `expect()` assertions), covering:
  - Phase 0: wildcard allow-rule sensitive-path guard including quoted paths (`S1`), per-turn orphaned tool-call repair (`R1`), and MCP `readOnlyHint` (`S6`).
  - Phase 1: locked structured memory with in-process and two-process races (`M1`–`M3`, `M7`), cache-safe prompt reload and parent propagation (`M5`), atomic compaction consolidation with shrink guard (`M4`), journaled shared task memory owned outside `Agent` in TUI (`M6`, `R6`), todo persistence across compaction and overflow recovery (`R3`), and per-session subagent transcripts with stale log pruning (`R2`).
