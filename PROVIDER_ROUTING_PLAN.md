# Provider Routing Plan: free-tier auto-routing without losing prompt cache

> Status: implemented. Kept as the design record for provider routing. The current audit is [docs/AGENT_AUDIT.md](docs/AGENT_AUDIT.md).

Goal: daily caps and rate limits on free tiers should not interrupt a coding session, and the router should keep the prompt cache warm instead of hopping between models.

Basis: audit of `src/providers/*` plus the freellmapi README and architecture docs (routing, quota/cooldown, failover). I did not read freellmapi's source code (GitHub API rate limit was hit), so every freellmapi behaviour below comes from its docs. Provider limits and model names must be re-verified when each catalog entry is written, because free tiers change often.

## 1. Current architecture

`Agent` -> `streamModelResponse` -> `ModelRouter.streamWithFailover(primary, request)`.

| Piece | What it does today |
|---|---|
| `registry.ts` | `providers.json`: provider list, `defaultPrimary`, `defaultCompaction`, a manual `fallbackChain`, cached `/models` results |
| `presets.ts` | 12 hand-written providers and 9 hand-written models |
| `openai-compat.ts` | The only adapter (OpenAI chat-completions SSE), with a few quirks flags |
| `router.ts` | Tries the primary, then the fallback chain in fixed order. Retries 429/503 inline (max 2 attempts), then fails over |
| `rate-limiter.ts` | In-memory sliding RPM/TPM windows and a cooldown, keyed by provider id |
| credentials | One key per provider |

### Problems (verified in code)

1. **`rpd` is declared but never enforced.** `isRateLimited` only checks `rpm` and `tpm`, so daily caps are discovered by hitting a 429. This is the main cause of interrupted sessions.
2. **Partial output is duplicated on failover.** If a stream dies after text was yielded, the router moves to the next candidate and `streamModelResponse` appends the new answer to the old partial text. No reset event exists.
3. **Every request starts at the primary.** After failing over, the next request tries the primary again (the cooldown is only 15s by default). This causes thrash and loses the prompt cache on every hop.
4. **Cooldowns are per provider, not per model or key.** One model's 429 benches the whole provider. Free tiers usually limit per model, with a few account-wide pools (OpenRouter, Cloudflare, NVIDIA).
5. **401/403 are not benched.** A dead key is retried first on every request.
6. **Fallback candidates are not capability-checked.** Tool support, context window, vision and TPM ceiling are ignored. A candidate with an 8k window or a 6k TPM cap receives a 60k-token prompt, fails, and the failure is misread as an overflow that triggers emergency compaction.
7. **State is lost on restart.** Daily counters and cooldowns reset when the CLI restarts.
8. **The router ignores provider hints.** `Retry-After` is read, but `x-ratelimit-*` headers and the real limit quoted in error bodies (Groq quotes it in 413/429 messages) are not.
9. **Single key per provider, no pools.** There is no key rotation and no account-wide pool accounting.
10. **No concurrency awareness.** Main agent plus up to 3 parallel subagents can all spend the same free key at once, and the check-then-send gap lets all of them through.
11. **Tool use is brittle on weaker models.** `supportsTools` is a static flag. There are no per-provider JSON-schema fixes, no rescue of tool calls emitted as plain text, and no text fallback.
12. **Catalog is tiny and hand-maintained.** Adding a provider needs code plus presets. Cached-token usage (`cachedTokens`) exists in the types but is never read, so cache hit rate cannot be measured.
13. **No visibility.** The user cannot see which route is serving, remaining daily quota, or why a failover happened.

## 2. What freellmapi does, and what to take

Its model: a self-hosted gateway (Express, SQLite, React dashboard) that exposes one OpenAI-compatible endpoint over about 87 free providers. Per request, a router picks one (provider, model, key) tuple.

| freellmapi feature | Verdict for Apzur Code |
|---|---|
| Per-(provider, model, key) ledger with RPM/RPD/TPM/TPD, UTC-midnight day reset, persisted | **Take.** Fixes problems 1, 4, 7 |
| In-flight leases so concurrent requests see each other's usage | **Take.** Fixes problem 10 |
| Provider-wide pools (OpenRouter daily, NVIDIA RPM, Cloudflare neurons) | **Take**, as data in the catalog |
| Cooldown ladder (2m, 10m, 1h, 24h) with provenance (heuristic, authoritative from Retry-After, credit, tier) | **Take.** Fixes 3 and 5 |
| Learn real limits from error bodies, only ever tightening | **Take.** Fixes 8 |
| Error classification, retry time budget, circuit breaker, attempt trace | **Take** |
| Capability-gated routing (tools, context, vision) | **Take.** Fixes 6 |
| Tool-call rescue (plain-text tool calls become real ones) | **Take.** Fixes 11 and the `supportsTools=false` gap |
| Unified models (same model on several providers, strict in-group failover) | **Take.** Best failover target for quality consistency |
| Named chains/profiles (`auto:coding`) | **Take** |
| Sticky sessions (30 min) plus a handoff note on mid-chat switch | **Take the stickiness. Handoff note unnecessary**: Apzur Code sends the full history on every request |
| Thompson-sampling bandit, "best model per request" scoring | **Skip.** It optimizes quality per request, which is the opposite of cache stability. Too much machinery for one user |
| Gateway server, dashboard, SQLite, encrypted DB, desktop apps, signed remote catalog | **Skip.** Apzur Code is a CLI. Use a JSON catalog file plus optional later sync |
| Fusion, image/audio/video endpoints, multi-client compatibility | **Skip** |

Shortcut worth offering: freellmapi itself is OpenAI-compatible, so a `freellmapi` preset (base URL `http://localhost:3001/v1`, model `auto`) would work today with no code. It is a good escape hatch, but it hides routing from Apzur Code: no cache-aware stickiness, no per-agent pins, no tool-schema control. The native router below is the main plan.

Terms-of-service note from their review: several free tiers restrict use (Cohere forbids personal use, NVIDIA NIM is evaluation-only, Gemini's terms narrowed in 2026), and many providers prohibit multiple accounts to multiply limits. The catalog should carry a `tosNote` field, and multi-key support should be documented as "your own keys, within each provider's terms".

## 3. Design

### 3.1 Cache-first routing (the core rule)

Prompt cache lives per (provider, account, model) and only matches an identical prefix. So:

- **Pin per conversation.** Each (session, agent role) holds a `pinnedTarget`. Every request tries the pin first. The router leaves it only when the pin is unusable: cooling down, over a hard limit, auth error, capability miss, or repeated failures.
- **No bounce back.** After leaving, the new target becomes the pin. Returning to the "preferred" target happens only at a natural cache break, never mid-run.
- **Natural cache breaks are the rebalance points:** a compaction (history prefix rewritten anyway), a new session, or a new top-level user turn when the pin has under a threshold of daily headroom. Switching there is free.
- **Proactive switch before the wall.** If the pin has under about 10% daily headroom, switch at the next cache break rather than waiting for a 429 in the middle of a tool loop.
- **Failover preference order** (quality and cache cost):
  1. same model, another key of the same provider (same behaviour, may keep a similar cache),
  2. same model on another provider (unified model group),
  3. another model in the same tier,
  4. a lower tier, with a visible warning.
- **Keep the prefix stable.** Already true for the system prompt and append-only history. Additions: stable tool order, stable JSON key order in tool schemas, and a pass-through `prompt_cache_key` (OpenAI-style) where the provider supports it.
- **Measure it.** Parse cached-token usage (`prompt_tokens_details.cached_tokens` and provider equivalents) into `usage.cachedTokens`, and show hit rate per route in `/router`.
- **Subagents pin separately.** An explore subagent has a different system prompt, so its cache is unrelated to the parent's. It uses a cheaper pool (`auto:fast`) with its own pin, and cannot knock the main agent off its route.

### 3.2 Modules (all under `src/providers/`)

```
catalog/        built-in provider+model data (JSON), user overrides in ~/.apzur/catalog.json
adapters/       openai-compat (existing), anthropic-native, gemini-native (later)
normalize/      message normalizer, tool-schema sanitizer per dialect, tool-call rescue
credentials     N keys per provider (env list or file), labels, per-key status
ledger.ts       per (provider, model, key) windows, pools, leases, persistence
health.ts       error classifier, cooldown ladder + provenance, limit learning
planner.ts      builds the ordered candidate list from needs, pool, pin, ledger
router.ts       executes attempts: time budget, hedge-abort, partial-output reset
```

**Catalog entry** (data, not code; most new providers need only this):

```ts
{ id, name, baseUrl, adapter: "openai-compat", auth: { env, header? },
  signupUrl, tosNote?, pool?: { kind: "rpd"|"rpm"|"tpd", limit, scope: "account" },
  models: [{ id, family, tier: "frontier|large|medium|small", contextWindow,
    maxOutput, tools: "native|rescue|none", vision, reasoning,
    limits: { rpm, rpd, tpm, tpd }, schemaDialect, quirks }] }
```

`family` is what makes unified groups: `gpt-oss-120b` on Groq, Cerebras and OpenRouter share a family and are the first failover targets for each other.

**Ledger.** Sliding minute windows for RPM/TPM, UTC-day windows for RPD/TPD, plus account-wide pools. Estimates tokens before sending (the existing counter), reconciles after `usage`. Leases are taken before sending and released in `finally`, so parallel subagents do not overspend. Per-key concurrency cap from the catalog. State persists to `~/.apzur/router-state.json` (debounced write, atomic rename); on load, expired windows are dropped. Response headers (`x-ratelimit-remaining-*`, `retry-after`) overwrite estimates with authoritative numbers.

**Error classifier -> action.**

| Class | Action |
|---|---|
| minute rate limit (RPM/TPM 429) | short cooldown (about 60-90s), not counted on the ladder; retry once inline if wait is under 5s |
| daily exhausted | bench the (model, key) until UTC midnight or `Retry-After`, source = authoritative |
| 401 / 403 | bench key (5 min), mark `auth`, try the next key or provider; surface a one-time warning |
| 402 / credit, 403 model-not-on-tier | bench 24h, source = credit/tier |
| 413 / TPM "requested > limit" | learn the limit (tighten only), exclude this route for prompts of that size |
| context overflow | do not fail over blindly: route to a larger-window model first, compact only if none fits |
| 5xx / network / timeout | transient: retry once, then next candidate; three in a row opens a short circuit-breaker |
| empty completion / bare `safe` classification output | fail over, no penalty if `finish_reason=length` |
| 400 tool-schema rejected | retry once with the stricter schema dialect, then mark the route `tools: none` for this run |

Escalation ladder per (model, key) over a rolling 24h: 2m, 10m, 1h, 24h; unknown-limit providers capped at 10m; local endpoints capped at 5s.

**Router attempt loop.** Total wall-clock budget (about 45s, with at least one failover hop always allowed). Abort a stalled attempt that has produced no first byte. The router emits a new `route_reset` stream event when failing over after partial output; `streamModelResponse` clears accumulated text, thinking and tool deltas on it. Emits `route` events (`serving`, `switched`, `reason`) for the TUI, and records an attempt trace for headless JSON output and `/router`.

**Capability gating in the planner.** A candidate is eligible only if: context window >= estimated prompt + reserved output; TPM limit >= prompt tokens (or unknown); `tools != none` when the request has tools; vision when images are present; reasoning when the profile demands it. Ineligible candidates are skipped with a recorded reason, not tried.

**Pools and aliases.** `auto` (default coding pool, quality-first order), `auto:fast` (subagents, summaries), `auto:long` (large context), plus user-defined pools in `providers.json` (replaces the manual `fallbackChain`, which migrates into a pool named `custom`). A concrete `provider/model` reference keeps working: it pins that target and uses same-family failover only.

### 3.3 Tool-use robustness

- **Schema dialects:** sanitize JSON-schema per provider family (Gemini rejects unsupported keywords, some providers reject `additionalProperties` or `$ref`, and so on).
- **Tool-call rescue:** parse plain-text tool calls (JSON blocks, Hermes-style `<tool_call>` tags, `name(args)` forms) into real calls, only when the model returned no structured calls, the text parses cleanly, and the name matches a declared tool. This also gives `supportsTools=false` models a path.
- **Capability probe:** `forge providers test <id> --tools` sends a tiny forced tool call and records `native`, `rescue` or `none` per model in router state, instead of trusting static flags.
- **Message normalization on switch:** tool-call ids, `reasoning_content` handling, system-message placement and strict role alternation per provider, so history built on one provider is valid on another.

### 3.4 Config and UX

- Credentials: `GROQ_API_KEY=a,b` style lists or `forge providers add groq --key ...` (repeatable), stored the same way as today.
- `/router` (and `forge router status`): route table with status, key labels, daily and minute headroom, cooldown timers, pin, cache hit rate, last switch reason.
- `/providers` shows signup URLs and "needs key" state; `forge doctor` runs health checks.
- Status line shows the serving route and a one-line notice on every switch, with the reason.
- Headless JSON output includes the attempt trace and per-route usage.

## 4. Phases

| Phase | Scope | Fixes |
|---|---|---|
| **0. Bug fixes** (small, ship first) | Enforce `rpd`; per-(model, key) cooldowns; bench 401/403; `route_reset` for partial output; capability gating of fallback candidates; persist ledger/cooldowns | 1, 2, 4, 5, 6, 7 |
| **1. Catalog and keys** | Move presets to a JSON catalog with model families, tiers and limits; multi-key credentials; migration of existing `providers.json` | 9, 12 |
| **2. Ledger, classifier, ladder** | New `ledger.ts`, `health.ts`; header-driven remaining counts; limit learning; leases and concurrency caps | 3, 8, 10 |
| **3. Planner with pins** | Pools and aliases, session/role pins, failover preference order, rebalance at compaction and new sessions, cached-token tracking | 3, 12, cache goals |
| **4. Tool robustness** | Schema dialects, tool-call rescue, capability probe, message normalization | 11 |
| **5. More providers** | First wave as pure catalog entries; native Anthropic/Gemini adapters only if the OpenAI-compat endpoints prove insufficient | breadth |
| **6. UX and observability** | `/router`, status line, `doctor`, headless attempt trace | 13 |
| **7. Verification** | Fake provider server with scripted 429s, headers, mid-stream failures and slow first bytes; multi-day simulation of the ledger; cache-hit regression test (route must not change while the pin is healthy) | all |

Phases 0 and 1 are independent of the rest and can ship separately. Phases 2 and 3 should land together, since the planner depends on the ledger.

### First-wave providers (catalog entries to verify at implementation time)

Google AI Studio (Gemini), Groq, Cerebras, OpenRouter (`:free` models), Mistral, NVIDIA NIM, GitHub Models, Cloudflare Workers AI, SambaNova, Ollama Cloud, Z.ai / Zhipu, HuggingFace router, plus local Ollama, LM Studio and vLLM (already present). Cohere stays opt-in with its terms warning. Exact limits and model names are intentionally not written down here: they change often, so each entry should be checked against the provider's current docs and then kept fresh by header-learned limits.

## 5. Risks and open decisions

- **Free-tier churn.** Mitigated by header and error-body learning plus a user-editable catalog. A remote signed catalog (as freellmapi does) is possible later and is out of scope here.
- **Quality drift.** Failing from a frontier-tier route to a small model mid-task can degrade results. The planner should prefer same-family failover and show a warning when dropping a tier.
- **Terms of service.** See section 2. Multiple keys are supported, but the docs should say each key must be your own and within the provider's terms.
- **Cache behaviour differs by provider.** Some cache implicitly, some need explicit parameters, some do not cache at all. The plan measures hit rate rather than assuming it.
- **Decision needed:** whether to also ship the `freellmapi` preset as an escape hatch (cheap, recommended) and whether pools should default to quality-first or to most-headroom-first (recommended: quality-first with headroom as a tiebreaker and as the trigger for proactive switching).

## 6. Implementation status

Verification: `tsc --noEmit` clean, `bun test` 100/100 (25 new router/ledger tests with a scripted fake provider). Nothing was run against real provider APIs, and the TUI changes (`/router`, route notices) were type-checked only.

| Phase | Shipped |
|---|---|
| 0 | `rpd`/`tpd` enforced; cooldowns per (model, key) or per key; auth failures benched; `route_reset` discards partial output; candidates gated on context window and token limits; state persisted to `~/.apzur/router-state.json` |
| 1 | Data catalog (`catalog.ts`, 16 providers, 24 models with tier/family/limits); multi-key via `KEY=a,b`; `providers.json` migration (new catalog providers merged in, builtin limits refreshed unless edited) |
| 2 | `ledger.ts` (minute and UTC-day windows, account pools, leases, per-key concurrency cap, header-driven remaining counts, learned limits), `health.ts` (classifier), cooldown ladder with provenance |
| 3 | `planner.ts` (pools `auto`, `auto:fast`, `auto:long`, custom pools; session/role pins; failover order; rebalance only at cache breaks or low headroom); explore subagents use `auto:fast` when the parent is on `auto`; cached-token hit rate per route |
| 4 | Schema dialects with automatic simplified retry, text tool-call rescue, text tool protocol for models without native tools, `/router probe` and `forge router probe` |
| 5 | First-wave providers added as catalog entries, plus a disabled `freellmapi` gateway preset |
| 6 | `/router`, `forge router status|probe|reset`, route/failover notices, key counts and terms warnings in `/providers`, attempt trace and cached tokens in headless JSON |
| 7 | `tests/unit/router.test.ts` |

### Differences from the plan

- Hedge-abort of a stalled attempt is a first-byte timeout (60s). A consecutive-failure circuit breaker is not implemented; the attempt cap (12) and the 45s failover budget bound the work instead.
- `prompt_cache_key` is only sent to a provider whose id is `openai`; no catalog provider uses it yet. Cache stability comes from pinning and the append-only prompt.
- No native Anthropic or Gemini adapters: every catalog entry uses an OpenAI-compatible endpoint.
- No remote catalog sync and no automatic ToS enforcement; `tosNote` is informational.

### Caveats

- Limits and model ids in `catalog.ts` are best-effort defaults written from memory and not verified against each provider today. Header and error-body learning tightens them at runtime, but a wrong model id will just 404 and be benched for a day. Check each entry before relying on it.
- Local providers (Ollama, LM Studio, vLLM) join `auto` only after `/provider test` has discovered their models.
- With `auto`, the context window used for compaction is the pinned route's window (or the best candidate's before the first call); a failover to a smaller-window route is skipped when the prompt would not fit.

### Providers imported from FreeLLMAPI

The catalog now has 50 providers. From FreeLLMAPI's registry: its 28 OpenAI-compatible relays that we did not already have (disabled, flagged `community`, no models, with a third-party-prompts warning), and the providers it implements with custom adapters. Most of those turned out to be OpenAI-compatible with small quirks, so they are catalog entries plus adapter options: Cloudflare (`account_id:api_token` key, account URL, empty assistant content), Zhipu (bigmodel.cn), ModelScope, Pollinations, AI Horde (anonymous key, non-streaming JSON, `max_tokens` floor, usage estimated, 120s timeout, text tool protocol). Puter is the only genuinely different protocol and has its own adapter (`puter.ts`, NDJSON, wire-model map, text tool protocol). Google's native Gemini API was not added: the OpenAI-compatible Gemini endpoint already covers chat and tools.

Caveats: the Puter adapter and the AI Horde, Cloudflare and ModelScope entries are tested only against mocked responses, never the live services. Model ids for those providers are best-effort. Provider limits and neuron metering for Cloudflare are not modeled; Apzur Code relies on 429s there.
