---
title: Subagents
description: Let azcode split work between helpers, and watch or stop them.
---
A subagent is a helper with its own task and its own context. azcode starts one when that keeps the main conversation small, or when parts of a job can run at the same time. You can also ask for it: "check these three modules in parallel".

## Built-in helpers

| Name | What it does |
| :-- | :-- |
| `explore` | Reads and searches. It cannot change anything |
| `general` | Can edit files and run commands |
| `reviewer` | Reads your Git changes and reports problems |

Up to three run at once and the rest wait. Helpers follow the same permission mode and rules as the main agent.

{{shot agents-running | The prompt border shows three subagents running and one queued | The prompt border shows how many are active.}}

## Watch and stop them

Type `/agents` to see each helper with its status, time, tool calls and tokens.

{{shot agents-panel | The agents panel listing four subagents}}

Press <kbd>Enter</kbd> to open one and <kbd>x</kbd> to stop it. <kbd>Esc</kbd> during a task stops the main agent and every helper.

{{shot agents-detail | The detail view of one subagent with its task and recent activity}}

## Work in a separate copy

A helper can work in its own Git worktree, so its edits do not touch your files. Ask for it in your prompt: "do this in an isolated worktree". If it changes something, azcode keeps the worktree on an `apzur/` branch and tells you how to review and merge it. If nothing changed, the worktree is removed.

## Make your own

Put a Markdown file in `.apzur/agents/` in your project, or in `~/.apzur/agents/` for all projects.

```text .apzur/agents/docs-writer.md
---
name: docs-writer
description: Updates the docs after a code change
tools: read_file, glob, grep, edit_file
model: auto:fast
maxSteps: 30
---
You update the docs in docs/. Read the changed code first.
Use short sentences. Do not change any code.
```

| Field | Meaning |
| :-- | :-- |
| `name` | The name to use. The file name is used if you leave it out |
| `description` | When this helper is useful |
| `tools` | `all`, `readonly`, or a list of tool names |
| `model` | `auto`, `auto:fast` or `provider/model`. Leave it out to use the normal choice |
| `maxSteps` | The most steps it may take |

Then ask for it by name: "use the docs-writer agent".
