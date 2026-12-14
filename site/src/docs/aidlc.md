---
title: AI-DLC workflow
description: Take a larger request through requirements, design and code, with your approval between stages.
---
Use this when a request needs decisions before code. azcode has a built-in version of the [AI-DLC 1.x](https://github.com/awslabs/aidlc-workflows) workflow.

```text Prompt
/aidlc add team accounts with roles
```

## What happens

1. azcode works through one stage and writes a document.
2. If it needs a decision, it asks you. Answer with a letter, the arrow keys or a click.
3. At an approval step, you approve the document or ask for changes.
4. It goes on to the next stage.

{{shot aidlc-questions | A question with the options 3 fixed retries, Exponential backoff and Other}}

At an approval step, press <kbd>a</kbd> to approve or <kbd>c</kbd> to ask for changes. With `c`, the stage runs again with your note. <kbd>Esc</kbd> stops the run.

{{shot aidlc-gate | The approval step with Approve and Request changes}}

## Stages

| Phase | Stages |
| :-- | :-- |
| Inception | Workspace Detection, Reverse Engineering, Requirements Analysis, User Stories, Workflow Planning, Application Design, Units Generation |
| Construction | For each part: Functional Design, NFR Requirements, NFR Design, Infrastructure Design, Code Generation. Then Build and Test |
| Operations | A placeholder, as in AI-DLC 1.x |

Some stages are skipped when the request does not need them. You can change that at the Workflow Planning step.

## Files

Documents, progress and a log of every decision (`audit.md`) go in `aidlc-docs/` in your project. Stages that only write documents cannot change your code.

## Continue later

```text Prompt
/aidlc resume
```

You can have one open run in a project. To drop it, move the `aidlc-docs/` folder away.

## Run it without questions

```bash
azcode -p "add team accounts with roles" --aidlc --auto-approve
```

The model answers its own questions and every step is approved for you. `audit.md` marks these choices, so you can review them after.

## Change a stage's prompt

Put a file named after the stage in `.apzur/aidlc/`, or in `~/.apzur/aidlc/` for all projects. For example, `requirements-analysis.md` replaces the prompt of that stage.
