# azcode agent audit: does it work like an engineering team?

Audited on branch `fix/file-editing` at `c76e8f2` (28 Nov 2026).

**Method:** I read the agent loop, prompts, profiles, permissions, tools, AI-DLC driver, CI and the older audit documents, and ran `tsc` and the full test suite (267 tests, all passing). I did not run the agent against a real model, so everything about model behaviour below is inferred from code, not measured.

## Verdict

azcode is a strong **single engineer with good safety habits**. It is not yet a **team**. The pieces for a team exist (subagents, worktrees, shared memory, the AI-DLC workflow), but nothing makes the agent plan, review and verify its own work unless the model chooses to. The biggest risks are not features: they are that the work has never been run against a real model, and that most of it is not merged.

## How it works

1. `bin/azcode.ts` starts the TUI or headless mode. Both build one `Agent`.
2. `Agent.runTurn` loops: rebuild messages from the session tree, prune at 60 percent, compact at 75 percent, stream through the router (retry, failover, overflow recovery), run tool calls, repeat until the model stops calling tools or hits 25 steps.
3. Subagents are the same `Agent` with a profile (`explore`, `general`, or your own in `.apzur/agents`). They run in memory, share a task board, and can work in a git worktree.
4. `/aidlc` is a separate driver that runs one turn per stage and enforces the process in code.

## Feature inventory

| Area | What exists | State |
| :--- | :--- | :--- |
| Providers | 50-provider catalog, quota ledger, failover, pins | Strong |
| Sessions | JSONL tree, fork, resume, rewind of files | Strong |
| Context | Prune, compact, calibrated estimates, overflow recovery | Good |
| Tools | read, write, edit, multi_edit, glob, grep, list_dir, bash (+background), web_fetch, task, todo, ask_user, memory, shared_memory | Good; edit tools now match the best open-source agents |
| Safety | Permission modes, path guard, read-only bash policy, env scrub, optional OS sandbox, write scope in AI-DLC | Good; sandbox is off by default and has no network limit |
| Memory | Project and user memory, locked, shared task board | Good |
| Extensibility | MCP (stdio), hooks, custom commands and profiles | Good |
| Workflow | `/aidlc` Inception and Construction with gates and audit trail | Built, never run on a real model; opt-in |
| Quality | 267 tests, scripted fake provider, CI runs `tsc` and tests | Good for code, none for agent behaviour |

## Scorecard: the roles of a software team

| Role | Today | Verdict |
| :--- | :--- | :--- |
| Product / requirements | `/aidlc` requirements and user stories | Works, but only if the user types `/aidlc` |
| Architect | `/aidlc` application design and units | Same |
| Developer | Full tool set, surgical edits, subagents | Strong |
| Code reviewer | Nobody. Built-in profiles are only `explore` and `general` | **Missing** |
| QA / tester | A sentence in the prompt: "run the tests". Nothing checks it happened | **Weak** |
| Git / release | Plain `bash`. No commit, branch or PR conventions | **Weak** |
| Project tracking | `todo_write`, `aidlc-state.md`, audit log | Good |
| Team memory | Project memory and shared board | Good |
| Security | Permissions, sandbox option, scrubbing | Good |

## Gaps

Severity: **P0** blocks trusting the product, **P1** the agent will visibly fall short of a team, **P2** useful, **P3** hygiene.

| ID | Sev | Gap | Evidence | Fix |
| :-- | :-- | :--- | :--- | :--- |
| G1 | P0 | Never tested on a real model. Free-tier models differ most in tool calling and edit format; `/aidlc` has only run against the scripted provider | `tests/integration` uses a fake provider; the progress file lists "no real-model run" | A small eval set (6 to 8 tasks on fixture repos, run headless) that reports pass rate per model |
| G2 | P0 | Work is not merged. `main` on origin stops at the docked-panels PR; 14 commits on this branch plus `feat/aidlc-engine` and `feat/azli-command` are local only | `git log main..HEAD`, `git branch -a` | Push and merge in order: azli-command, aidlc-engine, file-editing |
| G3 | P1 | Verification is advice, not a gate. The agent can finish a turn with broken types or failing tests | Prompt step 4 only; no code path runs checks | Per-project `verify` commands (auto-detected from `package.json`), run automatically at the end of a turn that edited files; failure goes back to the model, capped at 2 rounds |
| G4 | P1 | No reviewer or tester role | `profiles.ts` has three profiles | Add `reviewer` (read-only, reads `git diff`, reports problems) and call it from the main prompt when a turn changed 3 or more files |
| G5 | P1 | Git workflow is whatever the model improvises | No commit or PR guidance; prompt says "do not commit unless asked" | Ship `/commit` and `/pr` as default custom commands (prompts, not new tools) with conventions: small commits, message style, branch off main |
| G6 | P1 | Worktree subagent results are not integrated. The parent gets a path and a stat, and must merge by hand; kept worktrees pile up | `finishWorktree` returns a summary only | Tell the parent the exact merge command, and add `/worktrees clean` |
| G7 | P1 | Test and typecheck commands prompt in `accept-edits`, so the verify loop would stall on prompts | `permissions.ts`: only read-only bash is auto-allowed | Auto-allow the detected verify commands (exact match) |
| G8 | P1 | 25 steps is low for real work; a long task stops mid-way with no plan to resume except typing "continue" | `limits.agent.maxStepsPerTurn` | Raise to 40 and turn on the per-turn token budget, so cost is the limit rather than step count |
| G9 | P2 | `/aidlc` is opt-in and the plain agent never suggests it | No complexity check anywhere | One prompt line: for work spanning several modules, suggest `/aidlc` before starting. Do not auto-switch yet |
| G10 | P2 | Bash is unrestricted in Code Generation and Build and Test; sandbox is off and ignores the network | `writesCode`, `freeBash`; `sandbox: false` default | Turn the sandbox on by default where available, with a clear opt-out |
| G11 | P2 | No `web_search`, no image input | `tools/` list | One optional search tool behind a provider key. Images later |
| G12 | P2 | 72 synchronous file and process calls; `grep` and `glob` walk on the main thread | `grep -rn readFileSync src` | Measure on a large repo first; fix only the walks that freeze the TUI |
| G13 | P2 | Conversation is not rewound by `/rewind`; subagents track file reads separately; `@file` mentions do not count as reads for the read-first rule | Earlier audit S4; edit-tool notes | Count `@file` as a read (cheap); leave the rest |
| G14 | P3 | Docs overlap: README, PRD, `AUDIT_AND_ROADMAP.md`, `IMPROVEMENT_PLAN.md`, `PROVIDER_ROUTING_PLAN.md` and now this file | Repo root | Add a status line to each old document and point to one index |
| G15 | P3 | 65 empty `catch` blocks hide failures; CI runs one Linux job, and the sandbox tests only apply on macOS or Linux with bwrap | grep; `ci.yml` | Log the ones on user-visible paths; add a macOS job |
| G16 | P3 | Not packaged: `npm link`, name availability and a release workflow are still open | Progress notes | Do last, after G1 shows it works |

## Status after the fixes

Fixed on this branch and covered by tests: G3, G4, G5, G6, G7, G8, G9, G10, G12 (measured: 250 ms on 2,100 files; the fallback grep now yields), G13 (`@file` counts as a read), G14, G15 (macOS CI job; failures that used to be swallowed are now reported, see below), and the eval runner for G1.

Error handling: `src/core/problems.ts` collects problems, shows them as warnings in the TUI and on stderr in headless mode, and writes them to `~/.apzur/problems.log`. These used to fail silently and now report: broken `settings.json`, corrupt credentials and providers files (moved aside as `.corrupt-<time>` so the next save cannot overwrite them), quota and usage files, damaged session lines, unreadable AI-DLC state and overrides, profiles and commands, checkpoint manifests, MCP messages and failing event listeners. A worktree that cannot be inspected is now kept instead of deleted. The TUI also restores the terminal on an uncaught exception. About 50 `catch` blocks remain on purpose: they are best-effort probes (is this a git repo, can this file be stat-ed during a search) with a safe fallback.

Not done:
- **G1, running the eval.** The runner and six tasks exist (`bun run eval`), and a test proves each task fails before the agent works. No real model has run them yet, because that needs a provider key and spends tokens.
- **G2, merging.** Nothing is pushed or merged; that is your call.
- **G11, web search and images.** Skipped: it needs a search provider choice.
- **G16, packaging.** Skipped until G1 shows the agent works.
- **`/worktrees clean`.** Not built. The worktree summary now gives the exact merge and discard commands instead.

Behaviour changes to know about: the bash sandbox is now on by default where the OS tool exists; the step limit is 40 and a turn is capped at 1,000,000 tokens (both later removed, see the fourth pass); the project cannot set `verify` or `sandbox`.

## Second pass: loop and commands

Checked the turn loop (steps, steering, stop hook, verify, subagents) and every way to run a command (TUI built-ins, prompt commands from `.apzur/commands`, headless `-p`, CLI flags). Fixed:

- `/rewind` with no id rewound only the final reply of the last turn, which never has edits, so it restored nothing. It now undoes every step of the last turn and says when there was nothing to undo.
- A command file named like a built-in (`help.md`, `clear.md`) silently replaced the built-in, while the popup still showed the built-in. Built-ins now win and the TUI names the ignored files. Files whose names no command can match (`fix.tests.md`) are reported and skipped.
- A slash command typed while a turn or `/aidlc` ran was sent to the model as steering text. Commands that change the session now wait with a message; `/help`, `/context`, `/memory`, `/agents`, `/mode`, `/router` and `/exit` still run.
- Calling the read-only reviewer, or a subagent in its own worktree, made the main tree count as edited and ran the checks for nothing.
- `azcode -p "/commit"` sent the literal text; prompt commands now expand in headless mode too.
- Unknown CLI options, a stray argument, a missing option value, a bad `--output-format` or `--max-steps` were ignored; they now stop with a message.
- `/mode bogus` cycled the mode; it now lists the valid modes.
- `/help` was a hand-kept list missing `/providers`, `/router`, `/help` and the prompt commands. It is now built from the same list as the `/` popup. `/router` is in the popup, and the duplicate `/sessions` row is folded into `/resume` (both still work).

- `/provider` and `/providers` were two commands (one ignored its arguments) that opened the same panel. They are now one command, `/providers`, with `add`, `list`, `test` and `remove`; `/provider` still works.

Left as is: `/rewind` restores files but not the conversation.

## Third pass: routing, AI-DLC and the normal flow

- **Routing:** only the first byte had a timeout. A provider that sent one chunk and then went quiet (common on free tiers) hung the turn until Esc. A stream that sends nothing for 90 s (`router.streamIdleTimeoutMs`) is now dropped and the request fails over, with the partial reply reset.
- **AI-DLC:** `/aidlc <new request>` was ignored whenever `aidlc-docs/aidlc-state.md` existed. After a finished run it printed "complete" again and did nothing, so a second run needed a manual delete. Now a finished run is moved to `aidlc-docs-<time>/` and the new one starts; an unfinished run is kept and the user is told to resume it or move it. `/aidlc resume` on a finished run says it is complete.
- **AI-DLC:** stopping a stage with Esc ended the run with no message. Every stop now says where it stopped and to type `/aidlc resume`, once.
- **Headless:** the checks ran silently, failovers were not shown, and text from separate steps ran together on one line. `Verifying`, the result and `Switched from ... to ...` now go to stderr, and each step's text starts on a new line. A command denied for lack of permission now says which `--allow` rule would permit it.

## Plan

Four phases, each shippable on its own. Sizes: S under half a day, M about a day.

**Phase A: ship and prove (G2, G1)**
1. Push the three branches and merge them in order. (S)
2. Build the eval set: 6 to 8 tasks (fix a failing test, add a function with tests, rename across files, a multi-file feature, a bug that needs reading logs, one `/aidlc` run). Run headless, record pass or fail, tokens and steps per model. (M)
3. Run it on two free models. Fix whatever breaks first in the prompts or tool schemas. (M)

**Phase B: close the loop (G3, G7, G8)**
1. `verify` setting plus auto-detection from `package.json` scripts (`typecheck`, `test`, `lint`). (S)
2. Run it at the end of a turn that edited files, using the same mechanism as the stop hook; feed failures back at most twice. (M)
3. Auto-allow those exact commands. Raise the step limit and enable the token budget. (S)

**Phase C: team roles (G4, G5, G6, G13)**
1. `reviewer` profile and the main-prompt rule for when to call it. (S)
2. `/commit` and `/pr` default commands. (S)
3. Worktree merge instructions and `/worktrees clean`; count `@file` as a read. (S)

**Phase D: make plan-first the default path (G9, G10)**
1. The complexity hint. Collect a week of real use before going further. (S)
2. Sandbox on by default where available. (S)
3. Only then decide whether `/aidlc` becomes the default mode.

**Later, only if needed:** G11 to G16.

## What I would not build

- LSP diagnostics or a full IDE-style analysis: the verify commands give most of the value.
- More AI-DLC stages, an Operations phase, or the 2.x engine: Inception and Construction are enough until a real run shows a hole.
- Role-play "agent personas" that chat with each other: a reviewer subagent that reads a diff is cheaper and checkable.
- Telemetry, cost dashboards, an orchestration UI.
- A database, a server mode or a plugin marketplace.

## Limits of this audit

- No real-model run, no large-repo performance test, no TUI session beyond earlier pty checks.
- G6 and G7 come from reading the code, not from reproducing a failure.
- Severity ratings are my judgement.

## Fourth pass: limits

The 40-step limit cut long tasks off, and the 1,000,000-token turn budget was stricter still: every step resends the whole context, so at 50K tokens of context it stopped a turn after about 20 steps. Both are now off by default (0). What stops a runaway turn instead:

- the loop guard: after 3 repeat warnings with no successful edit in between, the turn stops with a message (`maxGuardHitsPerTurn`);
- Esc, at any time;
- caps where nobody is watching: subagents 80 steps (was 20), the reviewer 30 (was 15), headless `-p` 200 unless `--max-steps` is given (`0` = no limit).

All of these can be set in `~/.apzur/settings.json` under `limits.agent`.

## Fifth pass: seeing and stopping subagents

Subagents used to show only as one chat line each. Now:

- the prompt box border shows `⧉ N subagents running · M queued · /agents` while any are active;
- `/agents` lists every subagent of the session with status, elapsed time, tool calls, steps and tokens; `Enter` shows its recent tool calls, its report or error and the transcript path; `x` stops that agent alone (it also works on queued ones);
- Esc stops background subagents together with the turn (they used to keep running unseen);
- a permission prompt from a subagent no longer closes an open panel: the panel comes back after the prompt is answered.

