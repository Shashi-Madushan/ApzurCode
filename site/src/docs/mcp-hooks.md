---
title: MCP servers and hooks
description: Give azcode more tools, or run your own commands before and after it acts.
---
Both are set in `~/.apzur/settings.json`. azcode ignores them in a project's own settings file, because they start programs on your machine.

## Add an MCP server

azcode starts local MCP servers that talk over standard input and output. Servers that you reach by URL are not supported.

```json ~/.apzur/settings.json
{
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "env": { "EXAMPLE_SETTING": "value" }
    }
  }
}
```

Restart azcode to load it. The tools get names like `mcp__files__read_file`. You can use these names in permission rules.

- A tool that the server marks as read-only runs without asking.
- Other MCP tools ask in `manual` and `accept-edits`, run in `auto`, and are blocked in `plan`.
- Servers run outside the sandbox. Only add ones you trust.
- Variables that look like secrets are not passed on. If a server needs a token, put it in `env`.

If a server does not start, azcode shows a warning and goes on without it.

## Hooks

A hook runs your own shell command at a set moment.

| Hook | When it runs | What exit code 2 does |
| :-- | :-- | :-- |
| `preToolUse` | Before a tool runs | Blocks the tool. The model sees your output as the reason |
| `postToolUse` | After a tool runs | Adds your output to the result the model sees. It does not undo the tool |
| `userPromptSubmit` | When you send a prompt | Adds your output to the prompt. It does not block it |
| `stop` | When the model says it is done | Sends your output back once, so the model continues |

This one stops every command that contains `docker`:

```json ~/.apzur/settings.json
{
  "hooks": {
    "preToolUse": [
      {
        "matcher": "bash",
        "command": "if grep -q docker; then echo 'Ask me before using docker'; exit 2; fi"
      }
    ]
  }
}
```

`matcher` is a tool name. `*` matches any text, so `"mcp__*"` covers all MCP tools. For `userPromptSubmit` and `stop`, use `"*"`.

Your command gets details as JSON on standard input:

```json Standard input
{
  "event": "bash",
  "tool": "bash",
  "args": { "command": "docker ps" }
}
```

A hook has 10 seconds to finish. Hooks run outside the sandbox and without variables that look like secrets.
