# AI-DLC workflow: build progress

Built-in, 1.x-style AI-DLC workflow for Azli, started with `/aidlc <request>`.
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

### Phase 2: rest of Inception
- [ ] reverse-engineering (existing code only)
- [ ] user-stories (plan, then generate)
- [ ] application-design
- [ ] units-generation
- [ ] Plan files with `[ ]` checkboxes tracked by the driver

### Phase 3: Construction
- [ ] Per-unit loop: functional-design, nfr-requirements, nfr-design, infrastructure-design (conditional)
- [ ] code-generation: plan, approval, step-by-step generation with checkbox updates
- [ ] build-and-test files
- [ ] Request Changes loop, resume mid-unit

### Phase 4: polish
- [ ] TUI gate and question panels (click to answer)
- [ ] Headless `--aidlc` with `--auto-approve` (every auto-approval logged)
- [ ] README and screenshots
- [ ] Per-project stage overrides in `.apzur/aidlc/`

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
