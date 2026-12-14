---
title: Scripts and flags
description: Run one task without the full screen app, from a script or a CI job.
---
## Run one task

```bash
azcode -p "Explain what src/api.ts does"
```

The answer goes to standard output. Warnings, errors and progress go to standard error, so you can save the answer by itself.

If you pipe text in, it is added after your prompt:

```bash
git diff | azcode -p "Review this diff for bugs"
```

## Allow what it needs

Nobody can answer a question in this mode. Anything that would ask is refused, and the model is told why. File edits are allowed by default.

Use `--allow` for each extra thing it may do. You can repeat it:

```bash
azcode -p "Fix the lint errors" --allow "bash(npm run lint:fix)"
```

`*` matches any text, as in `"bash(npm run *)"`. A rule with `*` never allows a command that joins or redirects others, such as one with `&&`, `|` or `>`.

For a read-only run, use `--permission-mode plan`. This mode also blocks every shell command. The mode saved in your settings is not used here, so pass the flag when you need another one. [Permissions and sandbox](permissions.html) explains the rules.

## Output formats

`text` is the default. `json` prints one object at the end:

```json --output-format json
{
  "sessionId": "sess_mxnevtn4_1ca50067",
  "finalText": "src/api.ts has one function, fetchUser.",
  "steps": 1,
  "totalTokens": 3224,
  "cachedTokens": 0,
  "tools": [],
  "routes": [{ "target": "demo/demo-model#0", "outcome": "ok", "startMs": 1, "durationMs": 11 }],
  "error": false,
  "warnings": []
}
```

`stream-json` prints one event per line while it works:

```json --output-format stream-json
{"type":"turn_start","prompt":"explain src/api.ts"}
{"type":"text_delta","text":"src/api.ts has one function, fetchUser."}
{"type":"usage","usage":{"promptTokens":3200,"completionTokens":24},"contextTokens":3200,"contextWindow":128000}
{"type":"turn_end","steps":1,"aborted":false}
```

## Exit codes

| Code | Meaning |
| :-- | :-- |
| `0` | The run finished |
| `1` | An error happened |
| `2` | A flag is wrong, the prompt is missing, or the `--session` id does not exist |
| `130` | The run was stopped, for example with `Ctrl+C` |

A refused command does not change the exit code by itself. Check the result, for example by running your tests after azcode.

## All flags

| Flag | What it does |
| :-- | :-- |
| `-p`, `--prompt <text>` | Run one task and exit |
| `--output-format <format>` | `text`, `json` or `stream-json` |
| `-c`, `--continue` | Continue the latest session in this folder |
| `--session <id>` | Continue one session |
| `--provider <id>` | Use this provider |
| `-m`, `--model <id>` | Use this model |
| `--permission-mode <mode>` | `plan`, `manual`, `accept-edits` or `auto` |
| `--allow <rule>` | Allow one more thing in a `-p` run |
| `--max-steps <n>` | Stop a `-p` run after this many steps. The default is 200 and `0` means no limit |
| `--aidlc` | With `-p`, run the [AI-DLC workflow](aidlc.html). Needs `--auto-approve` |
| `--auto-approve` | Answer AI-DLC questions and approve its stages automatically |
| `-v`, `--version` | Print the version |
| `-h`, `--help` | Print help |

`azcode providers` and `azcode router` are separate commands. See [Providers and models](providers.html).

## If an MCP server does not start

The run goes on without that server. You will see a line like this on standard error:

```text Standard error
Warning [mcp]: server files: MCP files exited
```
