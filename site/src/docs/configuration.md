---
title: Configuration
description: Where settings live, what each one does, and which ones a project may change.
---
## Settings files

| File | Used for |
| :-- | :-- |
| `~/.apzur/settings.json` | Every project |
| `.apzur/settings.json` in a project | That project only |

You do not need either file. Create one when you want to change something, then restart azcode.

```json ~/.apzur/settings.json
{
  "permissionMode": "accept-edits",
  "permissions": {
    "allow": ["bash(npm run build)"],
    "deny": ["bash(git push*)"]
  },
  "verify": ["npm run typecheck", "npm test"],
  "sessionRetentionDays": 30
}
```

If a file is not valid JSON, azcode shows a warning and uses none of its settings.

## All settings

| Setting | Default | What it does | In a project file |
| :-- | :-- | :-- | :-- |
| `permissionMode` | `"accept-edits"` | The mode at start | Ignored |
| `permissions.allow` | Common checks | Runs without asking | Ignored |
| `permissions.deny` | None | Always blocked | Yes |
| `permissions.requireApproval` | None | Always asks | Yes |
| `sandbox` | `true` | Limits where commands can write | Ignored |
| `verify` | `"auto"` | Checks to run after edits: `"auto"`, a list of commands, or `false` | Ignored |
| `allowedDirs` | None | Other folders azcode may work in | Ignored |
| `mcpServers` | None | [MCP servers](mcp-hooks.html) | Ignored |
| `hooks` | None | [Your own commands at set moments](mcp-hooks.html#hooks) | Ignored |
| `memory.recordProgress` | `true` | Adds one line about each turn to the project notes | Yes |
| `sessionRetentionDays` | `0` | Deletes older sessions at start. `0` keeps them all | Yes |
| `limits` | See below | Sizes, times and step limits | Yes |

Settings marked "Ignored" control what runs on your machine. azcode reads them only from your own file and warns you when a project tries to set them.

## Limits

These are the ones people change most. The full list with defaults is in [limits.ts]({{repo}}/blob/main/src/config/limits.ts).

| Limit | Default | What it does |
| :-- | :-- | :-- |
| `agent.maxStepsPerTurn` | `0` | Stops a turn after this many steps. `0` means no limit |
| `agent.maxTokensPerTurn` | `0` | Stops a turn after this many tokens. `0` means no limit |
| `agent.maxParallelSubAgents` | `3` | Subagents that run at once |
| `compaction.pruneThresholdRatio` | `0.6` | When to trim old output |
| `compaction.compactThresholdRatio` | `0.75` | When to summarize |
| `tools.bashDefaultTimeoutMs` | `120000` | Time limit for a shell command |

```json .apzur/settings.json
{
  "limits": {
    "agent": { "maxStepsPerTurn": 60 },
    "tools": { "bashDefaultTimeoutMs": 300000 }
  }
}
```

Even with no step limit, azcode stops a turn that repeats the same calls without progress.

## Files in ~/.apzur

| Path | What it holds |
| :-- | :-- |
| `settings.json` | Your settings |
| `credentials.json` | Saved API keys |
| `providers.json` | Providers, favourites, pools and the chosen model |
| `sessions/` | Conversations |
| `checkpoints/` | File copies for `/rewind` |
| `projects/` | Notes for each project |
| `usage.jsonl` | One line for each model call |
| `router-state.json` | Quota tracking |
| `problems.log` | Warnings and errors |

To keep all of this somewhere else, set `APZUR_HOME` to another folder.

The folder is named after Apzur, who make azcode. The older commands `azli` and `apzur` still start the same app.

## Ignore files

azcode follows `.gitignore`. Add a `.apzurignore` file to hide more files from search and `@`. It uses the same format.
