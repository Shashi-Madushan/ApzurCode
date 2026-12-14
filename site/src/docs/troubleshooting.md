---
title: Troubleshooting
description: Common problems and how to fix them.
---
## The azcode command is not found

Run `npm link` again in the repository folder. If it is still missing, npm's `bin` folder is not in your `PATH`. This prints where npm puts commands. Add its `bin` folder to your `PATH`:

```bash
npm prefix -g
```

If you see `env: bun: No such file or directory`, install [Bun](https://bun.sh), or start azcode with Node.js as shown in [Install](index.html#without-npm-or-with-nodejs-only).

## No usable providers for auto routing

azcode found no key. Set a variable such as `GEMINI_API_KEY` in the same terminal, or type `/providers` and paste a key. Run `azcode providers` to see which ones are ready.

Using only a local model? Run `azcode providers refresh ollama` first, or pick the model in `/model`.

## A provider keeps failing

1. Type `/providers`, select it and press `t` to test the connection.
2. Type `/router` to see if it is waiting after a rate limit.
3. Run `azcode router reset` to clear the waiting times.

## Interactive TUI requires a TTY

You started the full screen app from a script or a pipe. Use `azcode -p "your task"` there.

## No session with that id

Sessions belong to the folder they started in. Go to that folder and use `azcode -c`, or type `/resume` to see the list.

## A command fails with "Operation not permitted"

The sandbox stopped a write outside your project. Add the folder to `allowedDirs` in `~/.apzur/settings.json`:

```json ~/.apzur/settings.json
{
  "allowedDirs": ["/path/to/other-folder"]
}
```

## A command is refused in a script

With `-p` nobody can approve it. The message names the rule to add, for example `--allow "bash(npm run build)"`. See [Scripts and flags](headless.html#allow-what-it-needs).

## Project settings are ignored

Settings that control what runs on your machine only work in `~/.apzur/settings.json`. The [settings table](configuration.html#all-settings) shows which ones.

## The checks run the wrong command

Set your own list with `verify`, or set it to `false` to switch the checks off. Put it in `~/.apzur/settings.json`.

## The screen looks broken

- azcode needs a terminal with UTF-8 and 24-bit colour.
- Below 74 columns it uses a smaller header.
- Press <kbd>Ctrl</kbd>+<kbd>L</kbd> to draw the screen again.

## Find the error log

Warnings and errors are saved in `~/.apzur/problems.log`. Damaged files are moved aside, not overwritten.

Still stuck? [Open an issue]({{repo}}/issues) with your azcode version, your system and the message you see. Remove keys and private paths first.
