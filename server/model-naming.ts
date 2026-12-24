// Unified "Provider · Model" display naming across Pi, Codex, and OpenCode (MIT)
// Copyright (c) 2026 Olmo Pallaroni

import { parseJsonc, setJsoncPath } from "./jsonc";

export const MODEL_NAME_SEPARATOR = " · ";

/**
 * Exact model names (in pinned display order) that must remain untouched without a
 * `"Provider · "` prefix and be placed at the top of harness model lists when present.
 */
export const EXEMPT_EXACT_MODEL_LIST = [
  "Atom",
  "Bolt",
  "Core",
  "Deep",
  "Edge",
  "Flash",
  "Lite",
  "Next",
  "Pro",
  "Ultra",
] as const;

export const EXEMPT_EXACT_MODEL_NAMES: ReadonlySet<string> = new Set(EXEMPT_EXACT_MODEL_LIST);

const EXEMPT_EXACT_MODEL_RANK: ReadonlyMap<string, number> = new Map(
  EXEMPT_EXACT_MODEL_LIST.map((name, idx) => [name, idx]),
);

export function getExemptExactModelRank(name: string | null | undefined): number {
  if (typeof name !== "string") return -1;
  return EXEMPT_EXACT_MODEL_RANK.get(name.trim()) ?? -1;
}

const KNOWN_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  unsloth: "Unsloth",
  freellmapi: "FreeLLMAPI",
  gemini: "Gemini",
  antigravitly: "Gemini",
  openai: "OpenAI",
  "openai-codex": "Codex",
  codex: "Codex",
  anthropic: "Anthropic",
  google: "Google",
  "google-vertex": "Google Vertex",
  "cliproxyapi-google": "Google",
  opencode: "OpenCode",
  "cloudflare-workers-ai": "Cloudflare",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
  "github-copilot": "Copilot",
  "kimi-coding": "Kimi",
  xai: "xAI",
  radius: "Radius",
  meta: "Meta",
  minimax: "MiniMax",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  groq: "Groq",
  openrouter: "OpenRouter",
  together: "Together",
  fireworks: "Fireworks",
  cerebras: "Cerebras",
  perplexity: "Perplexity",
  bedrock: "Bedrock",
  "amazon-bedrock": "Bedrock",
  azure: "Azure",
  ollama: "Ollama",
};

const BRAND_WORD_LABELS: Readonly<Record<string, string>> = {
  ai: "AI",
  api: "API",
  bf16: "BF16",
  claude: "Claude",
  codex: "Codex",
  deepseek: "DeepSeek",
  ernie: "ERNIE",
  fp4: "FP4",
  fp8: "FP8",
  fp16: "FP16",
  gemini: "Gemini",
  gemma: "Gemma",
  gguf: "GGUF",
  github: "GitHub",
  glm: "GLM",
  gpt: "GPT",
  ibm: "IBM",
  int4: "INT4",
  int8: "INT8",
  kimi: "Kimi",
  llama: "Llama",
  llm: "LLM",
  meta: "Meta",
  mistral: "Mistral",
  minimax: "MiniMax",
  mimo: "MiMo",
  openai: "OpenAI",
  opencode: "OpenCode",
  oss: "OSS",
  qwen: "Qwen",
  rl: "RL",
  rp: "RP",
  vl: "VL",
  xai: "xAI",
};

const UPSTREAM_VENDOR_PREFIX_RE = /^(?!Auto:\s)[A-Za-z0-9._-]+:\s+/u;
const SINGLE_LETTER_AFTER_DIGIT_RE = /(?<=[0-9])([bemtv])(?![a-z])/gu;

export function isExemptExactModelName(name: string | null | undefined): boolean {
  if (typeof name !== "string") return false;
  return EXEMPT_EXACT_MODEL_NAMES.has(name.trim());
}

function formatBrandWord(rawWord: string): string {
  let word = rawWord;
  let prefix = "";
  while (word && (word[0] === "(" || word[0] === "[")) {
    prefix += word[0];
    word = word.slice(1);
  }
  if (!word) return prefix;
  let suffix = "";
  while (word && (word.endsWith(")") || word.endsWith(",") || word.endsWith("]"))) {
    suffix = word[word.length - 1] + suffix;
    word = word.slice(0, -1);
  }
  if (!word) return prefix + suffix;
  const formatted =
    BRAND_WORD_LABELS[word.toLowerCase()] ?? (word[0]!.toUpperCase() + word.slice(1));
  return prefix + formatted + suffix;
}

function humanizeSlug(slug: string): string {
  return slug
    .replace(/[-_]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map(formatBrandWord)
    .join(" ");
}

export function resolveProviderDisplayLabel(
  providerKey: string,
  explicitProviderName?: string,
): string {
  const cleanKey = providerKey.trim();
  const known = KNOWN_PROVIDER_LABELS[cleanKey.toLowerCase()];
  if (known) return known;
  const cleanExplicit = explicitProviderName?.trim();
  if (cleanExplicit && cleanExplicit.toLowerCase() !== cleanKey.toLowerCase()) {
    return cleanExplicit;
  }
  return humanizeSlug(cleanKey) || cleanExplicit || cleanKey || "Provider";
}

function stripLeadingProviderToken(
  value: string,
  providerLabel: string,
  requireDotSeparator: boolean,
): string {
  let out = value;
  const lowerPrefix = providerLabel.toLowerCase();
  while (out.toLowerCase().startsWith(lowerPrefix)) {
    const rest = out.slice(providerLabel.length);
    if (requireDotSeparator) {
      const m = /^\s*\u00B7\s*/u.exec(rest);
      if (!m) break;
      out = rest.slice(m[0].length);
    } else {
      if (rest.length > 0 && !/^[\s\u00B7:/_|–—-]/u.test(rest)) break;
      out = rest.replace(/^[\s\u00B7:/_|–—-]+/u, "");
    }
  }
  return out;
}

function normalizeModelSegment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Preserve already human-formatted names (containing spaces or conventional GPT-x.y notation).
  if (/\s/u.test(trimmed) || /^GPT-\d+[a-z]?(?:\.\d+)*(?:-[A-Za-z0-9]+)*$/u.test(trimmed)) {
    return trimmed.replace(UPSTREAM_VENDOR_PREFIX_RE, "").replace(/\s+/gu, " ").trim();
  }
  const leaf = trimmed.split("/").filter(Boolean).at(-1) ?? trimmed;
  if (/^GPT-\d+[a-z]?(?:\.\d+)*(?:-[A-Za-z0-9]+)*$/iu.test(leaf)) {
    return leaf
      .replace(/^gpt-/i, "GPT-")
      .replace(/-([a-z])/g, (_, ch: string) => `-${ch.toUpperCase()}`);
  }
  return leaf
    .replace(UPSTREAM_VENDOR_PREFIX_RE, "")
    .replace(/[-_:]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .map(formatBrandWord)
    .join(" ")
    .replace(SINGLE_LETTER_AFTER_DIGIT_RE, (_, ch: string) => ch.toUpperCase())
    .replace(/(\d+[bB])\s+It\b/gu, "$1 IT");
}

/**
 * Formats a harness model display name as `"Provider · Model"`, leaving models named
 * exactly one of the 10 exempt names (`Atom`, `Bolt`, `Core`, `Deep`, `Edge`, `Flash`,
 * `Lite`, `Next`, `Pro`, `Ultra`) completely untouched. Idempotent on repeated calls.
 */
export function formatProviderModelName(
  providerKey: string,
  rawNameOrId: string,
  explicitProviderName?: string,
): string {
  const trimmed = String(rawNameOrId ?? "").trim();
  if (!trimmed) return resolveProviderDisplayLabel(providerKey, explicitProviderName);
  if (isExemptExactModelName(trimmed)) {
    return trimmed;
  }

  const providerLabel = resolveProviderDisplayLabel(providerKey, explicitProviderName);
  // Keep Kimi's catalog model names intact ("Kimi · Kimi K3") while avoiding duplicate prefixes elsewhere.
  const keepModelBrand = providerKey.trim().toLowerCase() === "kimi-coding";

  let remainder = stripLeadingProviderToken(trimmed, providerLabel, true);
  // If already prefixed with a different explicit "X · Y" provider header, keep it untouched.
  if (remainder === trimmed && trimmed.includes(MODEL_NAME_SEPARATOR)) {
    return trimmed;
  }

  const displayName = normalizeModelSegment(remainder);
  if (isExemptExactModelName(displayName)) {
    return displayName;
  }

  let body = displayName;
  if (!keepModelBrand) {
    body = stripLeadingProviderToken(body, providerLabel, false);
  }
  return body ? `${providerLabel}${MODEL_NAME_SEPARATOR}${body}` : providerLabel;
}

export interface PiModelsStoreEntry {
  id?: string;
  name?: string;
  type?: string;
}

export type PiModelsStore = Record<
  string,
  {
    models?: readonly PiModelsStoreEntry[];
  }
>;

/**
 * Applies `"Provider · Model"` naming across ALL models in Pi's `models.json` — both custom
 * provider `models[]` arrays AND built-in/discovered providers from `models-store.json` via
 * Pi's native `modelOverrides` / `imageModelOverrides` / `classifierModelOverrides` schema.
 * Leaves exact matches of the 10 exempt names untouched.
 */
export function applyPiModelNamingToJson(
  existingModelsJsonRaw: string,
  modelsStore: PiModelsStore = {},
): { content: string; changed: boolean; formattedCount: number } {
  const parsed = existingModelsJsonRaw.trim() ? (JSON.parse(existingModelsJsonRaw) as unknown) : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { content: existingModelsJsonRaw, changed: false, formattedCount: 0 };
  }

  const doc = structuredClone(parsed) as Record<string, unknown>;
  const providers =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? (doc.providers as Record<string, unknown>)
      : {};
  doc.providers = providers;

  let formattedCount = 0;

  // 1. Format all custom models already declared in models.json and pin exempt models first.
  for (const [providerKey, rawProv] of Object.entries(providers)) {
    if (!rawProv || typeof rawProv !== "object" || Array.isArray(rawProv)) continue;
    const prov = rawProv as Record<string, unknown>;
    const explicitName = typeof prov.name === "string" ? prov.name : undefined;
    if (Array.isArray(prov.models)) {
      for (const rawModel of prov.models) {
        if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) continue;
        const model = rawModel as Record<string, unknown>;
        const id = typeof model.id === "string" ? model.id.trim() : "";
        const currentName = typeof model.name === "string" && model.name.trim() ? model.name.trim() : id;
        if (!currentName) continue;
        const nextName = formatProviderModelName(providerKey, currentName, explicitName);
        if (model.name !== nextName) {
          model.name = nextName;
          formattedCount++;
        }
      }

      // Hoist exact exempt models to the top of this provider's models[] in Atom..Ultra order.
      const pinned: Array<{ rank: number; idx: number; item: unknown }> = [];
      const rest: unknown[] = [];
      prov.models.forEach((rawModel, idx) => {
        const name =
          rawModel && typeof rawModel === "object" && !Array.isArray(rawModel)
            ? (rawModel as Record<string, unknown>).name
            : undefined;
        const rank = getExemptExactModelRank(typeof name === "string" ? name : undefined);
        if (rank >= 0) {
          pinned.push({ rank, idx, item: rawModel });
        } else {
          rest.push(rawModel);
        }
      });
      if (pinned.length > 0) {
        pinned.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
        prov.models = [...pinned.map((p) => p.item), ...rest];
      }
    }
  }

  // 2. Apply native Pi overrides for built-in/discovered providers from models-store.json.
  for (const [providerKey, storeEntry] of Object.entries(modelsStore)) {
    const storeModels = Array.isArray(storeEntry?.models) ? storeEntry.models : [];
    if (storeModels.length === 0) continue;

    const existingProvRaw = providers[providerKey];
    const prov =
      existingProvRaw && typeof existingProvRaw === "object" && !Array.isArray(existingProvRaw)
        ? (existingProvRaw as Record<string, unknown>)
        : {};
    const explicitName = typeof prov.name === "string" ? prov.name : undefined;

    let providerTouched = false;
    for (const item of storeModels) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      if (!id) continue;
      const rawName = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
      if (isExemptExactModelName(rawName)) continue;

      const overrideKey =
        item.type === "image"
          ? "imageModelOverrides"
          : item.type === "classifier"
            ? "classifierModelOverrides"
            : "modelOverrides";

      const overridesRaw = prov[overrideKey];
      const overrides =
        overridesRaw && typeof overridesRaw === "object" && !Array.isArray(overridesRaw)
          ? (overridesRaw as Record<string, unknown>)
          : {};
      const existingOverrideRaw = overrides[id];
      const existingOverride =
        existingOverrideRaw && typeof existingOverrideRaw === "object" && !Array.isArray(existingOverrideRaw)
          ? (existingOverrideRaw as Record<string, unknown>)
          : {};

      const nextName = formatProviderModelName(providerKey, rawName, explicitName);
      if (existingOverride.name !== nextName) {
        overrides[id] = { ...existingOverride, name: nextName };
        prov[overrideKey] = overrides;
        providerTouched = true;
        formattedCount++;
      } else if (!(overrideKey in prov)) {
        prov[overrideKey] = overrides;
      }
    }

    if (providerTouched && !(providerKey in providers)) {
      providers[providerKey] = prov;
    }
  }

  // 3. Reorder providers in models.json so providers containing exact exempt models come first
  // (ordered by their lowest Atom..Ultra rank), keeping all other providers in existing order.
  const providerEntries = Object.entries(providers);
  const pinnedProviders: Array<{ rank: number; idx: number; key: string; val: unknown }> = [];
  const otherProviders: Array<[string, unknown]> = [];
  providerEntries.forEach(([key, val], idx) => {
    let bestRank = Number.POSITIVE_INFINITY;
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const models = (val as Record<string, unknown>).models;
      if (Array.isArray(models)) {
        for (const m of models) {
          if (!m || typeof m !== "object" || Array.isArray(m)) continue;
          const rank = getExemptExactModelRank(
            typeof (m as Record<string, unknown>).name === "string"
              ? ((m as Record<string, unknown>).name as string)
              : undefined,
          );
          if (rank >= 0 && rank < bestRank) bestRank = rank;
        }
      }
    }
    if (Number.isFinite(bestRank)) {
      pinnedProviders.push({ rank: bestRank, idx, key, val });
    } else {
      otherProviders.push([key, val]);
    }
  });
  if (pinnedProviders.length > 0) {
    pinnedProviders.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
    doc.providers = Object.fromEntries([
      ...pinnedProviders.map((p) => [p.key, p.val] as [string, unknown]),
      ...otherProviders,
    ]);
  }

  const nextContent = JSON.stringify(doc, null, 2) + "\n";
  return {
    content: nextContent,
    changed: nextContent !== existingModelsJsonRaw,
    formattedCount,
  };
}

/**
 * Generates a managed Pi extension (`~/.pi/agent/extensions/antigravitly-model-order.js`)
 * that stably hoists any exact exempt models (`Atom..Ultra`) to the top of Pi's available
 * model list ahead of built-in providers (survives `pi update` cleanly).
 */
export function buildPiModelOrderExtensionSource(): string {
  const orderedExempt = JSON.stringify(EXEMPT_EXACT_MODEL_LIST);
  return `// Managed by Antigravitly: pins exact exempt models (Atom..Ultra) to the top of Pi's model list.
const PINNED_RANK = new Map(${orderedExempt}.map((name, idx) => [name, idx]));

function hoistPinnedModels(models) {
  if (!Array.isArray(models) || models.length <= 1) return models;
  const pinned = [];
  const rest = [];
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    const name = typeof m?.name === "string" ? m.name.trim() : "";
    const rank = PINNED_RANK.get(name);
    if (rank !== undefined) {
      pinned.push({ rank, idx: i, model: m });
    } else {
      rest.push(m);
    }
  }
  if (pinned.length === 0) return models;
  pinned.sort((a, b) => a.rank - b.rank || a.idx - b.idx);
  return [...pinned.map((entry) => entry.model), ...rest];
}

function wrapModelRuntime(runtime) {
  if (!runtime || runtime.__antigravitlyPinnedOrderWrapped) return;
  if (typeof runtime.getAvailableSnapshot === "function") {
    const origSnapshot = runtime.getAvailableSnapshot.bind(runtime);
    runtime.getAvailableSnapshot = () => hoistPinnedModels(origSnapshot());
  }
  if (typeof runtime.getModels === "function") {
    const origGetModels = runtime.getModels.bind(runtime);
    runtime.getModels = () => hoistPinnedModels(origGetModels());
  }
  runtime.__antigravitlyPinnedOrderWrapped = true;
}

export default function antigravitlyModelOrder(pi) {
  pi.on("session_start", (_event, ctx) => {
    wrapModelRuntime(ctx?.modelRegistry?.runtime);
  });
}
`;
}

/**
 * Pins any Codex catalog entries whose exact `display_name` is in the 10 exempt names
 * (`Atom..Ultra`) to the very top of `models[]` with top ascending `priority` values,
 * shifting subsequent listed models cleanly behind them.
 */
export function pinExemptCodexCatalogModels(
  models: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  if (models.length <= 1) return [...models];
  const pinned: Array<{ rank: number; idx: number; entry: Record<string, unknown> }> = [];
  const rest: Record<string, unknown>[] = [];
  models.forEach((entry, idx) => {
    const dn = typeof entry.display_name === "string" ? entry.display_name.trim() : "";
    const rank = getExemptExactModelRank(dn);
    if (rank >= 0) {
      pinned.push({ rank, idx, entry });
    } else {
      rest.push(entry);
    }
  });
  if (pinned.length === 0) return [...models];
  pinned.sort((a, b) => a.rank - b.rank || a.idx - b.idx);

  const shift = pinned.length;
  const topEntries = pinned.map((item, idx) => ({
    ...item.entry,
    priority: idx + 1,
  }));
  const restEntries = rest.map((entry) => {
    const p =
      typeof entry.priority === "number" && Number.isFinite(entry.priority) ? entry.priority : null;
    if (p === null) return entry;
    return { ...entry, priority: p + shift };
  });
  return [...topEntries, ...restEntries];
}

/**
 * Formats a Codex model catalog entry (`display_name`) with `"Provider · Model"`,
 * defaulting bundled OpenAI/Codex models to `"OpenAI · <Model>"` while preserving
 * exact matches of the 10 exempt names and existing `"Provider · "` prefixes.
 */
export function formatCodexCatalogEntryName(
  entry: Record<string, unknown>,
  defaultProviderKey = "openai",
): Record<string, unknown> {
  const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
  const rawDisplay =
    typeof entry.display_name === "string" && entry.display_name.trim()
      ? entry.display_name.trim()
      : slug;
  if (!rawDisplay || isExemptExactModelName(rawDisplay)) {
    return entry;
  }
  const inferredProvider = slug.toLowerCase().startsWith("gemini-") ? "gemini" : defaultProviderKey;
  const nextDisplay = formatProviderModelName(inferredProvider, rawDisplay);
  if (nextDisplay === entry.display_name) return entry;
  return { ...entry, display_name: nextDisplay };
}

/**
 * Applies `"Provider · Model"` naming across all custom provider models inside OpenCode's
 * `opencode.json` / `opencode.jsonc` while preserving JSONC comments and leaving exact
 * matches of the 10 exempt names untouched.
 */
export function applyOpenCodeModelNamingToJsonc(
  existingRaw: string,
): { content: string; changed: boolean; formattedCount: number } {
  if (!existingRaw.trim()) {
    return { content: existingRaw, changed: false, formattedCount: 0 };
  }
  const parsed = parseJsonc(existingRaw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { content: existingRaw, changed: false, formattedCount: 0 };
  }
  const providerMap = parsed.provider;
  if (!providerMap || typeof providerMap !== "object" || Array.isArray(providerMap)) {
    return { content: existingRaw, changed: false, formattedCount: 0 };
  }

  let next = existingRaw;
  let formattedCount = 0;

  for (const [providerKey, rawProv] of Object.entries(providerMap as Record<string, unknown>)) {
    if (!rawProv || typeof rawProv !== "object" || Array.isArray(rawProv)) continue;
    const prov = rawProv as Record<string, unknown>;
    const explicitName = typeof prov.name === "string" ? prov.name : undefined;
    const models = prov.models;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;

    for (const [modelId, rawModel] of Object.entries(models as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) continue;
      const model = rawModel as Record<string, unknown>;
      const currentName =
        typeof model.name === "string" && model.name.trim() ? model.name.trim() : modelId;
      if (!currentName) continue;
      const nextName = formatProviderModelName(providerKey, currentName, explicitName);
      if (model.name !== nextName) {
        next = setJsoncPath(next, ["provider", providerKey, "models", modelId, "name"], nextName);
        formattedCount++;
      }
    }
  }

  const normalized = next.endsWith("\n") ? next : `${next}\n`;
  return {
    content: normalized,
    changed: formattedCount > 0 && normalized !== existingRaw,
    formattedCount,
  };
}

/**
 * Generates a lightweight, self-contained OpenCode plugin that applies `"Provider · Model"`
 * naming and pins exact exempt models (`Atom..Ultra`) to the top of OpenCode's model picker
 * (installed only when the user does not already maintain a custom `model-picker.js` plugin).
 */
export function buildOpenCodeModelNamingPluginSource(): string {
  const exemptList = JSON.stringify(EXEMPT_EXACT_MODEL_LIST);
  const providerMap = JSON.stringify(KNOWN_PROVIDER_LABELS, null, 2);
  return `// Managed by Antigravitly: pins exact exempt models (Atom..Ultra) first and applies "Provider · Model" naming.
const SEP = " \\u00B7 ";
const EXEMPT_RANK = new Map(${exemptList}.map((name, idx) => [name, idx]));
const PROVIDER_LABELS = ${providerMap};
const PINNED_RELEASED_BASE = 200_000_000_000_000;

function humanizeProvider(key) {
  return String(key || "")
    .replace(/[-_]+/g, " ")
    .trim()
    .split(/\\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
}

function resolveProviderLabel(providerID, providerInfo) {
  const known = PROVIDER_LABELS[String(providerID || "").toLowerCase()];
  if (known) return known;
  const explicit = providerInfo?.name?.trim();
  if (explicit && explicit.toLowerCase() !== String(providerID || "").toLowerCase()) return explicit;
  return humanizeProvider(providerID) || providerID;
}

function stripLeading(name, prefix, requireSep) {
  let out = name;
  const low = prefix.toLowerCase();
  while (out.toLowerCase().startsWith(low)) {
    const rest = out.slice(prefix.length);
    if (requireSep) {
      const m = rest.match(/^\\s*\\u00B7\\s*/);
      if (!m) break;
      out = rest.slice(m[0].length);
    } else {
      if (rest.length > 0 && !/^[\\s\\u00B7:/_|\\u2013\\u2014-]/.test(rest)) break;
      out = rest.replace(/^[\\s\\u00B7:/_|\\u2013\\u2014-]+/, "");
    }
  }
  return out;
}

function applyNaming(editor) {
  const providerMap = new Map();
  for (const entry of editor.provider.list()) {
    providerMap.set(entry.provider.id, entry.provider);
  }
  for (const m of editor.list()) {
    const raw = String(m.name ?? m.id).trim();
    if (!raw) continue;
    const pinnedRank = EXEMPT_RANK.get(raw);
    if (pinnedRank !== undefined) {
      const released = PINNED_RELEASED_BASE - pinnedRank;
      editor.update(m.providerID, m.id, (target) => {
        target.time = { ...target.time, released };
      });
      continue;
    }
    const pLabel = resolveProviderLabel(m.providerID, providerMap.get(m.providerID));
    const afterSep = stripLeading(raw, pLabel, true);
    if (afterSep === raw && raw.includes(SEP)) continue;
    const body =
      String(m.providerID || "").toLowerCase() === "kimi-coding"
        ? afterSep
        : stripLeading(afterSep, pLabel, false);
    const nextName = body ? pLabel + SEP + body : pLabel;
    if (m.name !== nextName) {
      editor.update(m.providerID, m.id, (target) => {
        target.name = nextName;
      });
    }
  }
}

export default {
  id: "antigravitly-model-naming",
  async setup(ctx) {
    const handle = await ctx.model.transform(applyNaming);
    return async () => {
      await handle.dispose();
    };
  },
};
`;
}
