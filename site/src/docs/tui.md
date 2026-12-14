---
title: Using the app
description: The screen, keyboard shortcuts, slash commands and file mentions.
---
Run `azcode` in your project to open the full screen app. Your conversation is in the middle and the prompt is at the bottom. Panels open just above the prompt.

## Keyboard shortcuts

| Key | Action |
| :-- | :-- |
| `Enter` | Send the prompt |
| `Alt+Enter` or `Shift+Enter` | Start a new line |
| `Esc` | Close a panel, or stop the current task and its subagents |
| `Shift+Tab` | Change permission mode |
| `Ctrl+P` | Pick a model |
| `Ctrl+O` | Show or hide thinking and full tool output |
| `PgUp` and `PgDn` | Scroll the conversation |
| `End` | Jump to the newest message when the prompt is empty |
| `↑` and `↓` | Go through earlier prompts |
| `Ctrl+U` | Clear the prompt |
| `Ctrl+C` | Stop the current task. Press it twice to exit |

Some terminals do not send `Shift+Enter` as its own key. Use `Alt+Enter` there.

## Use the mouse

Scroll with the wheel. Click a choice, model, session or suggestion to pick it. To select text, hold <kbd>Shift</kbd> while you drag. In some macOS terminals the key is <kbd>Option</kbd>.

## Give directions while it works

You can type while azcode is busy. Your message goes in before its next step, so you can correct it without starting again. Press <kbd>Esc</kbd> to stop it completely.

## Attach files with @

Type `@` and part of a name to find a file or folder. Press <kbd>Tab</kbd> or <kbd>Enter</kbd> to insert it.

{{shot mentions | A list of files that match the text after the @ sign}}

- A file is attached with its contents, up to 12,000 characters. azcode can read the rest itself.
- A folder is attached as a list of up to 60 names.
- The list leaves out what `.gitignore` and `.apzurignore` exclude.

> **Take care with secrets.** If you type the name of a secret file yourself, such as `@.env`, its contents are sent to the model. azcode only asks first when the model wants to read it.

## Slash commands

Type `/` to see them all.

{{shot slash | The slash command list above the prompt}}

| Command | What it does |
| :-- | :-- |
| `/model` | Pick a model |
| `/providers` | Manage providers, keys and the fallback chain |
| `/router` | See routes, limits and model pools |
| `/mode` | Change permission mode, for example `/mode plan` |
| `/agents` | Watch, open and stop subagents |
| `/resume` or `/sessions` | Open or delete saved sessions |
| `/tree` | Go back to an earlier point in the conversation |
| `/fork` | Copy the conversation into a new session |
| `/rewind` | Undo the file changes of the last turn |
| `/compact` | Summarize the conversation now. You can add what to focus on |
| `/context` | See how full the context is |
| `/aidlc` | Run a larger request in stages |
| `/commit` | Commit the current work |
| `/pr` | Write a pull request title and description |
| `/memory` | Show the loaded instructions and notes |
| `/init` | Create a starter `AGENTS.md` |
| `/clear` | Start a new conversation |
| `/help` | Show commands and keys |
| `/exit` | Save and quit |

## Make your own commands

Put a Markdown file in `.apzur/commands/` in your project, or in `~/.apzur/commands/` for all projects. The file name becomes the command. `$ARGUMENTS` is replaced with what you type after it.

```text .apzur/commands/explain.md
Explain $ARGUMENTS to a new team member.
Keep it under ten lines and name the files that matter.
```

Now `/explain the login flow` sends that text. Use only letters, digits, `-` and `_` in the file name.
