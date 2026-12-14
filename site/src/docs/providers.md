---
title: Providers and models
description: Connect a hosted provider or a local model, then choose which model does the work.
---
azcode works with any provider that has an OpenAI-compatible `/v1/chat/completions` endpoint.

> **Testing so far.** The automated tests use a scripted local provider. Hosted providers have not been checked with real keys yet. If one gives you trouble, please [open an issue]({{repo}}/issues).

## Add a key

There are two ways. A key in an environment variable wins over a saved one.

**In your shell.** Set the variable from the table below before you start azcode.

**In the app.** Type `/providers`, pick a provider and press <kbd>Enter</kbd>. Paste the key and press <kbd>Enter</kbd> again. azcode saves it and tests the connection.

{{shot provider-key | The form for pasting an API key for a provider | Saved keys go to ~/.apzur/credentials.json, which only your user can read.}}

You can add more than one key for a provider. azcode moves to the next key when one reaches its limit.

```bash
export GROQ_API_KEY="first-key,second-key"
```

## Providers that are on by default

{{providers}}

The catalog has {{providerCount}} providers in total. The rest start switched off. {{relayCount}} of them are community relays, which means your prompts go through a third party. Press <kbd>Space</kbd> on a provider in `/providers` to switch it on or off. A warning sign marks providers with terms you should read first.

Print the whole list with:

```bash
azcode providers
```

## Use a local model

Start Ollama or LM Studio, then let azcode find your models:

```bash
azcode providers refresh ollama
azcode --provider ollama -m qwen2.5-coder:14b
```

Use a model name you have already pulled. After the refresh, your local models also appear in `/model`.

## Add another provider

In `/providers`, press <kbd>a</kbd>. Choose a template, or enter your own name, base URL and key.

Keys in the `/providers` panel:

| Key | Action |
| :-- | :-- |
| `Enter` or `k` | Set the key |
| `a` | Add a provider |
| `e` | Edit the provider |
| `t` | Test the connection |
| `Space` | Switch it on or off |
| `d` | Clear the key, or remove a provider you added |
| `m` | Show its models |
| `Tab` | Go to the fallback chain |

## Pick a model

Press <kbd>Ctrl</kbd>+<kbd>P</kbd> or type `/model`. Type to search, then press <kbd>Enter</kbd>. azcode remembers your choice.

{{shot models | The model picker with auto, auto:fast and auto:long at the top | Models you have a key for are marked ready.}}

With an empty search box, these keys also work: `f` marks a favourite, `c` sets the model that writes context summaries, and `r` refreshes the list.

To choose for one run only, give both the provider and the model:

```bash
azcode --provider groq -m llama-3.3-70b-versatile
```

## How auto works

`auto` is the default. It picks the best model you can use and stays on it for the whole conversation. If that route fails or hits a limit, azcode tries the next one:

1. the same model with another key
2. the same model from another provider
3. another model of the same size or larger
4. a smaller model

There are two more pools: `auto:fast` for small, quick models and `auto:long` for models with a context of 200,000 tokens or more. You can make your own:

```text Prompt
/router pool review groq/llama-3.3-70b-versatile mistral/codestral-latest
```

Then pick `auto:review` in `/model`.

If you choose one exact model, azcode can still switch when that model stops working. It tries the same model elsewhere, then the models in your fallback chain.

## See routes and limits

Type `/router`, or run `azcode router status`, to see each route, its remaining quota and any wait time.

{{shot router | The router status listing routes with their state}}

| Command | What it does |
| :-- | :-- |
| `azcode router status` | List the routes |
| `azcode router probe` | Test which models can call tools |
| `azcode router reset` | Clear waiting times after rate limits |

Models that cannot call tools natively still work. azcode uses a text format for them.
