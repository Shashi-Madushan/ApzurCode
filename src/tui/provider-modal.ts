import { EXTRA_PROVIDER_TEMPLATES } from "../providers/presets.ts";
import type { ProviderRegistry } from "../providers/registry.ts";
import type { ProviderConfig } from "../providers/types.ts";
import type { KeyEvent } from "./keyparser.ts";
import type { OverlayBox } from "./modals.ts";
import { STYLE } from "./screen.ts";

export interface ProviderFormField {
  key: "id" | "name" | "baseUrl" | "apiKeyEnv" | "rawKey";
  label: string;
  placeholder: string;
  value: string;
  mask?: boolean;
  readOnly?: boolean;
}

export type ProviderSubmode =
  | null
  | { kind: "set_key"; providerId: string; providerName: string; value: string }
  | { kind: "add_preset"; selectedIdx: number }
  | { kind: "edit_form"; isNew: boolean; step: number; fields: ProviderFormField[] }
  | { kind: "confirm_delete"; providerId: string; isBuiltin: boolean };

export interface ProviderManagerState {
  tab: "providers" | "fallback";
  selectedIdx: number;
  fallbackIdx: number;
  submode: ProviderSubmode;
  statusMessage?: string;
  statusIsError?: boolean;
}

export function createProviderManagerState(initialSubmode: ProviderSubmode = null): ProviderManagerState {
  return {
    tab: "providers",
    selectedIdx: 0,
    fallbackIdx: 0,
    submode: initialSubmode,
  };
}

export function createProviderEditForm(existing?: Partial<ProviderConfig>, isNew = true): ProviderSubmode {
  return {
    kind: "edit_form",
    isNew,
    step: isNew && existing?.id ? 4 : 0, // Jump straight to API key field if pre-filled from a preset!
    fields: [
      {
        key: "id",
        label: "Provider ID",
        placeholder: "e.g. cerebras, together, custom",
        value: existing?.id ?? "",
        readOnly: !isNew,
      },
      {
        key: "name",
        label: "Display Name",
        placeholder: "e.g. Cerebras Free",
        value: existing?.name ?? "",
      },
      {
        key: "baseUrl",
        label: "OpenAI-Compatible Base URL",
        placeholder: "e.g. https://api.example.com/v1",
        value: existing?.baseUrl ?? "",
      },
      {
        key: "apiKeyEnv",
        label: "Env Var Name (optional)",
        placeholder: "e.g. CEREBRAS_API_KEY",
        value: existing?.apiKeyEnv ?? "",
      },
      {
        key: "rawKey",
        label: "API Key (saved locally 0600)",
        placeholder: "Paste key here (masked)",
        value: "",
        mask: true,
      },
    ],
  };
}

export function renderProviderManagerModal(
  state: ProviderManagerState,
  registry: ProviderRegistry,
  maxBody: number
): OverlayBox {
  // Submode 1: Inline masked API Key editor
  if (state.submode?.kind === "set_key") {
    const masked = state.submode.value
      ? "*".repeat(state.submode.value.length)
      : `${STYLE.dim}Paste or type API key...${STYLE.reset}`;
    return {
      title: `Set API Key — ${state.submode.providerName}`,
      subtitle: "Stored locally in ~/.apzur/credentials.json (0600 permissions) and tested via /v1/models",
      lines: [
        "",
        `${STYLE.cyan}❯ API Key:${STYLE.reset} ${masked}${STYLE.cyan}▌${STYLE.reset}`,
        "",
        `${STYLE.dim}Tip: Cmd+V paste is supported. Leave blank and press Enter to cancel.${STYLE.reset}`,
      ],
      footer: "Enter: Save & Test Connection · Esc: Back",
    };
  }

  // Submode 2: Choose Preset Template or Custom Endpoint
  if (state.submode?.kind === "add_preset") {
    const existingIds = new Set(registry.getProviders().map((p) => p.id));
    const templates = EXTRA_PROVIDER_TEMPLATES.filter((t) => !existingIds.has(t.id));
    const choices = [
      ...templates.map((t) => ({
        label: `${t.name} (${t.id})`,
        detail: `${t.freeTier ? "[free] " : ""}${t.baseUrl}`,
      })),
      {
        label: "+ Custom OpenAI-Compatible Endpoint",
        detail: "Enter any custom base URL, headers & API key",
      },
    ];
    const presetMode = state.submode;
    if (presetMode.selectedIdx >= choices.length) {
      presetMode.selectedIdx = Math.max(0, choices.length - 1);
    }

    const lines = [
      "",
      ...choices.map((c, idx) => {
        const sel = idx === presetMode.selectedIdx;
        const row = `${sel ? "▸ " : "  "}${c.label}  ${STYLE.dim}${c.detail}${STYLE.reset}`;
        return sel ? `${STYLE.bgSelect}${STYLE.bold}${row}${STYLE.reset}` : row;
      }),
      "",
    ];
    return {
      title: "Add LLM Provider — Choose Template or Custom",
      subtitle: "Presets pre-fill the OpenAI-compatible base URL so you only paste your API key",
      lines,
      footer: "↑/↓ move · Enter: Configure · Esc: Back",
    };
  }

  // Submode 3: Add / Edit Provider Form
  if (state.submode?.kind === "edit_form") {
    const formMode = state.submode;
    const bodyLines = formMode.fields.map((f, idx) => {
      const isCur = idx === formMode.step;
      const valText = f.value
        ? f.mask
          ? "*".repeat(f.value.length)
          : f.value
        : `${STYLE.dim}${f.placeholder}${STYLE.reset}`;
      const prefix = isCur ? `${STYLE.cyan}▸ ${STYLE.bold}` : "  ";
      const caret = isCur && !f.readOnly ? `${STYLE.cyan}▌${STYLE.reset}` : "";
      const ro = f.readOnly ? ` ${STYLE.dim}(fixed)${STYLE.reset}` : "";
      return `${prefix}${f.label}:${STYLE.reset} ${valText}${caret}${ro}`;
    });
    return {
      title: state.submode.isNew ? "Add OpenAI-Compatible Provider" : "Edit Provider Configuration",
      subtitle: "Use ↑/↓ or Tab to move between fields · Press Enter on the last field to Save & Test",
      lines: ["", ...bodyLines, ""],
      footer: "Enter: Next / Save & Test · Tab/↑/↓: Switch field · Esc: Back",
    };
  }

  // Main 2-tab view
  const tab1 =
    state.tab === "providers"
      ? `${STYLE.bgSelect}${STYLE.bold} 1. Providers & API Keys ${STYLE.reset}`
      : `${STYLE.dim} 1. Providers & API Keys ${STYLE.reset}`;
  const tab2 =
    state.tab === "fallback"
      ? `${STYLE.bgSelect}${STYLE.bold} 2. 429 Fallback Chain (${registry.getFallbackChain().length}) ${STYLE.reset}`
      : `${STYLE.dim} 2. 429 Fallback Chain (${registry.getFallbackChain().length}) ${STYLE.reset}`;

  const statusLine = state.statusMessage
    ? [
        "",
        `${state.statusIsError ? STYLE.red : STYLE.green}${state.statusMessage}${STYLE.reset}`,
      ]
    : [];

  if (state.tab === "providers") {
    const providers = registry.getProviders();
    if (state.selectedIdx >= providers.length) {
      state.selectedIdx = Math.max(0, providers.length - 1);
    }
    const maxRows = Math.max(3, maxBody - 5);
    const start = Math.max(0, state.selectedIdx - Math.floor(maxRows / 2));
    const slice = providers.slice(start, start + maxRows);

    const rowsOut = slice.map((p, i) => {
      const sel = start + i === state.selectedIdx;
      const enabled = p.enabled !== false;
      const ready = enabled && registry.isConfigured(p);
      const dot = !enabled
        ? `${STYLE.dim}◌${STYLE.reset}`
        : ready
          ? `${STYLE.green}●${STYLE.reset}`
          : `${STYLE.yellow}○${STYLE.reset}`;
      const src = registry.getProviderCredentialSource(p);
      const keyBadge = !p.apiKeyRequired
        ? "no key"
        : src === "env"
          ? `env:${p.apiKeyEnv}`
          : src === "saved"
            ? "saved key"
            : "needs key";
      const tier = p.local ? "local" : p.freeTier ? "free" : "custom";
      const count = registry.getCachedModelCount(p.id);
      const keyCount = registry.getKeyCount(p);
      const keysNote = p.apiKeyRequired && keyCount > 1 ? ` ×${keyCount}` : "";
      const meta = `[${tier} · ${keyBadge}${keysNote} · ${count} models${!enabled ? " · disabled" : ""}${p.tosNote ? " · ⚠ terms" : ""}]`;
      const row = `${sel ? "▸ " : "  "}${dot} ${p.id.padEnd(13)} ${p.name}  ${STYLE.dim}${meta}${STYLE.reset}`;
      return sel ? `${STYLE.bgSelect}${STYLE.bold}${row}${STYLE.reset}` : row;
    });

    const confirmLines =
      state.submode?.kind === "confirm_delete"
        ? [
            "",
            `${STYLE.red}${STYLE.bold}${
              state.submode.isBuiltin
                ? `Clear saved API key for "${state.submode.providerId}"?`
                : `Remove custom provider "${state.submode.providerId}" & its key?`
            } Press [y] to confirm or any other key to cancel.${STYLE.reset}`,
          ]
        : [];

    return {
      title: `Provider & API Key Manager`,
      subtitle: `${tab1}   ${tab2}   ${STYLE.dim}(Tab to switch)${STYLE.reset}`,
      lines: ["", ...rowsOut, ...confirmLines, ...statusLine],
      hits: slice.map((_, i) => ({ line: 1 + i, index: start + i })),
      footer: "Enter/k: Set Key · a: Add · e: Edit · t: Test · Space: On/Off · d: Delete/Clear · m: Models · Esc: Close",
    };
  }

  // Tab 2: 429 Fallback Chain
  const chain = registry.getFallbackChain();
  if (state.fallbackIdx >= chain.length) {
    state.fallbackIdx = Math.max(0, chain.length - 1);
  }
  const chainLines =
    chain.length === 0
      ? [`${STYLE.dim}  (Fallback chain is empty — press [a] to add models for automatic 429 failover)${STYLE.reset}`]
      : chain.map((ref, idx) => {
          const sel = idx === state.fallbackIdx;
          const cfg = registry.getProviderConfig(ref.providerId);
          const ready = cfg && cfg.enabled !== false && registry.isConfigured(cfg);
          const dot = ready ? `${STYLE.green}●${STYLE.reset}` : `${STYLE.yellow}○${STYLE.reset}`;
          const row = `${sel ? "▸ " : "  "}${idx + 1}. ${dot} ${ref.providerId}/${ref.modelId} ${STYLE.dim}[${ready ? "ready" : "not ready"}]${STYLE.reset}`;
          return sel ? `${STYLE.bgSelect}${STYLE.bold}${row}${STYLE.reset}` : row;
        });

  return {
    title: `429 Automatic Failover Chain`,
    subtitle: `${tab1}   ${tab2}   ${STYLE.dim}(Tab to switch)${STYLE.reset}`,
    lines: [
      "",
      `${STYLE.dim}When your active model hits HTTP 429/503, Apzur Code automatically fails over in this order:${STYLE.reset}`,
      "",
      ...chainLines,
      ...statusLine,
    ],
    hits: chain.map((_, idx) => ({ line: 3 + idx, index: idx })),
    footer: "↑/↓ move · [ / ] reorder priority · a: Add Model · d/Del: Remove · Tab: Providers · Esc: Close",
  };
}

export interface ProviderModalCallbacks {
  close: () => void;
  scheduleRender: () => void;
  openModelsForProvider: (providerId: string) => void;
  openAddFallbackModelPicker: () => void;
  logSystem: (msg: string) => void;
}

export async function handleProviderManagerKey(
  ev: KeyEvent,
  state: ProviderManagerState,
  registry: ProviderRegistry,
  cb: ProviderModalCallbacks
): Promise<void> {
  // Handle confirm_delete submode
  if (state.submode?.kind === "confirm_delete") {
    if (ev.type === "char" && ev.text.toLowerCase() === "y") {
      const { providerId, isBuiltin } = state.submode;
      if (isBuiltin) {
        registry.clearProviderCredential(providerId);
        state.statusMessage = `Cleared saved API key for "${providerId}".`;
        state.statusIsError = false;
      } else {
        registry.removeProvider(providerId);
        state.statusMessage = `Removed custom provider "${providerId}".`;
        state.statusIsError = false;
      }
    }
    state.submode = null;
    cb.scheduleRender();
    return;
  }

  // Handle set_key submode
  if (state.submode?.kind === "set_key") {
    if (ev.type === "escape") {
      state.submode = null;
    } else if (ev.type === "backspace") {
      state.submode.value = state.submode.value.slice(0, -1);
    } else if (ev.type === "char" || ev.type === "paste") {
      state.submode.value += ev.text.replace(/\r?\n/g, "");
    } else if (ev.type === "enter") {
      const keyVal = state.submode.value.trim();
      const targetId = state.submode.providerId;
      state.submode = null;
      if (keyVal) {
        registry.setProviderApiKey(targetId, keyVal);
        registry.setProviderEnabled(targetId, true);
        state.statusMessage = `Saved key for "${targetId}". Testing /v1/models...`;
        state.statusIsError = false;
        cb.scheduleRender();
        const res = await registry.testProvider(targetId);
        if (res.ok) {
          state.statusMessage = `✓ Connected to "${targetId}" · ${res.modelCount} models discovered (${res.latencyMs}ms)`;
          state.statusIsError = false;
        } else {
          state.statusMessage = `Key saved, but probe failed: ${res.error}`;
          state.statusIsError = true;
        }
      }
    }
    cb.scheduleRender();
    return;
  }

  // Handle add_preset submode
  if (state.submode?.kind === "add_preset") {
    const existingIds = new Set(registry.getProviders().map((p) => p.id));
    const templates = EXTRA_PROVIDER_TEMPLATES.filter((t) => !existingIds.has(t.id));
    const total = templates.length + 1;

    if (ev.type === "escape") {
      state.submode = null;
    } else if (ev.type === "up" || (ev.type === "wheel" && ev.direction === "up")) {
      state.submode.selectedIdx = Math.max(0, state.submode.selectedIdx - 1);
    } else if (ev.type === "down" || (ev.type === "wheel" && ev.direction === "down")) {
      state.submode.selectedIdx = Math.min(total - 1, state.submode.selectedIdx + 1);
    } else if (ev.type === "enter") {
      const tpl = templates[state.submode.selectedIdx];
      state.submode = tpl ? createProviderEditForm(tpl, true) : createProviderEditForm(undefined, true);
    }
    cb.scheduleRender();
    return;
  }

  // Handle edit_form submode
  if (state.submode?.kind === "edit_form") {
    const field = state.submode.fields[state.submode.step]!;
    if (ev.type === "escape") {
      state.submode = null;
    } else if (ev.type === "up" || (ev.type === "tab" && ev.shift)) {
      state.submode.step = Math.max(0, state.submode.step - 1);
    } else if (ev.type === "down" || ev.type === "tab") {
      state.submode.step = Math.min(state.submode.fields.length - 1, state.submode.step + 1);
    } else if (ev.type === "backspace" && !field.readOnly) {
      field.value = field.value.slice(0, -1);
    } else if ((ev.type === "char" || ev.type === "paste") && !field.readOnly) {
      field.value += ev.text.replace(/\r?\n/g, "");
    } else if (ev.type === "enter") {
      if (state.submode.step < state.submode.fields.length - 1) {
        state.submode.step++;
      } else {
        const vals = Object.fromEntries(state.submode.fields.map((f) => [f.key, f.value.trim()])) as Record<
          ProviderFormField["key"],
          string
        >;
        state.submode = null;
        if (vals.id && vals.baseUrl) {
          const prev = registry.getProviderConfig(vals.id);
          const cfg: ProviderConfig = {
            ...(prev ?? {
              type: "openai-compatible",
              freeTier: true,
              enabled: true,
              quirks: { maxTokensField: "max_tokens", includeStreamUsage: true },
            }),
            id: vals.id,
            name: vals.name || vals.id,
            baseUrl: vals.baseUrl,
            apiKeyEnv: vals.apiKeyEnv || undefined,
            apiKeyRequired: Boolean(vals.apiKeyEnv || vals.rawKey || prev?.apiKeyRequired),
            enabled: true,
          };
          registry.addOrUpdateProvider(cfg, vals.rawKey || undefined);
          state.statusMessage = `Saved "${vals.id}". Testing /v1/models...`;
          state.statusIsError = false;
          cb.scheduleRender();
          const res = await registry.testProvider(vals.id);
          if (res.ok) {
            state.statusMessage = `✓ Connected to "${vals.id}" · ${res.modelCount} models (${res.latencyMs}ms)`;
            state.statusIsError = false;
            cb.logSystem(`Configured provider "${vals.id}" (${res.modelCount} models discovered).`);
          } else {
            state.statusMessage = `Saved "${vals.id}", probe returned: ${res.error}`;
            state.statusIsError = true;
          }
        }
      }
    }
    cb.scheduleRender();
    return;
  }

  // Main 2-tab navigation
  if (ev.type === "escape") {
    cb.close();
    return;
  }
  if (ev.type === "tab") {
    state.tab = state.tab === "providers" ? "fallback" : "providers";
    state.statusMessage = undefined;
    cb.scheduleRender();
    return;
  }

  // Tab 1: Providers & API Keys
  if (state.tab === "providers") {
    const providers = registry.getProviders();
    const cur = providers[state.selectedIdx];

    if (ev.type === "up" || (ev.type === "wheel" && ev.direction === "up")) {
      state.selectedIdx = Math.max(0, state.selectedIdx - 1);
    } else if (ev.type === "down" || (ev.type === "wheel" && ev.direction === "down")) {
      state.selectedIdx = Math.min(Math.max(0, providers.length - 1), state.selectedIdx + 1);
    } else if ((ev.type === "enter" || (ev.type === "char" && ev.text.toLowerCase() === "k")) && cur) {
      state.submode = { kind: "set_key", providerId: cur.id, providerName: cur.name, value: "" };
    } else if (ev.type === "char" && ev.text.toLowerCase() === "a") {
      state.submode = { kind: "add_preset", selectedIdx: 0 };
    } else if (ev.type === "char" && ev.text.toLowerCase() === "e" && cur) {
      state.submode = createProviderEditForm(cur, false);
    } else if (ev.type === "char" && ev.text === " " && cur) {
      const nextEnabled = cur.enabled === false;
      registry.setProviderEnabled(cur.id, nextEnabled);
      state.statusMessage = `${nextEnabled ? "Enabled" : "Disabled"} provider "${cur.id}".`;
      state.statusIsError = false;
    } else if (ev.type === "char" && ev.text.toLowerCase() === "t" && cur) {
      state.statusMessage = `Testing "${cur.id}" (/v1/models)...`;
      state.statusIsError = false;
      cb.scheduleRender();
      const res = await registry.testProvider(cur.id);
      if (res.ok) {
        state.statusMessage = `✓ "${cur.id}" connected · ${res.modelCount} models (${res.latencyMs}ms)`;
        state.statusIsError = false;
      } else {
        state.statusMessage = `✗ "${cur.id}" failed: ${res.error}`;
        state.statusIsError = true;
      }
    } else if ((ev.type === "delete" || (ev.type === "char" && ev.text.toLowerCase() === "d")) && cur) {
      state.submode = {
        kind: "confirm_delete",
        providerId: cur.id,
        isBuiltin: registry.isBuiltinProvider(cur.id),
      };
    } else if (ev.type === "char" && ev.text.toLowerCase() === "m" && cur) {
      cb.openModelsForProvider(cur.id);
      return;
    }
    cb.scheduleRender();
    return;
  }

  // Tab 2: 429 Fallback Chain
  const chain = registry.getFallbackChain();
  if (ev.type === "up" || (ev.type === "wheel" && ev.direction === "up")) {
    state.fallbackIdx = Math.max(0, state.fallbackIdx - 1);
  } else if (ev.type === "down" || (ev.type === "wheel" && ev.direction === "down")) {
    state.fallbackIdx = Math.min(Math.max(0, chain.length - 1), state.fallbackIdx + 1);
  } else if (ev.type === "char" && (ev.text === "[" || ev.text === "K")) {
    state.fallbackIdx = registry.moveFallbackItem(state.fallbackIdx, -1);
    state.statusMessage = "Updated 429 fallback priority.";
    state.statusIsError = false;
  } else if (ev.type === "char" && (ev.text === "]" || ev.text === "J")) {
    state.fallbackIdx = registry.moveFallbackItem(state.fallbackIdx, 1);
    state.statusMessage = "Updated 429 fallback priority.";
    state.statusIsError = false;
  } else if (ev.type === "delete" || (ev.type === "char" && ev.text.toLowerCase() === "d")) {
    if (registry.removeFromFallbackChain(state.fallbackIdx)) {
      state.fallbackIdx = Math.min(state.fallbackIdx, Math.max(0, registry.getFallbackChain().length - 1));
      state.statusMessage = "Removed model from 429 fallback chain.";
      state.statusIsError = false;
    }
  } else if (ev.type === "char" && ev.text.toLowerCase() === "a") {
    cb.openAddFallbackModelPicker();
    return;
  }
  cb.scheduleRender();
}
