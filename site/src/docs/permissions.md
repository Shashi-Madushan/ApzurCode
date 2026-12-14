---
title: Permissions and sandbox
description: What azcode may do by itself, when it asks, and what protects your files.
---
## The four modes

Press <kbd>Shift</kbd>+<kbd>Tab</kbd> to change mode, or type `/mode` and a name. New sessions start in `accept-edits`.

Each bar is what azcode does by itself. At the cursor it stops and asks you.

{{modes}}

- **plan** only reads. It blocks edits, web pages and all shell commands. Use it to explore or to agree on a plan first.
- **manual** asks before edits, web pages and most shell commands.
- **accept-edits** edits files in your project without asking. Web pages and most shell commands still ask.
- **auto** also runs simple read-only commands such as `cat`, `head` and `wc`. It fetches web pages and uses MCP tools without asking. Other shell commands still ask.

Common test and check commands, such as `npm test`, `bun test`, `cargo test` and `go test`, are allowed in every mode except plan. So are `ls`, `pwd`, `git status`, `git diff` and `git log`.

## When azcode asks

{{shot permission | A permission prompt for the command bun run lint}}

| Key | Choice |
| :-- | :-- |
| `y` | Allow it once |
| `a` | Allow this exact request until you close azcode |
| `n` or `Esc` | Do not allow it |

azcode asks before it reads or searches a secret file, in every mode. This covers `.env` files, SSH keys, `.aws`, `.gnupg` and `credentials.json`. Folder searches leave these files out and say so. Files such as `.env.example` are treated as normal files.

{{shot secret | A permission prompt for read_file(.env)}}

## Write your own rules

Put rules in `~/.apzur/settings.json`:

```json ~/.apzur/settings.json
{
  "permissions": {
    "allow": ["bash(npm run build)", "bash(git add *)"],
    "deny": ["bash(git push*)"],
    "requireApproval": ["edit_file(package.json)"]
  }
}
```

- `deny` always wins.
- `requireApproval` asks even when a mode or an `allow` rule would run it.
- `allow` runs without asking. A rule with `*` never covers a command that joins or redirects others, or one that names a secret file.

A project can have its own `.apzur/settings.json`. There, only `deny` and `requireApproval` are used, so a project you download cannot give itself more access.

## The sandbox

Shell commands, background commands and the automatic checks run in a sandbox. They can write only to:

- your project folder
- temp folders
- package caches, such as `~/.npm` and `~/.cargo`
- folders you list in `allowedDirs`

The sandbox does not limit reading or network access. It uses `sandbox-exec` (seatbelt) on macOS and `bwrap` (bubblewrap) on Linux. If that tool is missing, commands run without a sandbox, so install bubblewrap on Linux. The Linux sandbox has not been tested by hand yet.

To switch it off, set `"sandbox": false` in `~/.apzur/settings.json`.

## Automatic checks

After a turn that changed files, azcode runs your project's checks. If they fail, it sends the output back to the model, at most twice.

| Your project has | What runs |
| :-- | :-- |
| A `check` script in `package.json` | Only `check` |
| Other scripts in `package.json` | `typecheck`, `lint` and `test`, if they exist |
| `Cargo.toml` | `cargo test` |
| `go.mod` | `go vet ./...` and `go test ./...` |

If azcode itself changed the scripts in `package.json`, it asks before it runs them. To use other commands, set `verify` in [your settings](configuration.html#all-settings).

## Keys in output

Text in tool output that looks like an API key or a private key is replaced before the model sees it. Commands start without environment variables that look like secrets. This catches common formats, not every possible secret.
