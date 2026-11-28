# AI-DLC workflow: build progress

Built-in, 1.x-style AI-DLC workflow for azcode, started with `/aidlc <request>`.
Reference: awslabs/aidlc-workflows v1.0.1 (core-workflow.md, common/question-format-guide.md, construction/code-generation.md).
Long-term goal: make this the default way the agent works, not a separate command.

Branch: `feat/aidlc-engine` (Phase 1), cut from `feat/azli-command`.

## Design in one paragraph

The model does the thinking inside a stage. Code enforces the process: a driver runs one `runTurn` per stage, checks the output file exists, runs the question-file loop, opens the approval gate, writes `aidlc-docs/aidlc-state.md` and appends `aidlc-docs/audit.md`. The model never edits the state or audit files.

## Phases

### Phase 1: engine and Inception (current)
- [x] Progress file
- [x] Stage registry (`src/aidlc/stages.ts`)
- [x] State file read/write (`src/aidlc/state.ts`)
- [x] Audit log (`src/aidlc/audit.ts`)
- [x] Driver: stage run, question-file loop, output check, approval gate, resume (`src/aidlc/driver.ts`)
- [x] Stages: workspace-detection, requirements-analysis, workflow-planning
- [x] `/aidlc <request>` and `/aidlc resume` in the TUI
- [x] Unit tests for state, audit, driver (fake runner)
- [x] Integration test with the scripted provider
- [x] Live check in the TUI (scripted provider, real pty)

### Phase 2: rest of Inception (done)
- [x] reverse-engineering (brownfield only, skipped by default)
- [x] user-stories (plan, then generate)
- [x] application-design (plan, then generate)
- [x] units-generation (plan, then generate; `## Units` list is machine-readable for Phase 3)
- [x] Plan files with `[ ]` checkboxes tracked by the driver
- [x] Stage routing: `- <stage-id>: run|skip — reason` lines in earlier outputs decide conditional stages
- [x] Live TUI check

### Phase 3: Construction (done)
- [x] Per-unit loop in build order: functional-design, nfr-requirements, nfr-design, infrastructure-design (conditional, plan then generate), code-generation (always)
- [x] Units read from the `## Units` list in unit-of-work.md, slugged; a single unit `main` when units-generation was skipped
- [x] State keys per unit (`code-generation@api`), `## Units` and `## Construction` sections in aidlc-state.md
- [x] Per-unit routing overrides: `- functional-design@worker: skip — reason`; nfr-design is skipped when nfr-requirements was
- [x] code-generation: plan, approval, step-by-step generation with checkbox tracking; code goes in the workspace root, summary in aidlc-docs
- [x] build-and-test: runs the real build and tests, records the results, takes feedback at its gate
- [x] Request Changes loop, resume mid-unit, and resume of a Phase 2 state file
- [x] Live TUI check with two units

### Phase 4: polish (done)
- [x] Write scope: file-editing tools (write_file, edit_file, multi_edit) can only write inside `aidlc-docs/` during every stage except Code Generation; `bash` is limited to read-only commands in the same stages (Code Generation and Build and Test keep free `bash`)
- [x] TUI gate and question panels (letter, arrows or click; Other and free text use a typing box; Esc cancels the run)
- [x] Headless `--aidlc` with `--auto-approve`, every auto decision marked in the audit
- [x] Per-project and global stage prompt overrides (`.apzur/aidlc/<stage-id>.md`, `<stage-id>.plan.md`); routing instructions always kept
- [x] README section, screenshots (`tui-aidlc-questions.svg`, `tui-aidlc-gate.svg`), `/aidlc` in the `/` menu

## Decisions
- Questions go in `aidlc-docs/<stage>-questions.md` with A/B/C/Other options and an `[Answer]:` tag, as in 1.x.
- Application code goes in the workspace root, documents only in `aidlc-docs/`.
- Operations phase stays a placeholder, as in 1.x.
- Opt-in extensions from 1.x are out of scope.

## Open risks
- Weaker models drifting inside a stage; needs a real-model run after Phase 1.
- Stage prompts other than code-generation are written from the core workflow and still need checking against the original files.

## Log
- Phase 1 started.
- Phase 1 code done: 191 tests pass, tsc clean. Not done: live TUI check, write-scope enforcement per stage (stage prompts say docs only, nothing checks it yet), gate shown as a plain question (panel is Phase 4).
- Live TUI check passed: questions file, gates, changes requested, approve and finish all worked; state and audit files correct. Rough edges for Phase 4: the `/aidlc` line is not echoed, the composer gives no hint while waiting at a gate, and Esc does nothing at a gate (it only stops a running stage, and `/aidlc resume` continues after that).
- Rough edges fixed: `/aidlc` line echoed, composer title shows when a reply is expected, Esc cancels a waiting gate (audit logs it, `/aidlc resume` continues), and a resumed stage is told not to redo an already answered questions file.
- Phase 2 done: 199 tests pass, tsc clean, live pty run walked questions, plan gates, routing skips (reverse-engineering, units-generation) and finished. New state value `planned` marks an approved plan awaiting generation.
- Phase 2 notes: routing lines are the contract between stages (a missing line means run, except reverse-engineering which skips). In 1.x, Units Generation requires Application Design; here units can still run when design is skipped, and the routing decision is the user's call at the Workflow Planning gate. Prompts for user-stories and units-generation follow the 1.x detail files; application-design and reverse-engineering prompts are written from the core workflow and not yet compared to their detail files.
- Phase 3 done: 205 tests pass, tsc clean, live pty run built two units (api, worker) and ran build-and-test; real code files landed in the workspace root, docs in aidlc-docs.
- Phase 3 notes: functional-design, nfr-requirements, nfr-design and infrastructure-design skip by default unless Workflow Planning routes them to run; code-generation and build-and-test always run. Operations is a placeholder, as in 1.x. Construction prompts follow functional-design, code-generation and build-and-test from the 1.x detail files; nfr and infrastructure prompts come from the core workflow.
- Phase 4 done: 222 tests pass, tsc clean, live pty runs of the panels and a headless run against the scripted provider. Remaining: a run against a real model and Operations stays a placeholder.
- Bash scope fixed: documentation stages allow only read-only shell commands (the existing read-only policy, no pipes or redirects) and skip the permission prompt for them; Code Generation and Build and Test keep free `bash`, which the opt-in sandbox can confine.
