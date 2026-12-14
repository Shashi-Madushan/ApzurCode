---
title: Install
description: Get azcode running and finish a first task in a few minutes.
---
## What you need

- macOS or Linux.
- [Node.js](https://nodejs.org) 22.18 or newer. npm comes with it.
- An API key for one provider, or a local model in Ollama or LM Studio.

## 1. Install azcode

```bash
npm install -g azcode
```

Check that it works:

```bash
azcode --version
```

### Without installing

This downloads azcode and starts it in the current folder:

```bash
npx azcode
```

azcode works in the folder you start it from, so run it inside your project.

## 2. Add a key

Set the variable for your provider before you start azcode:

```bash
export GEMINI_API_KEY="your-key"
```

You can also start azcode without a key and type `/providers` to paste one there. See [Providers and models](providers.html) for every variable name and for local models.

## 3. Start it in your project

```bash
cd your-project
azcode
```

{{shot welcome eager | The azcode start screen with its wordmark, the project folder, model, mode, context use and an empty prompt | The header shows your folder, model, permission mode and how full the context is.}}

## 4. Give it a task

Type what you want and press <kbd>Enter</kbd>. For example:

```text Prompt
add a retry to fetchUser in @src/api.ts
```

azcode reads the code, makes the edit and shows you the diff. When it wants to run a shell command, it asks first. Then it runs your project's own checks.

{{shot edit | A finished task with a read, an edit shown as a diff, a lint command and passing checks | A finished task. Press Ctrl+O to see full tool output.}}

Not happy with the result? Type `/rewind` to undo the file changes.

## Update or remove

To update to the newest version:

```bash
npm install -g azcode@latest
```

To remove the command, run `npm uninstall -g azcode`. Your settings and sessions stay in `~/.apzur` until you delete that folder.
