# Apzur Code Agent — Audit & Roadmap to a Fully Functional Coding Agent

> Superseded by [docs/AGENT_AUDIT.md](docs/AGENT_AUDIT.md) for the current state; kept as history.

Audited at commit `6607cce` + staged changes (2026-11-26). Baseline: `bun test` 15/15 pass; `tsc --noEmit` fails (136 errors).

## 1. How the agent works today

`bin/azli.ts` → TUI (`src/tui/app.ts`, 1466 lines) or headless (`src/core/headless.ts`) → one `AgentLoop`.

`AgentLoop.runTurn` per step: rebuild messages from the session tree → prune at 60% → compact at 75% → stream via `ModelRouter` (retry, 429/503 failover, overflow recovery) → append assistant node → run tool calls (parallel if all read-only, else serial) → drain steering queue → repeat until no tool calls or `maxStepsPerTurn` (25).

Good foundations: JSONL session *tree* (branch/fork/rewind), cache-stable system prompt, 2-tier context management, multi-provider failover, abort propagation, identical-error guard, file checkpoints.

## 2. Findings

### Critical / High (verified)
| # | Problem | Evidence |
|---|---|---|
| 1 | **`auto` mode runs destructive bash without prompting.** `SAFE_READONLY_BASH` allows `find` and `git branch`, so `find . -delete`, `find . -exec rm {} +`, `git branch -D main` all return `allow`; `cat ~/.ssh/id_rsa` too. | `permissions.ts:16`; reproduced via `PermissionEngine.evaluate` |
| 2 | **No workspace sandbox.** read/write/edit/grep/glob accept any absolute path or `..`; `accept-edits` auto-approves `write_file` anywhere on disk. `workspaceRoot` is never enforced. | `write-file.ts:25`, `edit-file.ts:85` |
| 3 | **`edit_file` corrupts code containing `$` patterns.** `String.replace(old, new)` interprets `$&`, `$$`, `$1` in the replacement. `"X".replace("X","price$&$$")` → `priceX$`. Same in `memory_write` (`existing.replace(heading, …)`). | `edit-file.ts:96`, `memory-write.ts:34` |
| 4 | **Bash inherits full `process.env`** → provider API keys are readable by any model-run command. | `bash.ts:52` |
| 5 | **Truncated generations are executed.** `finish_reason` is never inspected; a tool call cut off by `max_tokens` runs with partial/invalid JSON args (or empty args). | `agent-loop.ts` stream handler |
| 6 | **A throwing event listener kills the agent.** `EventBus.emit` has no try/catch. | `events.ts:31` |

### Medium
7. **Headless mode is crippled**: no prompt function ⇒ any bash is denied in `accept-edits`; `-c/--session` ignored; exit code 0 on provider errors; `--permission-mode` unvalidated cast; no stdin input; JSON output lacks usage/tool log.
8. **`edit_file` has no staleness check** (file changed since `read_file`) and no multi-edit/patch tool → many round trips.
9. **Sync I/O everywhere** (`readFileSync`, directory walks in grep/glob) blocks the event loop and freezes the TUI on big repos; no ripgrep backend; regex runs on main thread (ReDoS).
10. **Checkpoints only cover edit/write tools.** `sed -i`, `git checkout`, formatters via bash are invisible to `/rewind`.
11. **Models with `supportsTools=false` get no tools** and no text-protocol fallback, so they cannot act.
12. **Thin system prompt**: no planning/todo guidance, no git-safety rules, no tool-selection policy, no per-model tuning.
13. **Plan mode is a wall, not a workflow**: mutations are denied but there is no "present plan → user approves → exit plan mode" step.
14. **Missing core tools**: ask-user, todo/plan, list_dir, multi-edit/apply_patch, web_fetch/search, background processes, git helpers, diagnostics (tsc/lint) runner. No MCP, hooks, custom slash commands/skills.
15. **Quality gates are broken**: no `devDependencies` (`@types/node`, `bun-types`, `typescript`) so `tsc` can't pass; real TUI type errors exist (`app.ts:261` `ev.toolCallId` on `tool_call_end`; `activeModal` narrowing at 929/958/965/999/1131); `test:node` runs `bun:test` files under `node --test`; no CI.
16. **Duplicated bootstrap** (`new AgentLoop(...)` 4× in `app.ts`, again in `headless.ts`) → drift risk.
17. **No agent-level tests**: only one mock-provider e2e; nothing covers compaction-in-loop, abort mid-tool, steering, permission flows end-to-end.

### Subagent gaps (before this change)
No way to delegate, no isolated context, no event scoping (child output would have polluted the TUI), no depth/step limits.

## 3. Status after implementation

Verification: `tsc --noEmit` clean, `bun test` 35/35 passing. The TUI changes are type-checked but were not driven interactively; `ripgrep` search is implemented but only the JS fallback was exercised (no `rg` binary on this machine).

| Area | Done |
|---|---|
| Build | devDependencies, tsconfig `types`, TUI type errors fixed, `bun run check`, GitHub CI |
| Bugs | `$`-pattern corruption in `edit_file`/`memory_write`; event-bus listener isolation |
| Safety | workspace path guard with symlink resolution and `allowedDirs`; strict read-only bash policy (`find -delete`, `git branch -D`, `~/.ssh`, `.env` now prompt); secrets scrubbed from bash env; `finish_reason=length` tool calls discarded |
| Loop | forced final report on last step; empty-response retry; stale-file guard |
| Tools | `multi_edit`, `list_dir`, `todo_write`, `ask_user`, `exit_plan_mode`, `web_fetch` (SSRF-guarded), background bash (`bash_output`/`bash_kill`), ripgrep-backed `grep`, `task` |
| One agent class | `Agent` in `src/core/agent.ts` serves root and subagents. An `AgentProfile` (system prompt, tool scope, model, step budget) is the only difference; `agent.spawn(profile)` builds a child |
| Subagents | in-memory sessions, scoped tools, private event bus, global concurrency limit, depth limit, edits attributed to the parent turn for `/rewind`, TUI progress blocks, `/agents` |
| Extensibility | profiles in `.apzur/agents/*.md`, custom slash commands in `.apzur/commands/*.md`, pre/post tool hooks, MCP stdio client (`mcpServers` in settings) |
| Headless | `-c`, `--session`, stdin prompts, `--allow`, `--max-steps`, mode validation, non-zero exit on error, usage and tool log in JSON |

### Not done
- Checkpointing of bash side effects (`sed -i`, `git checkout`) for `/rewind`.
- Text-protocol tool fallback for models with `supportsTools=false`.
- Async `glob` (still a synchronous walk) and a dedicated git/diagnostics tool; bash covers both.
- Git-worktree isolation for parallel `general` subagents that edit the same files.
- Real-model eval suite and packaging.

## 4. Message mapping

Root: system = main profile prompt + project instructions + memory; user = the user's prompt.
Subagent: system = profile prompt (+ project context unless `projectContext: false`); user = the `prompt` argument the parent supplied. The child never sees the parent's history.

Custom profile (`.apzur/agents/reviewer.md`):

```
---
description: Reviews diffs
tools: read_file, grep
model: groq/llama-3.3-70b-versatile
maxSteps: 10
---
You are a strict code reviewer...
```

## 5. Memory and context fixes

| Problem | Fix |
|---|---|
| Repo-controlled hooks/MCP/allow rules/dirs | Only global `~/.apzur/settings.json` may set `hooks`, `mcpServers`, `allowedDirs`, `permissions.allow`, `permissionMode`; ignored project keys are reported at startup |
| `/rewind` broken after compaction | Compaction no longer re-appends messages; the compaction node records `firstKeptEntryId`, so entry ids and checkpoints stay valid |
| Late, uncalibrated compaction | Tool-schema tokens counted; estimate calibrated from provider `promptTokens` (`ContextManager`) |
| Compaction overflowing its own model | Rolling chunked summarization sized to the compaction model's window; previous summary is merged, not re-summarized; non-shrinking summaries rejected |
| Stale/duplicated verified-state blocks | Old block stripped before merging |
| Memory poisoning, silent loss of newest notes | Notes sanitized (no headings, length caps), deduped, appended per section, oldest evicted at the cap, loaded newest-first, atomic write, labelled untrusted in the prompt; `memory_write` now prompts in `accept-edits` |
| Memory invisible until compaction | System prompt reloaded after a successful `memory_write` |
| Pruner dropped real errors / kept huge args | Errors collapse only when the same command/path later succeeded; aged tool-call arguments trimmed (JSON stays valid) |
| Nudges polluting history | Step-budget, empty-response and token-limit notes are sent with the request only |
| Subagent leaks | Report capped, tokens credited to parent, failed-child transcript saved under `~/.apzur/subagent-logs`, permission prompts name the agent, session approvals scoped per agent |
| Resume/scale | Checkpoint ledger restored on resume; session previews use a bounded read; optional `sessionRetentionDays`; git branch lookup cached; `runTurn` guards re-entrancy |
| Agent god class | Context handling moved to `ContextManager`, streaming to `model-stream.ts` |

## 6. Follow-up fixes

- **Project memory identity:** memory is now keyed by the git remote (normalized, so ssh and https URLs match), falling back to the shared git common dir (worktrees) and then the path. Worktrees, moved repos and other clones of the same remote share one `MEMORY.md`. Existing path-keyed memory is copied to the new key on first use; the old file is left untouched. Sessions stay keyed by working directory on purpose.
- **Config:** `maxStepsPerTurn` now lives only in `limits.agent` (the `maxStepsPerTurn` settings-file key and `--max-steps` still work).
- **TUI:** `src/tui/app.ts` went from 1537 to about 960 lines. Extracted and unit-tested: `chat-model.ts` (event reducer, session replay), `chat-render.ts`, `modal-views.ts`, `suggestion-popup.ts`, `slash-commands.ts` (host interface, fakeable), `format.ts`. What remains in `app.ts` is wiring plus raw key handling and modal key handlers, which are not covered by tests.
