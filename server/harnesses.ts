import { execFile } from "node:child_process";
import { access, copyFile, readdir, readFile, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, posix, win32 } from "node:path";
import { promisify } from "node:util";
import {
  HARNESS_IDS,
  type GatewayModelInfo,
  type GatewayTestResult,
  type HarnessActionResult,
  type HarnessId,
  type HarnessState,
  type PiWireApi,
} from "../shared/contracts";
import { AntigravitlyError } from "./errors";
import type { GatewayManager } from "./gateway";
import { parseJsonc, removeJsoncPath, setJsoncPath } from "./jsonc";
import {
  applyOpenCodeModelNamingToJsonc,
  applyPiModelNamingToJson,
  buildOpenCodeModelNamingPluginSource,
  buildPiModelOrderExtensionSource,
  formatCodexCatalogEntryName,
  isExemptExactModelName,
  pinExemptCodexCatalogModels,
  type PiModelsStore,
} from "./model-naming";
import {
  ensurePrivateDir,
  type SettingsStore,
  writePrivateFileAtomic,
} from "./settings";

const execFileAsync = promisify(execFile);

const CODEX_START_MARKER = "# antigravitly:start";
const CODEX_END_MARKER = "# antigravitly:end";
const CODEX_CATALOG_START = "# antigravitly-catalog:start";
const CODEX_CATALOG_END = "# antigravitly-catalog:end";
const CODEX_DEFAULT_START = "# antigravitly-default:start";
const CODEX_DEFAULT_END = "# antigravitly-default:end";
const CODEX_ENV_KEY = "ANTIGRAVITLY_API_KEY";
const CODEX_PROVIDER_ID = "gemini";
const OPENCODE_PROVIDER_ID = "gemini";
const LEGACY_OPENCODE_PROVIDER_ID = "antigravitly";
const PI_PROVIDER_KEY = "Gemini";
const LEGACY_PI_PROVIDER_KEYS = ["Antigravitly", "antigravitly"] as const;

export interface PathResolveEnv {
  platform: NodeJS.Platform;
  homeDir: string;
  env: Record<string, string | undefined>;
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

export function resolveCodexPaths(envOpts: PathResolveEnv): {
  dir: string;
  configPath: string;
  envFilePath: string;
  catalogPath: string;
} {
  const { platform, homeDir, env } = envOpts;
  const customHome = env.CODEX_HOME?.trim();
  const dir = customHome || joinForPlatform(platform, homeDir, ".codex");
  return {
    dir,
    configPath: joinForPlatform(platform, dir, "config.toml"),
    envFilePath: joinForPlatform(platform, dir, ".env"),
    catalogPath: joinForPlatform(platform, dir, "antigravitly-models.json"),
  };
}

export function resolvePiPaths(envOpts: PathResolveEnv): {
  dir: string;
  configPath: string;
  settingsPath: string;
  modelsStorePath: string;
} {
  const { platform, homeDir, env } = envOpts;
  const customDir = env.PI_CODING_AGENT_DIR?.trim();
  const dir = customDir || joinForPlatform(platform, homeDir, ".pi", "agent");
  return {
    dir,
    configPath: joinForPlatform(platform, dir, "models.json"),
    settingsPath: joinForPlatform(platform, dir, "settings.json"),
    modelsStorePath: joinForPlatform(platform, dir, "models-store.json"),
  };
}

export function resolveOpenCodeCandidatePaths(envOpts: PathResolveEnv): string[] {
  const { platform, homeDir, env } = envOpts;
  const dirs: string[] = [];

  if (platform === "win32") {
    const userConfig = joinForPlatform(platform, homeDir, ".config", "opencode");
    const appData = env.APPDATA?.trim() || joinForPlatform(platform, homeDir, "AppData", "Roaming");
    const roamingConfig = joinForPlatform(platform, appData, "opencode");
    dirs.push(userConfig, roamingConfig);
  } else if (platform === "linux") {
    const xdg = env.XDG_CONFIG_HOME?.trim() || joinForPlatform(platform, homeDir, ".config");
    dirs.push(joinForPlatform(platform, xdg, "opencode"));
  } else {
    dirs.push(joinForPlatform(platform, homeDir, ".config", "opencode"));
  }

  const candidates: string[] = [];
  for (const dir of dirs) {
    candidates.push(joinForPlatform(platform, dir, "opencode.jsonc"));
    candidates.push(joinForPlatform(platform, dir, "opencode.json"));
  }
  return candidates;
}

export function buildOpenCodeApiKeyRef(
  apiKeyFilePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return `{env:${CODEX_ENV_KEY}}`;
  }
  return `{file:${apiKeyFilePath}}`;
}

// ---------------------------------------------------------------------------
// Pure, unit-testable config merge / unsync / set-default transforms
// ---------------------------------------------------------------------------

export function buildFallbackGatewayModels(): GatewayModelInfo[] {
  return [
    { id: "gemini-neon", label: "Gemini · Neon", reasoning: true },
    { id: "gemini-helium", label: "Gemini · Helium", reasoning: true },
    { id: "gemini-auto", label: "Gemini · Auto", reasoning: true },
  ];
}

// Match Gemini Web's 3 thinking levels (Low / Medium / High, default High) across Pi, OpenCode, and Codex.
const GOOGLE_PI_THINKING_LEVEL_MAP = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
} as const;

const GOOGLE_OPENCODE_VARIANTS = {
  low: { reasoningEffort: "low" },
  medium: { reasoningEffort: "medium" },
  high: { reasoningEffort: "high" },
} as const;

const GOOGLE_CODEX_REASONING_LEVELS = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
] as const;

function ensureGeminiPrefix(label: string): string {
  const cleaned = label
    .trim()
    .replace(/^(?:antigravitly|gemini)\s*·\s*/i, "")
    .replace(/^gemini\s+/i, "")
    .trim();
  if (!cleaned) return "Gemini · Auto";
  return `Gemini · ${cleaned}`;
}

export function mergePiModelsJson(
  existingRaw: string,
  params: {
    baseUrl: string;
    apiKey: string;
    api: PiWireApi;
    models: GatewayModelInfo[];
  },
): string {
  const parsed = existingRaw.trim() ? (JSON.parse(existingRaw) as unknown) : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AntigravitlyError(
      "UPSTREAM_ERROR",
      "Pi models.json must have a top-level JSON object.",
    );
  }
  const doc = { ...(parsed as Record<string, unknown>) };
  const existingProviders =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? { ...(doc.providers as Record<string, unknown>) }
      : {};

  const effectiveModels = params.models.length > 0 ? params.models : buildFallbackGatewayModels();
  // Remove legacy Antigravitly keys so Pi never shows stale or duplicate provider entries.
  for (const legacyKey of LEGACY_PI_PROVIDER_KEYS) {
    delete existingProviders[legacyKey];
  }
  existingProviders[PI_PROVIDER_KEY] = {
    name: "Gemini",
    baseUrl: params.baseUrl,
    api: params.api,
    apiKey: params.apiKey,
    compat: {
      supportsDeveloperRole: false,
    },
    models: effectiveModels.map((model) => ({
      id: model.id,
      name: ensureGeminiPrefix(model.label),
      reasoning: true,
      thinkingLevelMap: { ...GOOGLE_PI_THINKING_LEVEL_MAP },
      input: ["text", "image"],
      contextWindow: 1048576,
      maxTokens: 65536,
    })),
  };

  doc.providers = existingProviders;
  return JSON.stringify(doc, null, 2) + "\n";
}

export function removePiModelsJson(existingRaw: string): { content: string; removed: boolean } {
  if (!existingRaw.trim()) return { content: existingRaw, removed: false };
  const parsed = JSON.parse(existingRaw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { content: existingRaw, removed: false };
  }
  const doc = { ...(parsed as Record<string, unknown>) };
  const existingProviders =
    doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
      ? { ...(doc.providers as Record<string, unknown>) }
      : null;

  const hasCurrent = Boolean(existingProviders && PI_PROVIDER_KEY in existingProviders);
  const hasLegacy = Boolean(
    existingProviders && LEGACY_PI_PROVIDER_KEYS.some((k) => k in existingProviders),
  );
  if (!existingProviders || (!hasCurrent && !hasLegacy)) {
    return { content: existingRaw, removed: false };
  }

  delete existingProviders[PI_PROVIDER_KEY];
  for (const legacyKey of LEGACY_PI_PROVIDER_KEYS) {
    delete existingProviders[legacyKey];
  }
  doc.providers = existingProviders;
  return { content: JSON.stringify(doc, null, 2) + "\n", removed: true };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildCodexModelCatalogJson(params: {
  bundledModels?: readonly Record<string, unknown>[];
  models?: readonly GatewayModelInfo[];
}): string {
  const modelList =
    params.models && params.models.length > 0 ? params.models : buildFallbackGatewayModels();
  const bundled = Array.isArray(params.bundledModels) ? params.bundledModels : [];
  const customSlugs = new Set(modelList.map((m) => m.id));
  const preservedBundled = bundled
    .filter((entry) => typeof entry?.slug !== "string" || !customSlugs.has(entry.slug))
    .map((entry) => formatCodexCatalogEntryName(entry, "openai"));

  // Place Antigravitly models after Codex's listed bundled models so OpenAI's default stays
  // unchanged unless the user explicitly selects Set as Default.
  const maxListedPriority = preservedBundled.reduce((max, entry) => {
    const p = typeof entry.priority === "number" && Number.isFinite(entry.priority) ? entry.priority : 0;
    return entry.visibility === "list" && p > max ? p : max;
  }, 14);

  const template = preservedBundled[0] ?? {};
  const customEntries = modelList.map((model, idx) => {
    const displayName = ensureGeminiPrefix(model.label);
    return {
      ...template,
      slug: model.id,
      display_name: displayName,
      description: `${displayName} via local Gemini gateway.`,
      default_reasoning_level: "high",
      supported_reasoning_levels: GOOGLE_CODEX_REASONING_LEVELS.map((l) => ({ ...l })),
      shell_type: typeof template.shell_type === "string" ? template.shell_type : "unified_exec",
      visibility: "list",
      supported_in_api: true,
      priority: maxListedPriority + 1 + idx,
      additional_speed_tiers: [],
      service_tiers: [],
      availability_nux: null,
      upgrade: null,
      context_window: 1048576,
      max_context_window: 1048576,
      input_modalities: ["text", "image"],
    };
  });

  const orderedModels = pinExemptCodexCatalogModels([...preservedBundled, ...customEntries]);
  return JSON.stringify({ models: orderedModels }, null, 2) + "\n";
}

export function buildCodexManagedBlock(params: {
  baseUrl: string;
  defaultModel: string;
  models?: GatewayModelInfo[];
}): string {
  const modelList =
    params.models && params.models.length > 0 ? params.models : buildFallbackGatewayModels();
  const lines = [
    CODEX_START_MARKER,
    `[model_providers.${CODEX_PROVIDER_ID}]`,
    'name = "Gemini"',
    `base_url = "${escapeTomlString(params.baseUrl)}"`,
    'wire_api = "responses"',
    `env_key = "${CODEX_ENV_KEY}"`,
    "requires_openai_auth = false",
    "",
    `[profiles.${CODEX_PROVIDER_ID}]`,
    `model_provider = "${CODEX_PROVIDER_ID}"`,
    `model = "${escapeTomlString(params.defaultModel)}"`,
  ];

  for (const m of modelList) {
    const slug = m.id.replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
    const profileKey = slug.startsWith("gemini-") ? slug : `gemini-${slug}`;
    lines.push(
      "",
      `# ${ensureGeminiPrefix(m.label)}`,
      `[profiles.${profileKey}]`,
      `model_provider = "${CODEX_PROVIDER_ID}"`,
      `model = "${escapeTomlString(m.id)}"`,
    );
  }

  lines.push(CODEX_END_MARKER);
  return lines.join("\n");
}

function stripMarkedBlock(text: string, startMarker: string, endMarker: string): string {
  const pattern = new RegExp(
    `\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`,
    "g",
  );
  return text.replace(pattern, (match, offset: number, full: string) => {
    const before = full.slice(0, offset);
    const after = full.slice(offset + match.length);
    if (before.endsWith("\n") && after.startsWith("\n")) return "\n";
    if (!before || !after) return "";
    return "\n";
  });
}

function upsertCodexTopLevelCatalog(existingRaw: string, catalogPath: string): string {
  const withoutOld = stripMarkedBlock(existingRaw, CODEX_CATALOG_START, CODEX_CATALOG_END);
  const firstTableIdx = withoutOld.search(/^[ \t]*\[/m);
  const headerPart = firstTableIdx >= 0 ? withoutOld.slice(0, firstTableIdx) : withoutOld;
  const bodyPart = firstTableIdx >= 0 ? withoutOld.slice(firstTableIdx) : "";

  const filteredHeader = headerPart
    .split(/\r?\n/)
    .map((line) => {
      if (/^[ \t]*model_catalog_json[ \t]*=/.test(line)) {
        return `# replaced-by-antigravitly-catalog: ${line}`;
      }
      return line;
    })
    .join("\n")
    .replace(/\s+$/, "");

  const catalogBlock = [
    CODEX_CATALOG_START,
    `model_catalog_json = "${escapeTomlString(catalogPath)}"`,
    CODEX_CATALOG_END,
  ].join("\n");

  const nextHeader = filteredHeader ? `${filteredHeader}\n\n${catalogBlock}` : catalogBlock;
  if (!bodyPart.trim()) return `${nextHeader}\n`;
  return `${nextHeader}\n\n${bodyPart.replace(/^\s+/, "")}`;
}

/**
 * Non-destructively merges Antigravitly's `[model_providers.antigravitly]`,
 * `[profiles.antigravitly]`, and optional top-level `model_catalog_json` into Codex
 * `config.toml`, keeping every existing top-level key above the first `[table]` header intact.
 */
export function mergeCodexConfigToml(
  existingRaw: string,
  params: {
    baseUrl: string;
    defaultModel: string;
    models?: GatewayModelInfo[];
    catalogPath?: string;
  },
): string {
  let cleaned = stripMarkedBlock(existingRaw, CODEX_START_MARKER, CODEX_END_MARKER);
  if (params.catalogPath) {
    cleaned = upsertCodexTopLevelCatalog(cleaned, params.catalogPath);
  }
  const block = buildCodexManagedBlock(params);

  if (!cleaned.trim()) {
    return `${block}\n`;
  }

  const normalized = cleaned.replace(/\s+$/, "");
  return `${normalized}\n\n${block}\n`;
}

export function removeCodexConfigToml(existingRaw: string): { content: string; removed: boolean } {
  const withoutTables = stripMarkedBlock(existingRaw, CODEX_START_MARKER, CODEX_END_MARKER);
  const withoutCatalog = stripMarkedBlock(withoutTables, CODEX_CATALOG_START, CODEX_CATALOG_END);
  const withoutDefault = stripMarkedBlock(withoutCatalog, CODEX_DEFAULT_START, CODEX_DEFAULT_END);
  const restored = withoutDefault
    .replace(/^# replaced-by-antigravitly-catalog: /gm, "")
    .replace(/^# replaced-by-antigravitly: /gm, "");
  const removed = restored !== existingRaw;
  if (!removed) return { content: existingRaw, removed: false };
  const normalized = restored.trim() ? `${restored.replace(/\s+$/, "")}\n` : "";
  return { content: normalized, removed: true };
}

/**
 * Opt-in only: updates Codex's top-level `model_provider` & `model` ABOVE the first `[table]`
 * header without moving or invalidating any existing TOML sections.
 */
export function setCodexDefaultProviderToml(
  existingRaw: string,
  defaultModel: string,
): string {
  const withoutOldDefault = stripMarkedBlock(existingRaw, CODEX_DEFAULT_START, CODEX_DEFAULT_END);
  const firstTableIdx = withoutOldDefault.search(/^[ \t]*\[/m);
  const headerPart =
    firstTableIdx >= 0 ? withoutOldDefault.slice(0, firstTableIdx) : withoutOldDefault;
  const bodyPart = firstTableIdx >= 0 ? withoutOldDefault.slice(firstTableIdx) : "";

  // Comment out any conflicting top-level model_provider / model lines outside our block
  // rather than losing them, so TOML never gets duplicate top-level keys.
  const filteredHeader = headerPart
    .split(/\r?\n/)
    .map((line) => {
      if (/^[ \t]*(?:model_provider|model)[ \t]*=/.test(line)) {
        return `# replaced-by-antigravitly: ${line}`;
      }
      return line;
    })
    .join("\n")
    .replace(/\s+$/, "");

  const defaultBlock = [
    CODEX_DEFAULT_START,
    `model_provider = "${CODEX_PROVIDER_ID}"`,
    `model = "${escapeTomlString(defaultModel)}"`,
    CODEX_DEFAULT_END,
  ].join("\n");

  const nextHeader = filteredHeader ? `${filteredHeader}\n\n${defaultBlock}` : defaultBlock;
  if (!bodyPart.trim()) return `${nextHeader}\n`;
  return `${nextHeader}\n\n${bodyPart.replace(/^\s+/, "")}`;
}

export function upsertDotEnvKey(existingRaw: string, key: string, value: string): string {
  const lines = existingRaw ? existingRaw.split(/\r?\n/) : [];
  const filtered = lines.filter((line) => !new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`).test(line));
  while (filtered.length > 0 && filtered[filtered.length - 1] === "") {
    filtered.pop();
  }
  filtered.push(`${key}=${value}`);
  return filtered.join("\n") + "\n";
}

export function removeDotEnvKey(
  existingRaw: string,
  key: string,
): { content: string; removed: boolean } {
  if (!existingRaw) return { content: "", removed: false };
  const lines = existingRaw.split(/\r?\n/);
  const filtered = lines.filter((line) => !new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`).test(line));
  if (filtered.length === lines.length) {
    return { content: existingRaw, removed: false };
  }
  while (filtered.length > 0 && filtered[filtered.length - 1] === "") {
    filtered.pop();
  }
  return { content: filtered.length ? filtered.join("\n") + "\n" : "", removed: true };
}

export function mergeOpenCodeJsonc(
  existingRaw: string,
  params: {
    baseUrl: string;
    apiKeyRef: string;
    models: GatewayModelInfo[];
  },
): string {
  const effectiveModels = params.models.length > 0 ? params.models : buildFallbackGatewayModels();
  const modelsObj: Record<string, unknown> = {};
  for (const model of effectiveModels) {
    modelsObj[model.id] = {
      name: ensureGeminiPrefix(model.label),
      tool_call: true,
      reasoning: true,
      attachment: true,
      variants: { ...GOOGLE_OPENCODE_VARIANTS },
      modalities: {
        input: ["text", "image", "pdf"],
        output: ["text"],
      },
      limit: {
        context: 1048576,
        output: 65536,
      },
    };
  }

  const providerEntry = {
    npm: "@ai-sdk/openai-compatible",
    name: "Gemini",
    options: {
      baseURL: params.baseUrl,
      apiKey: params.apiKeyRef,
    },
    models: modelsObj,
  };

  let next = existingRaw.trim() ? existingRaw : "{}\n";
  const parsed = parseJsonc(next) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AntigravitlyError(
      "UPSTREAM_ERROR",
      "OpenCode configuration file must have a top-level JSON object.",
    );
  }
  if (!("$schema" in parsed)) {
    next = setJsoncPath(next, ["$schema"], "https://opencode.ai/config.json");
  }
  // Remove legacy antigravitly provider key and migrate default model pointer if present.
  next = removeJsoncPath(next, ["provider", LEGACY_OPENCODE_PROVIDER_ID]).content;
  if (
    typeof parsed.model === "string" &&
    parsed.model.startsWith(`${LEGACY_OPENCODE_PROVIDER_ID}/`)
  ) {
    const bareModel = parsed.model.slice(`${LEGACY_OPENCODE_PROVIDER_ID}/`.length);
    next = setJsoncPath(next, ["model"], `${OPENCODE_PROVIDER_ID}/${bareModel}`);
  }
  next = setJsoncPath(next, ["provider", OPENCODE_PROVIDER_ID], providerEntry);
  return next.endsWith("\n") ? next : `${next}\n`;
}

export function removeOpenCodeJsonc(existingRaw: string): { content: string; removed: boolean } {
  if (!existingRaw.trim()) return { content: existingRaw, removed: false };
  const first = removeJsoncPath(existingRaw, ["provider", OPENCODE_PROVIDER_ID]);
  const second = removeJsoncPath(first.content, ["provider", LEGACY_OPENCODE_PROVIDER_ID]);
  const removed = first.removed || second.removed;
  return {
    content: second.content.endsWith("\n") || !second.content ? second.content : `${second.content}\n`,
    removed,
  };
}

export function setOpenCodeDefaultModelJsonc(existingRaw: string, defaultModel: string): string {
  const next = setJsoncPath(existingRaw.trim() ? existingRaw : "{}\n", [
    "model",
  ], `${OPENCODE_PROVIDER_ID}/${defaultModel}`);
  return next.endsWith("\n") ? next : `${next}\n`;
}

// ---------------------------------------------------------------------------
// Harness Adapter Interface & Extensible Registry (Codex, Pi, OpenCode)
// ---------------------------------------------------------------------------

interface GatewaySnapshot {
  running: boolean;
  openaiBaseUrl: string;
  apiKey: string | null;
  apiKeyFilePath: string;
  models: GatewayModelInfo[];
}

interface HarnessAdapterContext {
  platform: NodeJS.Platform;
  homeDir: string;
  env: Record<string, string | undefined>;
  gateway: GatewaySnapshot;
  piWireApi: PiWireApi;
  enabled: boolean;
}

export interface HarnessAdapter {
  readonly id: HarnessId;
  readonly name: string;
  readonly description: string;
  inspect(ctx: HarnessAdapterContext): Promise<HarnessState>;
  sync(ctx: HarnessAdapterContext): Promise<HarnessActionResult>;
  unsync(ctx: HarnessAdapterContext): Promise<HarnessActionResult>;
  setDefault(ctx: HarnessAdapterContext): Promise<HarnessActionResult>;
  getTestWireApi(ctx: HarnessAdapterContext): "openai-completions" | "openai-responses";
}

async function fileExists(pathStr: string): Promise<boolean> {
  try {
    await access(pathStr, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveBinaryOnHost(
  binaryName: string,
  envOpts: PathResolveEnv,
): Promise<string | null> {
  const { platform, homeDir, env } = envOpts;
  const names =
    platform === "win32"
      ? [`${binaryName}.exe`, `${binaryName}.cmd`, `${binaryName}.bat`, binaryName]
      : [binaryName];

  const extraDirs =
    platform === "win32"
      ? [
          joinForPlatform(platform, homeDir, ".local", "bin"),
          joinForPlatform(platform, homeDir, ".opencode", "bin"),
          joinForPlatform(platform, env.APPDATA || joinForPlatform(platform, homeDir, "AppData", "Roaming"), "npm"),
        ]
      : [
          joinForPlatform(platform, homeDir, ".local", "bin"),
          joinForPlatform(platform, homeDir, ".opencode", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
        ];

  const pathVar = platform === "win32" ? env.PATH || env.Path || "" : env.PATH || "";
  const pathDirs = pathVar
    .split(platform === "win32" ? ";" : ":")
    .map((s) => s.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  for (const dir of [...extraDirs, ...pathDirs]) {
    for (const name of names) {
      const candidate = joinForPlatform(platform, dir, name);
      if (await fileExists(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

async function isBinaryOnHost(
  binaryName: string,
  envOpts: PathResolveEnv,
): Promise<boolean> {
  return (await resolveBinaryOnHost(binaryName, envOpts)) !== null;
}

async function readCodexBundledModels(envOpts: PathResolveEnv): Promise<Record<string, unknown>[]> {
  const codexBin = await resolveBinaryOnHost("codex", envOpts);
  if (!codexBin) return [];
  try {
    const { stdout } = await execFileAsync(codexBin, ["debug", "models", "--bundled"], {
      timeout: 10_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as { models?: unknown };
    if (!Array.isArray(parsed.models)) return [];
    return parsed.models.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
    );
  } catch {
    return [];
  }
}

async function findExistingBackup(filePath: string): Promise<string | null> {
  const dir = dirname(filePath);
  const base = basename(filePath);
  const prefix = `${base}.antigravitly-backup-`;
  try {
    const entries = await readdir(dir);
    const match = entries.filter((name) => name.startsWith(prefix)).sort().at(-1);
    return match ? joinForPlatform(process.platform, dir, match) : null;
  } catch {
    return null;
  }
}

async function ensureFirstTimeBackup(filePath: string): Promise<string | null> {
  if (!(await fileExists(filePath))) return null;
  const existing = await findExistingBackup(filePath);
  if (existing) return existing;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${filePath}.antigravitly-backup-${stamp}`;
  await copyFile(filePath, backupPath);
  return backupPath;
}

function pickBestGatewayModelId(models: GatewayModelInfo[]): string {
  const list = models.length > 0 ? models : buildFallbackGatewayModels();
  const preferred =
    list.find((m) => /carbon/i.test(m.id)) ??
    list.find((m) => /neon/i.test(m.id)) ??
    list[0];
  return preferred?.id ?? "gemini-auto";
}

function extractCodexSyncedFields(raw: string): {
  present: boolean;
  usingLegacyProvider: boolean;
  baseUrl: string | null;
  profileModels: string[];
  catalogPath: string | null;
  isDefault: boolean;
} {
  const blockMatch = new RegExp(
    `${escapeRegExp(CODEX_START_MARKER)}([\\s\\S]*?)${escapeRegExp(CODEX_END_MARKER)}`,
  ).exec(raw);
  const section = blockMatch?.[1] ?? "";
  const hasGemini = /^\s*\[model_providers\.gemini\]\s*$/m.test(section || raw);
  const hasLegacy = /^\s*\[model_providers\.antigravitly\]\s*$/m.test(section || raw);
  const present = Boolean(blockMatch) || hasGemini || hasLegacy;
  const usingLegacyProvider = hasLegacy && !hasGemini;
  const baseUrl = /base_url\s*=\s*"([^"]+)"/.exec(section)?.[1] ?? null;
  const profileModels = [
    ...new Set(Array.from(section.matchAll(/^\s*model\s*=\s*"([^"]+)"/gm), (m) => m[1])),
  ];

  const firstTableIdx = raw.search(/^[ \t]*\[/m);
  const topLevel = firstTableIdx >= 0 ? raw.slice(0, firstTableIdx) : raw;
  const isDefault = /^[ \t]*model_provider[ \t]*=[ \t]*"gemini"/m.test(topLevel);
  const catalogPath =
    /^[ \t]*model_catalog_json[ \t]*=[ \t]*"([^"]+)"/m.exec(topLevel)?.[1] ?? null;

  return { present, usingLegacyProvider, baseUrl, profileModels, catalogPath, isDefault };
}

function modelListsDiffer(synced: readonly string[], expected: readonly GatewayModelInfo[]): boolean {
  const expectedIds = (expected.length > 0 ? expected : buildFallbackGatewayModels()).map((m) => m.id);
  if (synced.length !== expectedIds.length) return true;
  return expectedIds.some((id, idx) => synced[idx] !== id);
}

async function readPiModelsStoreSafe(storePath: string): Promise<PiModelsStore> {
  try {
    const raw = await readFile(storePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as PiModelsStore;
  } catch {
    return {};
  }
}

async function ensurePiModelOrderExtension(piDir: string, platform: NodeJS.Platform): Promise<boolean> {
  const extensionsDir = joinForPlatform(platform, piDir, "extensions");
  const managedExtPath = joinForPlatform(platform, extensionsDir, "antigravitly-model-order.js");
  const desired = buildPiModelOrderExtensionSource();
  const existing = await readFile(managedExtPath, "utf8").catch(() => "");
  if (existing === desired) return false;
  await ensurePrivateDir(extensionsDir);
  await writePrivateFileAtomic(managedExtPath, desired);
  return true;
}

async function ensureOpenCodeModelNamingPlugin(configDir: string, platform: NodeJS.Platform): Promise<boolean> {
  const pluginsDir = joinForPlatform(platform, configDir, "plugins");
  // Respect an existing user-maintained OpenCode model-picker plugin if present.
  const customPickerJs = joinForPlatform(platform, pluginsDir, "model-picker.js");
  const customPickerTs = joinForPlatform(platform, pluginsDir, "model-picker.ts");
  if ((await fileExists(customPickerJs)) || (await fileExists(customPickerTs))) {
    return false;
  }
  const managedPluginPath = joinForPlatform(platform, pluginsDir, "antigravitly-model-naming.js");
  const desired = buildOpenCodeModelNamingPluginSource();
  const existing = await readFile(managedPluginPath, "utf8").catch(() => "");
  if (existing === desired) return false;
  await ensurePrivateDir(pluginsDir);
  await writePrivateFileAtomic(managedPluginPath, desired);
  return true;
}

async function normalizeCodexModelCatalogOnDisk(
  ctx: PathResolveEnv,
): Promise<{ changed: boolean; formattedCount: number }> {
  const paths = resolveCodexPaths(ctx);
  const [hasBin, hasCfg, hasCatalog] = await Promise.all([
    isBinaryOnHost("codex", ctx),
    fileExists(paths.configPath),
    fileExists(paths.catalogPath),
  ]);
  if (!hasBin && !hasCfg && !hasCatalog) {
    return { changed: false, formattedCount: 0 };
  }

  const bundled = await readCodexBundledModels(ctx);
  const existingCatalogRaw = hasCatalog ? await readFile(paths.catalogPath, "utf8").catch(() => "") : "";
  let existingModels: Record<string, unknown>[] = [];
  if (existingCatalogRaw.trim()) {
    try {
      const parsed = JSON.parse(existingCatalogRaw) as { models?: unknown };
      if (Array.isArray(parsed.models)) {
        existingModels = parsed.models.filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
        );
      }
    } catch {
      existingModels = [];
    }
  }

  const bundledSlugs = new Set(
    bundled
      .map((entry) => (typeof entry.slug === "string" ? entry.slug.trim() : ""))
      .filter(Boolean),
  );
  // Preserve any custom/Gemini entries from an existing catalog alongside fresh bundled models.
  const preservedCustom = existingModels
    .filter((entry) => {
      const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
      return Boolean(slug && !bundledSlugs.has(slug));
    })
    .map((entry) => formatCodexCatalogEntryName(entry, "openai"));

  const formattedBundled = (bundled.length > 0 ? bundled : existingModels).map((entry) =>
    formatCodexCatalogEntryName(entry, "openai"),
  );
  const rawFinalModels =
    bundled.length > 0 ? [...formattedBundled, ...preservedCustom] : formattedBundled;
  const finalModels = pinExemptCodexCatalogModels(rawFinalModels);
  if (finalModels.length === 0) {
    return { changed: false, formattedCount: 0 };
  }

  let formattedCount = 0;
  for (const entry of finalModels) {
    const dn = typeof entry.display_name === "string" ? entry.display_name : "";
    if (dn && !isExemptExactModelName(dn) && dn.includes(" · ")) {
      formattedCount++;
    }
  }

  await ensurePrivateDir(paths.dir);
  const nextCatalogRaw = JSON.stringify({ models: finalModels }, null, 2) + "\n";
  let changed = false;
  if (nextCatalogRaw !== existingCatalogRaw) {
    await writePrivateFileAtomic(paths.catalogPath, nextCatalogRaw);
    changed = true;
  }

  // Ensure config.toml points model_catalog_json at our normalized catalog if not already set.
  const existingToml = hasCfg ? await readFile(paths.configPath, "utf8").catch(() => "") : "";
  const parsedToml = extractCodexSyncedFields(existingToml);
  if (parsedToml.catalogPath !== paths.catalogPath) {
    await ensureFirstTimeBackup(paths.configPath);
    const nextToml = upsertCodexTopLevelCatalog(existingToml, paths.catalogPath);
    await writePrivateFileAtomic(paths.configPath, nextToml);
    changed = true;
  }

  return { changed, formattedCount };
}

async function normalizePiModelsOnDisk(
  ctx: PathResolveEnv,
): Promise<{ changed: boolean; formattedCount: number }> {
  const paths = resolvePiPaths(ctx);
  const [hasBin, hasCfg, hasDir] = await Promise.all([
    isBinaryOnHost("pi", ctx),
    fileExists(paths.configPath),
    fileExists(paths.dir),
  ]);
  if (!hasBin && !hasCfg && !hasDir) {
    return { changed: false, formattedCount: 0 };
  }

  const existingRaw = hasCfg ? await readFile(paths.configPath, "utf8").catch(() => "") : "";
  const modelsStore = await readPiModelsStoreSafe(paths.modelsStorePath);
  if (!existingRaw.trim() && Object.keys(modelsStore).length === 0) {
    return { changed: false, formattedCount: 0 };
  }

  const normalized = applyPiModelNamingToJson(existingRaw, modelsStore);
  let changed = normalized.changed;
  if (normalized.changed) {
    await ensurePrivateDir(paths.dir);
    await ensureFirstTimeBackup(paths.configPath);
    await writePrivateFileAtomic(paths.configPath, normalized.content);
  }
  if (await ensurePiModelOrderExtension(paths.dir, ctx.platform)) {
    changed = true;
  }
  return { changed, formattedCount: normalized.formattedCount };
}

async function normalizeOpenCodeModelsOnDisk(
  ctx: PathResolveEnv,
): Promise<{ changed: boolean; formattedCount: number }> {
  const configPath = await pickOpenCodeConfigPath(ctx);
  const configDir = dirname(configPath);
  const [hasBin, hasCfg, hasDir] = await Promise.all([
    isBinaryOnHost("opencode", ctx),
    fileExists(configPath),
    fileExists(configDir),
  ]);
  if (!hasBin && !hasCfg && !hasDir) {
    return { changed: false, formattedCount: 0 };
  }

  let changed = false;
  let formattedCount = 0;
  if (hasCfg) {
    const existingRaw = await readFile(configPath, "utf8").catch(() => "");
    if (existingRaw.trim()) {
      const normalized = applyOpenCodeModelNamingToJsonc(existingRaw);
      formattedCount += normalized.formattedCount;
      if (normalized.changed) {
        await ensureFirstTimeBackup(configPath);
        await writePrivateFileAtomic(configPath, normalized.content);
        changed = true;
      }
    }
  }

  if (await ensureOpenCodeModelNamingPlugin(configDir, ctx.platform)) {
    changed = true;
  }

  return { changed, formattedCount };
}

function createCodexAdapter(): HarnessAdapter {
  return {
    id: "codex",
    name: "Codex",
    description: "OpenAI Codex CLI via [model_providers.gemini] (Responses API) and opt-in [profiles.gemini]",
    getTestWireApi() {
      return "openai-responses";
    },
    async inspect(ctx): Promise<HarnessState> {
      const paths = resolveCodexPaths(ctx);
      const [hasBin, hasCfg, hasDir] = await Promise.all([
        isBinaryOnHost("codex", ctx),
        fileExists(paths.configPath),
        fileExists(paths.dir),
      ]);
      const installed = hasBin || hasCfg || hasDir;
      const backupPath = await findExistingBackup(paths.configPath);

      if (!installed) {
        return {
          id: "codex",
          name: this.name,
          description: this.description,
          installed: false,
          enabled: ctx.enabled,
          status: "not_installed",
          statusDetail: "Codex CLI or ~/.codex directory was not found on the daemon host.",
          configPath: paths.configPath,
          providerId: CODEX_PROVIDER_ID,
          wireApi: "openai-responses",
          syncedBaseUrl: null,
          syncedModels: [],
          isDefaultProvider: false,
          backupPath,
          notes: "Uses [profiles.gemini] so your primary OpenAI/ChatGPT login stays untouched.",
        };
      }

      const rawToml = hasCfg ? await readFile(paths.configPath, "utf8").catch(() => "") : "";
      const rawEnv = await readFile(paths.envFilePath, "utf8").catch(() => "");
      const parsed = extractCodexSyncedFields(rawToml);
      const envKeyMatch = new RegExp(`^\\s*${CODEX_ENV_KEY}\\s*=\\s*(.+)$`, "m").exec(rawEnv);
      const syncedEnvKey = envKeyMatch?.[1]?.trim() ?? null;

      if (!parsed.present) {
        return {
          id: "codex",
          name: this.name,
          description: this.description,
          installed: true,
          enabled: ctx.enabled,
          status: "ready",
          statusDetail: "Ready to add [model_providers.gemini] and [profiles.gemini].",
          configPath: paths.configPath,
          providerId: CODEX_PROVIDER_ID,
          wireApi: "openai-responses",
          syncedBaseUrl: null,
          syncedModels: [],
          isDefaultProvider: false,
          backupPath,
          notes: "Run with `codex -p gemini` without overwriting your primary provider.",
        };
      }

      const driftReasons: string[] = [];
      if (parsed.usingLegacyProvider) {
        driftReasons.push("Codex provider key needs migration (antigravitly -> gemini)");
      }
      if (parsed.baseUrl !== ctx.gateway.openaiBaseUrl) {
        driftReasons.push(`Gateway URL differs (${parsed.baseUrl ?? "unset"} vs ${ctx.gateway.openaiBaseUrl})`);
      }
      if (ctx.gateway.apiKey && syncedEnvKey !== ctx.gateway.apiKey) {
        driftReasons.push("Gateway API key in .env changed");
      }
      if (modelListsDiffer(parsed.profileModels, ctx.gateway.models)) {
        driftReasons.push("Accessible Gemini model list changed");
      }
      const catalogRaw = await readFile(paths.catalogPath, "utf8").catch(() => "");
      if (parsed.catalogPath !== paths.catalogPath || !catalogRaw.trim()) {
        driftReasons.push("Codex model_catalog_json missing (models will not appear in picker until re-synced)");
      } else {
        try {
          const parsedCatalog = JSON.parse(catalogRaw) as {
            models?: Array<{
              slug?: string;
              display_name?: string;
              supported_reasoning_levels?: Array<{ effort?: string }>;
            }>;
          };
          const expectedModels =
            ctx.gateway.models.length > 0 ? ctx.gateway.models : buildFallbackGatewayModels();
          const hasExpectedLevelsAndLabel = expectedModels.every((expected) => {
            const entry = parsedCatalog.models?.find((m) => m.slug === expected.id);
            const efforts = entry?.supported_reasoning_levels?.map((l) => l.effort) ?? [];
            return (
              entry?.display_name === ensureGeminiPrefix(expected.label) &&
              efforts.length === 3 &&
              ["low", "medium", "high"].every((e) => efforts.includes(e))
            );
          });
          if (!hasExpectedLevelsAndLabel) {
            driftReasons.push("Codex model catalog labels or thinking levels need update");
          }
        } catch {
          driftReasons.push("Codex model_catalog_json is unreadable");
        }
      }

      return {
        id: "codex",
        name: this.name,
        description: this.description,
        installed: true,
        enabled: ctx.enabled,
        status: driftReasons.length > 0 ? "out_of_sync" : "synced",
        statusDetail:
          driftReasons.length > 0
            ? driftReasons.join("; ")
            : "Synced via Responses API and model_catalog_json.",
        configPath: paths.configPath,
        providerId: CODEX_PROVIDER_ID,
        wireApi: "openai-responses",
        syncedBaseUrl: parsed.baseUrl,
        syncedModels: parsed.profileModels,
        isDefaultProvider: parsed.isDefault,
        backupPath,
        notes: parsed.isDefault
          ? "Gemini is Codex's active default provider; select any Gemini model in Codex."
          : "Models appear in Codex's picker via model_catalog_json; click Set as Default (or run `codex -p gemini`) to route turns through Gemini.",
      };
    },
    async sync(ctx): Promise<HarnessActionResult> {
      if (!ctx.gateway.apiKey) {
        throw new AntigravitlyError(
          "UPSTREAM_ERROR",
          "Start the local Gem gateway first so an API key and Base URL are available.",
        );
      }
      const paths = resolveCodexPaths(ctx);
      await ensurePrivateDir(paths.dir);
      const backupPath = await ensureFirstTimeBackup(paths.configPath);
      const existingToml = await readFile(paths.configPath, "utf8").catch(() => "");
      const defaultModel = pickBestGatewayModelId(ctx.gateway.models);

      const bundledModels = await readCodexBundledModels(ctx);
      const catalogJson = buildCodexModelCatalogJson({
        bundledModels,
        models: ctx.gateway.models,
      });
      await writePrivateFileAtomic(paths.catalogPath, catalogJson);

      let nextToml = mergeCodexConfigToml(existingToml, {
        baseUrl: ctx.gateway.openaiBaseUrl,
        defaultModel,
        models: ctx.gateway.models,
        catalogPath: paths.catalogPath,
      });
      // Migrate legacy default provider pointer in config.toml if previously set to antigravitly.
      if (/^[ \t]*model_provider[ \t]*=[ \t]*"antigravitly"/m.test(nextToml)) {
        nextToml = setCodexDefaultProviderToml(nextToml, defaultModel);
      }
      await writePrivateFileAtomic(paths.configPath, nextToml);

      const existingEnv = await readFile(paths.envFilePath, "utf8").catch(() => "");
      const nextEnv = upsertDotEnvKey(existingEnv, CODEX_ENV_KEY, ctx.gateway.apiKey);
      await writePrivateFileAtomic(paths.envFilePath, nextEnv);

      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath,
        message: `Synced Codex (model_catalog_json + [model_providers.${CODEX_PROVIDER_ID}] -> ${defaultModel}).`,
      };
    },
    async unsync(ctx): Promise<HarnessActionResult> {
      const paths = resolveCodexPaths(ctx);
      const existingToml = await readFile(paths.configPath, "utf8").catch(() => "");
      const removedToml = removeCodexConfigToml(existingToml);
      if (removedToml.removed) {
        await writePrivateFileAtomic(paths.configPath, removedToml.content);
      }
      const existingEnv = await readFile(paths.envFilePath, "utf8").catch(() => "");
      const removedEnv = removeDotEnvKey(existingEnv, CODEX_ENV_KEY);
      if (removedEnv.removed) {
        await writePrivateFileAtomic(paths.envFilePath, removedEnv.content);
      }
      await unlink(paths.catalogPath).catch(() => {});
      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath: harness.backupPath,
        message: "Removed Gemini entries and model catalog from Codex.",
      };
    },
    async setDefault(ctx): Promise<HarnessActionResult> {
      await this.sync(ctx);
      const paths = resolveCodexPaths(ctx);
      const existingToml = await readFile(paths.configPath, "utf8").catch(() => "");
      const defaultModel = pickBestGatewayModelId(ctx.gateway.models);
      const updated = setCodexDefaultProviderToml(existingToml, defaultModel);
      await writePrivateFileAtomic(paths.configPath, updated);
      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath: harness.backupPath,
        message: `Set Codex default provider to ${CODEX_PROVIDER_ID} (${defaultModel}).`,
      };
    },
  };
}

function createPiAdapter(): HarnessAdapter {
  return {
    id: "pi",
    name: "Pi",
    description: "Pi coding agent via ~/.pi/agent/models.json (providers.Gemini)",
    getTestWireApi(ctx) {
      return ctx.piWireApi;
    },
    async inspect(ctx): Promise<HarnessState> {
      const paths = resolvePiPaths(ctx);
      const [hasBin, hasCfg, hasDir] = await Promise.all([
        isBinaryOnHost("pi", ctx),
        fileExists(paths.configPath),
        fileExists(paths.dir),
      ]);
      const installed = hasBin || hasCfg || hasDir;
      const backupPath = await findExistingBackup(paths.configPath);

      if (!installed) {
        return {
          id: "pi",
          name: this.name,
          description: this.description,
          installed: false,
          enabled: ctx.enabled,
          status: "not_installed",
          statusDetail: "Pi CLI or ~/.pi/agent directory was not found on the daemon host.",
          configPath: paths.configPath,
          providerId: PI_PROVIDER_KEY,
          wireApi: ctx.piWireApi,
          syncedBaseUrl: null,
          syncedModels: [],
          isDefaultProvider: false,
          backupPath,
          notes: "Supports openai-completions (default) or openai-responses wire API.",
        };
      }

      const [raw, settingsRaw] = await Promise.all([
        hasCfg ? readFile(paths.configPath, "utf8").catch(() => "") : Promise.resolve(""),
        readFile(paths.settingsPath, "utf8").catch(() => ""),
      ]);

      let isDefaultProvider = false;
      let settingsDefaultProvider: string | null = null;
      if (settingsRaw.trim()) {
        try {
          const parsedSettings = JSON.parse(settingsRaw) as { defaultProvider?: unknown };
          if (typeof parsedSettings.defaultProvider === "string") {
            settingsDefaultProvider = parsedSettings.defaultProvider;
            isDefaultProvider = parsedSettings.defaultProvider === PI_PROVIDER_KEY;
          }
        } catch {
          isDefaultProvider = false;
        }
      }

      let entry: Record<string, unknown> | null = null;
      let usingLegacyKey = false;
      if (raw.trim()) {
        try {
          const parsed = JSON.parse(raw) as { providers?: Record<string, unknown> };
          const current = parsed?.providers?.[PI_PROVIDER_KEY];
          const legacyEntry = LEGACY_PI_PROVIDER_KEYS.map((k) => parsed?.providers?.[k]).find(
            (v) => v && typeof v === "object" && !Array.isArray(v),
          );
          if (current && typeof current === "object" && !Array.isArray(current)) {
            entry = current as Record<string, unknown>;
            usingLegacyKey = Boolean(legacyEntry);
          } else if (legacyEntry && typeof legacyEntry === "object" && !Array.isArray(legacyEntry)) {
            entry = legacyEntry as Record<string, unknown>;
            usingLegacyKey = true;
          }
        } catch {
          entry = null;
        }
      }

      if (!entry) {
        return {
          id: "pi",
          name: this.name,
          description: this.description,
          installed: true,
          enabled: ctx.enabled,
          status: "ready",
          statusDetail: "Ready to merge providers.Gemini into models.json.",
          configPath: paths.configPath,
          providerId: PI_PROVIDER_KEY,
          wireApi: ctx.piWireApi,
          syncedBaseUrl: null,
          syncedModels: [],
          isDefaultProvider,
          backupPath,
          notes: "Merges cleanly alongside your existing Pi providers.",
        };
      }

      const syncedBaseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl : null;
      const syncedApi =
        entry.api === "openai-responses" ? "openai-responses" : "openai-completions";
      const syncedKey = typeof entry.apiKey === "string" ? entry.apiKey : null;
      const syncedModels = Array.isArray(entry.models)
        ? entry.models
            .map((m) => (m && typeof m === "object" && typeof (m as Record<string, unknown>).id === "string"
              ? String((m as Record<string, unknown>).id)
              : ""))
            .filter(Boolean)
        : [];
      const hasGoogleThinkingMap =
        Array.isArray(entry.models) &&
        entry.models.length > 0 &&
        entry.models.every((m) => {
          if (!m || typeof m !== "object") return false;
          const rec = m as Record<string, unknown>;
          const map = rec.thinkingLevelMap as Record<string, unknown> | undefined;
          return (
            rec.reasoning === true &&
            typeof rec.name === "string" &&
            rec.name.startsWith("Gemini · ") &&
            Boolean(map) &&
            map?.low === "low" &&
            map?.medium === "medium" &&
            map?.high === "high" &&
            map?.xhigh === null &&
            map?.off === null &&
            map?.minimal === null &&
            map?.max === null
          );
        });

      const drift: string[] = [];
      if (usingLegacyKey) {
        drift.push("Provider key needs migration (Antigravitly -> Gemini)");
      }
      if (
        settingsDefaultProvider &&
        LEGACY_PI_PROVIDER_KEYS.some((k) => k === settingsDefaultProvider)
      ) {
        drift.push("settings.json defaultProvider needs migration to Gemini");
      }
      if (!hasGoogleThinkingMap) {
        drift.push("Model labels or thinking levels need update");
      }
      if (syncedBaseUrl !== ctx.gateway.openaiBaseUrl) {
        drift.push(`Gateway URL differs (${syncedBaseUrl ?? "unset"} vs ${ctx.gateway.openaiBaseUrl})`);
      }
      if (ctx.gateway.apiKey && syncedKey !== ctx.gateway.apiKey) {
        drift.push("Gateway API key changed");
      }
      if (syncedApi !== ctx.piWireApi) {
        drift.push(`Wire API differs (${syncedApi} vs ${ctx.piWireApi})`);
      }
      if (modelListsDiffer(syncedModels, ctx.gateway.models)) {
        drift.push("Accessible Gemini model list changed");
      }

      return {
        id: "pi",
        name: this.name,
        description: this.description,
        installed: true,
        enabled: ctx.enabled,
        status: drift.length > 0 ? "out_of_sync" : "synced",
        statusDetail: drift.length > 0 ? drift.join("; ") : `Synced (${syncedApi}).`,
        configPath: paths.configPath,
        providerId: PI_PROVIDER_KEY,
        wireApi: syncedApi,
        syncedBaseUrl,
        syncedModels,
        isDefaultProvider,
        backupPath,
        notes: "Select any Gemini model in Pi without changing your default provider.",
      };
    },
    async sync(ctx): Promise<HarnessActionResult> {
      if (!ctx.gateway.apiKey) {
        throw new AntigravitlyError(
          "UPSTREAM_ERROR",
          "Start the local Gem gateway first so an API key and Base URL are available.",
        );
      }
      const paths = resolvePiPaths(ctx);
      await ensurePrivateDir(paths.dir);
      const backupPath = await ensureFirstTimeBackup(paths.configPath);
      const existing = await readFile(paths.configPath, "utf8").catch(() => "");
      const merged = mergePiModelsJson(existing, {
        baseUrl: ctx.gateway.openaiBaseUrl,
        apiKey: ctx.gateway.apiKey,
        api: ctx.piWireApi,
        models: ctx.gateway.models,
      });
      const modelsStore = await readPiModelsStoreSafe(paths.modelsStorePath);
      const next = applyPiModelNamingToJson(merged, modelsStore).content;
      await writePrivateFileAtomic(paths.configPath, next);
      await ensurePiModelOrderExtension(paths.dir, ctx.platform).catch(() => {});

      // Migrate legacy Antigravitly defaultProvider in settings.json so Pi keeps resolving the default.
      const existingSettings = await readFile(paths.settingsPath, "utf8").catch(() => "");
      if (existingSettings.trim()) {
        try {
          const settingsDoc = JSON.parse(existingSettings) as Record<string, unknown>;
          if (
            typeof settingsDoc.defaultProvider === "string" &&
            LEGACY_PI_PROVIDER_KEYS.some((k) => k === settingsDoc.defaultProvider)
          ) {
            settingsDoc.defaultProvider = PI_PROVIDER_KEY;
            await writePrivateFileAtomic(
              paths.settingsPath,
              JSON.stringify(settingsDoc, null, 2) + "\n",
            );
          }
        } catch {
          // Ignore malformed settings.json during regular sync.
        }
      }

      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath,
        message: `Synced Pi providers.${PI_PROVIDER_KEY} (${harness.syncedModels.length} models, ${ctx.piWireApi}).`,
      };
    },
    async unsync(ctx): Promise<HarnessActionResult> {
      const paths = resolvePiPaths(ctx);
      const existing = await readFile(paths.configPath, "utf8").catch(() => "");
      const removed = removePiModelsJson(existing);
      if (removed.removed) {
        await writePrivateFileAtomic(paths.configPath, removed.content);
      }
      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath: harness.backupPath,
        message: "Removed Gemini provider from Pi models.json.",
      };
    },
    async setDefault(ctx): Promise<HarnessActionResult> {
      await this.sync(ctx);
      const paths = resolvePiPaths(ctx);
      const existing = await readFile(paths.settingsPath, "utf8").catch(() => "");
      const doc = existing.trim() ? (JSON.parse(existing) as Record<string, unknown>) : {};
      const bestModel = pickBestGatewayModelId(ctx.gateway.models);
      await ensureFirstTimeBackup(paths.settingsPath);
      doc.defaultProvider = PI_PROVIDER_KEY;
      doc.defaultModel = bestModel;
      await writePrivateFileAtomic(paths.settingsPath, JSON.stringify(doc, null, 2) + "\n");
      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath: harness.backupPath,
        message: `Set Pi default provider to ${PI_PROVIDER_KEY} (${bestModel}) in settings.json.`,
      };
    },
  };
}

async function pickOpenCodeConfigPath(envOpts: PathResolveEnv): Promise<string> {
  const candidates = resolveOpenCodeCandidatePaths(envOpts);
  for (const candidate of candidates) {
    if (await fileExists(candidate)) return candidate;
  }
  // Prefer opencode.json as default for fresh files.
  return candidates[1] ?? candidates[0];
}

function createOpenCodeAdapter(): HarnessAdapter {
  return {
    id: "opencode",
    name: "OpenCode",
    description: "OpenCode via opencode.json / opencode.jsonc (provider.gemini with comment preservation)",
    getTestWireApi() {
      return "openai-completions";
    },
    async inspect(ctx): Promise<HarnessState> {
      const configPath = await pickOpenCodeConfigPath(ctx);
      const configDir = dirname(configPath);
      const [hasBin, hasCfg, hasDir] = await Promise.all([
        isBinaryOnHost("opencode", ctx),
        fileExists(configPath),
        fileExists(configDir),
      ]);
      const installed = hasBin || hasCfg || hasDir;
      const backupPath = await findExistingBackup(configPath);
      const expectedKeyRef = buildOpenCodeApiKeyRef(ctx.gateway.apiKeyFilePath, ctx.platform);

      if (!installed) {
        return {
          id: "opencode",
          name: this.name,
          description: this.description,
          installed: false,
          enabled: ctx.enabled,
          status: "not_installed",
          statusDetail: "OpenCode CLI or config directory was not found on the daemon host.",
          configPath,
          providerId: OPENCODE_PROVIDER_ID,
          wireApi: "openai-completions",
          syncedBaseUrl: null,
          syncedModels: [],
          isDefaultProvider: false,
          backupPath,
          notes: "Preserves existing JSONC comments and unrelated providers.",
        };
      }

      const raw = hasCfg ? await readFile(configPath, "utf8").catch(() => "") : "";
      let entry: Record<string, unknown> | null = null;
      let usingLegacyKey = false;
      let isDefault = false;
      if (raw.trim()) {
        try {
          const parsed = parseJsonc(raw) as Record<string, unknown>;
          if (typeof parsed.model === "string" && parsed.model.startsWith(`${OPENCODE_PROVIDER_ID}/`)) {
            isDefault = true;
          }
          const providerMap = parsed.provider;
          if (providerMap && typeof providerMap === "object" && !Array.isArray(providerMap)) {
            const mapObj = providerMap as Record<string, unknown>;
            const current = mapObj[OPENCODE_PROVIDER_ID];
            const legacy = mapObj[LEGACY_OPENCODE_PROVIDER_ID];
            if (current && typeof current === "object" && !Array.isArray(current)) {
              entry = current as Record<string, unknown>;
              usingLegacyKey = Boolean(legacy);
            } else if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
              entry = legacy as Record<string, unknown>;
              usingLegacyKey = true;
            }
          }
        } catch {
          entry = null;
        }
      }

      if (!entry) {
        return {
          id: "opencode",
          name: this.name,
          description: this.description,
          installed: true,
          enabled: ctx.enabled,
          status: "ready",
          statusDetail: "Ready to merge provider.gemini into OpenCode config.",
          configPath,
          providerId: OPENCODE_PROVIDER_ID,
          wireApi: "openai-completions",
          syncedBaseUrl: null,
          syncedModels: [],
          isDefaultProvider: false,
          backupPath,
          notes: `Uses ${ctx.platform === "win32" ? "{env:ANTIGRAVITLY_API_KEY}" : "{file:...}"} so raw keys are never written into opencode.json.`,
        };
      }

      const optionsObj =
        entry.options && typeof entry.options === "object" && !Array.isArray(entry.options)
          ? (entry.options as Record<string, unknown>)
          : {};
      const syncedBaseUrl = typeof optionsObj.baseURL === "string" ? optionsObj.baseURL : null;
      const syncedApiKey = typeof optionsObj.apiKey === "string" ? optionsObj.apiKey : null;
      const modelsMap =
        entry.models && typeof entry.models === "object" && !Array.isArray(entry.models)
          ? (entry.models as Record<string, unknown>)
          : {};
      const syncedModels = Object.keys(modelsMap);
      const hasGoogleVariantsAndLabels =
        syncedModels.length > 0 &&
        syncedModels.every((id) => {
          const item = modelsMap[id] as Record<string, unknown> | undefined;
          const variants = item?.variants as Record<string, unknown> | undefined;
          return (
            typeof item?.name === "string" &&
            item.name.startsWith("Gemini · ") &&
            Boolean(
              variants &&
                "low" in variants &&
                "medium" in variants &&
                "high" in variants &&
                !("xhigh" in variants),
            )
          );
        });

      const drift: string[] = [];
      if (usingLegacyKey) {
        drift.push("Provider key needs migration (antigravitly -> gemini)");
      }
      if (typeof entry.name === "string" && entry.name !== "Gemini") {
        drift.push(`Provider display name differs (${entry.name} vs Gemini)`);
      }
      if (!hasGoogleVariantsAndLabels) {
        drift.push("Model labels or thinking variants need update");
      }
      if (syncedBaseUrl !== ctx.gateway.openaiBaseUrl) {
        drift.push(`Gateway URL differs (${syncedBaseUrl ?? "unset"} vs ${ctx.gateway.openaiBaseUrl})`);
      }
      if (syncedApiKey !== expectedKeyRef) {
        drift.push("API key reference differs");
      }
      if (modelListsDiffer(syncedModels, ctx.gateway.models)) {
        drift.push("Accessible Gemini model list changed");
      }

      return {
        id: "opencode",
        name: this.name,
        description: this.description,
        installed: true,
        enabled: ctx.enabled,
        status: drift.length > 0 ? "out_of_sync" : "synced",
        statusDetail:
          drift.length > 0
            ? drift.join("; ")
            : `Synced via ${ctx.platform === "win32" ? "env reference" : "0600 key file reference"}.`,
        configPath,
        providerId: OPENCODE_PROVIDER_ID,
        wireApi: "openai-completions",
        syncedBaseUrl,
        syncedModels,
        isDefaultProvider: isDefault,
        backupPath,
        notes: "Select any gemini/* model in OpenCode's /models picker.",
      };
    },
    async sync(ctx): Promise<HarnessActionResult> {
      if (!ctx.gateway.apiKey) {
        throw new AntigravitlyError(
          "UPSTREAM_ERROR",
          "Start the local Gem gateway first so an API key and Base URL are available.",
        );
      }
      const configPath = await pickOpenCodeConfigPath(ctx);
      await ensurePrivateDir(dirname(configPath));
      const backupPath = await ensureFirstTimeBackup(configPath);
      const existing = await readFile(configPath, "utf8").catch(() => "");
      const apiKeyRef = buildOpenCodeApiKeyRef(ctx.gateway.apiKeyFilePath, ctx.platform);
      const merged = mergeOpenCodeJsonc(existing, {
        baseUrl: ctx.gateway.openaiBaseUrl,
        apiKeyRef,
        models: ctx.gateway.models,
      });
      const next = applyOpenCodeModelNamingToJsonc(merged).content;
      await writePrivateFileAtomic(configPath, next);
      await ensureOpenCodeModelNamingPlugin(dirname(configPath), ctx.platform).catch(() => {});
      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath,
        message: `Synced OpenCode provider.${OPENCODE_PROVIDER_ID} (${harness.syncedModels.length} models).`,
      };
    },
    async unsync(ctx): Promise<HarnessActionResult> {
      const configPath = await pickOpenCodeConfigPath(ctx);
      const existing = await readFile(configPath, "utf8").catch(() => "");
      const removed = removeOpenCodeJsonc(existing);
      if (removed.removed) {
        await writePrivateFileAtomic(configPath, removed.content);
      }
      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath: harness.backupPath,
        message: "Removed provider.gemini from OpenCode config.",
      };
    },
    async setDefault(ctx): Promise<HarnessActionResult> {
      await this.sync(ctx);
      const configPath = await pickOpenCodeConfigPath(ctx);
      const existing = await readFile(configPath, "utf8").catch(() => "");
      const bestModel = pickBestGatewayModelId(ctx.gateway.models);
      const next = setOpenCodeDefaultModelJsonc(existing, bestModel);
      await writePrivateFileAtomic(configPath, next);
      const harness = await this.inspect(ctx);
      return {
        harness,
        backupPath: harness.backupPath,
        message: `Set OpenCode default model to ${OPENCODE_PROVIDER_ID}/${bestModel}.`,
      };
    },
  };
}

export function createHarnessManager(
  settingsStore: SettingsStore,
  gateway: GatewayManager,
) {
  // Strictly OpenAI-compatible coding harnesses; extensible by registering new adapters here.
  const adapters = new Map<HarnessId, HarnessAdapter>([
    ["codex", createCodexAdapter()],
    ["pi", createPiAdapter()],
    ["opencode", createOpenCodeAdapter()],
  ]);

  async function buildContext(id: HarnessId): Promise<HarnessAdapterContext> {
    const [settings, gw] = await Promise.all([
      settingsStore.read(),
      gateway.readInternalCredentials(),
    ]);
    return {
      platform: process.platform,
      homeDir: homedir(),
      env: process.env,
      gateway: {
        running: gw.running,
        openaiBaseUrl: gw.openaiBaseUrl,
        apiKey: gw.apiKey,
        apiKeyFilePath: gateway.apiKeyFilePath,
        models: gw.models,
      },
      piWireApi: settings.piWireApi,
      enabled: settings.enabledHarnesses[id],
    };
  }

  function requireAdapter(id: HarnessId): HarnessAdapter {
    const adapter = adapters.get(id);
    if (!adapter) {
      throw new AntigravitlyError("UPSTREAM_ERROR", `Unsupported harness adapter: ${id}`);
    }
    return adapter;
  }

  return {
    async list(): Promise<{ harnesses: HarnessState[]; gatewayRunning: boolean }> {
      const gw = await gateway.readInternalCredentials();
      const states = await Promise.all(
        HARNESS_IDS.map(async (id) => {
          const adapter = requireAdapter(id);
          const ctx = await buildContext(id);
          return adapter.inspect(ctx);
        }),
      );
      return { harnesses: states, gatewayRunning: gw.running };
    },

    async sync(ids: HarnessId[]): Promise<HarnessActionResult[]> {
      const gw = await gateway.readInternalCredentials();
      if (!gw.running) {
        if (gw.apiKey) {
          await gateway.start().catch(() => {});
        } else {
          await gateway.start();
        }
      }
      const results: HarnessActionResult[] = [];
      for (const id of ids) {
        const adapter = requireAdapter(id);
        const ctx = await buildContext(id);
        results.push(await adapter.sync(ctx));
      }
      return results;
    },

    async unsync(id: HarnessId): Promise<HarnessActionResult> {
      const adapter = requireAdapter(id);
      const ctx = await buildContext(id);
      return adapter.unsync(ctx);
    },

    async setDefault(id: HarnessId): Promise<HarnessActionResult> {
      const gw = await gateway.readInternalCredentials();
      if (!gw.running) {
        await gateway.start();
      }
      const adapter = requireAdapter(id);
      const ctx = await buildContext(id);
      return adapter.setDefault(ctx);
    },

    async testEndpoint(id: HarnessId): Promise<GatewayTestResult> {
      const adapter = requireAdapter(id);
      const ctx = await buildContext(id);
      const wire = adapter.getTestWireApi(ctx);
      return gateway.testProtocol(wire);
    },

    async resyncEnabledIfAuto(): Promise<void> {
      const settings = await settingsStore.read();
      if (!settings.autoResyncHarnesses) return;
      const gw = await gateway.readInternalCredentials();
      if (!gw.running || !gw.apiKey) return;

      for (const id of HARNESS_IDS) {
        if (!settings.enabledHarnesses[id]) continue;
        const adapter = requireAdapter(id);
        const ctx = await buildContext(id);
        const state = await adapter.inspect(ctx);
        if (state.installed && (state.status === "synced" || state.status === "out_of_sync")) {
          await adapter.sync(ctx).catch(() => {});
        }
      }
    },

    /**
     * Applies `"Provider · Model"` display naming to all models in the requested installed
     * harnesses (`pi`, `codex`, `opencode`), leaving the 10 exact exempt names untouched.
     * Works independently of whether the local Gem gateway is running.
     */
    async applyModelNaming(ids: readonly HarnessId[]): Promise<HarnessId[]> {
      const envOpts: PathResolveEnv = {
        platform: process.platform,
        homeDir: homedir(),
        env: process.env,
      };
      const applied: HarnessId[] = [];
      for (const id of new Set(ids)) {
        try {
          if (id === "pi") {
            const res = await normalizePiModelsOnDisk(envOpts);
            if (res.changed || res.formattedCount > 0) applied.push("pi");
          } else if (id === "codex") {
            const res = await normalizeCodexModelCatalogOnDisk(envOpts);
            if (res.changed || res.formattedCount > 0) applied.push("codex");
          } else if (id === "opencode") {
            const res = await normalizeOpenCodeModelsOnDisk(envOpts);
            if (res.changed || res.formattedCount > 0) applied.push("opencode");
          }
        } catch {
          // Best-effort naming normalization should never abort Update All.
        }
      }
      return applied;
    },
  };
}

export type HarnessManager = ReturnType<typeof createHarnessManager>;
