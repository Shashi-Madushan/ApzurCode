---
title: Sessions and rewind
description: Go back to old work, undo file changes, and keep notes between sessions.
---
azcode saves every conversation on your machine as it happens.

## Continue where you stopped

```bash
azcode -c
```

This opens the latest session for the folder and shows its conversation.

{{shot resume | azcode after starting with -c, showing the earlier question and answer}}

To open an older one, type `/resume`. The newest session is first. Press <kbd>Enter</kbd> to open a session. Press <kbd>Space</kbd> to mark sessions and <kbd>d</kbd> to delete them.

You can also open a session by its id. An id that does not exist stops with an error and exit code 2.

```bash
azcode --session sess_mxnevtn4_1ca50067
```

## Undo file changes

```text Prompt
/rewind
```

`/rewind` puts back the files that the last turn changed and removes the files it created. Your conversation stays as it is.

{{shot rewind | azcode reports: Rewound the last turn: restored 1 file}}

- Edits made with azcode's own tools are always saved first.
- Changes made by shell commands can be restored only inside a Git repository, and not for very large changes.
- It restores files only. It cannot undo things like a pushed commit or a changed database.

## Go back in the conversation

`/tree` shows the points in your conversation. Pick one to continue from there. The later messages are kept as another branch.

`/fork` copies the conversation into a new session, so you can try something else and keep the first one.

## Long conversations

A model can only read a limited amount of text at once. azcode makes room by itself:

1. At 60% full, it drops repeated file reads and shortens old output.
2. At 75% full, it writes a summary of the older part. Recent messages stay complete.

Type `/context` to see how full it is. Type `/compact` to summarize now, and add a focus if you like: `/compact keep the API design`.

## Instructions and memory

azcode loads these files at the start:

| File | What it is for |
| :-- | :-- |
| `AGENTS.md` or `CLAUDE.md` in your project | Rules for this project. `/init` creates a starter file |
| `~/.apzur/AGENTS.md` | Your rules for every project |
| `~/.apzur/USER.md` | Preferences azcode saved about how you work |
| `MEMORY.md` in `~/.apzur/projects/` | Notes azcode saved about this project |

Type `/memory` to see what is loaded. After a turn that changes files, azcode also adds one line about it to the project notes. To stop that, see [Configuration](configuration.html#all-settings).

## Where sessions are stored

Sessions are plain text files in `~/.apzur/sessions/`. They contain your prompts, file contents and command output, so treat that folder as private. azcode keeps them until you delete them or set `sessionRetentionDays`.
