import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, cp, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  accountHealthSchema,
  accountIdSchema,
  accountSourceSchema,
  diagnosticErrorSchema,
  hydratedModelSchema,
  type AccountActivity,
  type AccountSource,
  type AccountSummary,
  type BrowserId,
  type CurlInspectResult,
  type DiscoveredSlotAccount,
  type EffortOption,
  type HydratedModel,
  type ProfileScanState,
  type WebUsageSummary,
} from "../shared/contracts";
import {
  canonicalizeGoogleEmail,
  defaultAccountLabel,
  googleEmailsMatch,
} from "../shared/email";
import {
  buildGeminiBrowserLoginUrl,
  discoverInstalledBrowsers,
  launchBrowserProfileUrl,
  resolveGemBrowserArg,
} from "./browsers";
import { AntigravitlyError, toPublicDiagnostic } from "./errors";
import {
  checkCookieHealth,
  extractChromiumCookiesFromUserDataDir,
  extractChromiumGoogleCookies,
} from "./gem/cookies";
import {
  launchPersistentLoginWindow,
  refreshPersistentProfileCookies,
  resolvePersistentChromiumBinary,
  terminateBrowserGracefully,
} from "./gem/persistent-profile";
import {
  syncGeminiSessionState,
  type GemSessionState,
} from "./gem/protocol";
import { streamGemTurn } from "./gem/transport";
import {
  createGeminiUsageReader,
  deleteGeminiWebConversation,
  extractAuthuserFromRawInput,
  listGeminiWebConversations,
  parseWizSessionTokens,
  probeSignedInSlots,
  readGeminiAccountPage,
  rotateGoogleCookies,
  type GeminiWebConversationEntry,
} from "./gemini-web";
import {
  ensurePrivateDir,
  type SettingsStore,
  writePrivateFileAtomic,
} from "./settings";

const opaqueIdSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_-]{0,255}$/);

export const conversationCursorSchema = z.object({
  conversationId: opaqueIdSchema,
  requestId: opaqueIdSchema.optional(),
  responseId: opaqueIdSchema.optional(),
});
export type ConversationCursor = z.output<typeof conversationCursorSchema>;

const savedAccountSchema = z.object({
  id: accountIdSchema,
  label: z.string().min(1).max(60),
  email: z.email(),
  source: accountSourceSchema,
  health: accountHealthSchema,
  defaultModelId: z.string().min(1),
  availableModels: z.array(hydratedModelSchema),
  lastSyncedAt: z.string().nullable(),
  lastError: diagnosticErrorSchema.nullable(),
  sessionDir: z.string().regex(/^session-[a-zA-Z0-9_-]+$/).optional(),
});
type SavedAccount = z.output<typeof savedAccountSchema>;

const rawSessionStateSchema = z.object({
  logged_in: z.boolean().optional(),
  synced_at: z.string().optional(),
  email: z.string().optional(),
  authuser: z.union([z.string(), z.number()]).optional(),
  bl: z.string().optional(),
  api_key: z.string().optional(),
  f_sid: z.string().optional(),
  snlm0e: z.string().optional(),
  server_token: z.string().optional(),
  page_path: z.string().optional(),
  agent_supported: z.boolean().optional(),
  account_locale: z.string().optional(),
  rpc_prefix: z.string().optional(),
  pa_host: z.string().optional(),
  gql_sub_signature: z.string().optional(),
  available_models: z.array(z.record(z.string(), z.unknown())).optional(),
  cookie_source: z
    .object({
      mode: z.string().optional(),
      browser: z.string().optional(),
      profile_id: z.string().optional(),
      authuser: z.union([z.string(), z.number()]).optional(),
    })
    .optional(),
});

const CATEGORY_RANK: Record<string, number> = {
  MODE_CATEGORY_ULTRA: 0,
  MODE_CATEGORY_PRO: 1,
  MODE_CATEGORY_THINKING: 2,
  MODE_CATEGORY_FAST_DYNAMIC_THINKING: 3,
  MODE_CATEGORY_FLASH_PLUS: 4,
  MODE_CATEGORY_FAST: 5,
  MODE_CATEGORY_FLASH_LITE: 6,
  MODE_CATEGORY_AUTO: 7,
};

const FALLBACK_MODELS: HydratedModel[] = [
  {
    id: "auto",
    alias: "auto",
    title: "Gemini Auto",
    description: "Automatic model selection based on your Gemini Web account",
    category: "MODE_CATEGORY_AUTO",
  },
];

function inferModelAlias(title: string, category: string): string | undefined {
  const lower = title.toLowerCase();
  if (lower.includes("carbon")) return "carbon";
  if (lower.includes("neon")) return "neon";
  if (lower.includes("hydrogen")) return "hydrogen";
  if (category === "MODE_CATEGORY_ULTRA") return "ultra";
  if (category === "MODE_CATEGORY_PRO") return "pro";
  if (category === "MODE_CATEGORY_THINKING") return "thinking";
  if (category === "MODE_CATEGORY_FAST") return "fast";
  if (category === "MODE_CATEGORY_AUTO") return "auto";
  return undefined;
}

export function hydrateModelsFromSessionState(rawState: unknown): HydratedModel[] {
  const parsed = rawSessionStateSchema.safeParse(rawState);
  if (!parsed.success || !parsed.data.available_models?.length) {
    return [...FALLBACK_MODELS];
  }

  const hydrated: HydratedModel[] = [];
  const seenIds = new Set<string>();

  for (const item of parsed.data.available_models) {
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    const rawTitle = typeof item.title === "string" ? item.title.trim() : "";
    const rawDesc = typeof item.description === "string" ? item.description.trim() : "";
    const category = typeof item.mode_category === "string" ? item.mode_category.trim() : "";
    if (!rawId && !rawTitle) continue;

    const modeId = /^[a-f0-9]{16}$/i.test(rawId) ? rawId : undefined;
    const alias = inferModelAlias(rawTitle, category);
    const id = modeId ?? alias ?? rawId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    hydrated.push({
      id,
      ...(modeId ? { modeId } : {}),
      ...(alias ? { alias } : {}),
      title: rawTitle || alias || id,
      description: rawDesc || rawTitle || "Gemini Web model",
      category,
    });
  }

  if (hydrated.length === 0) return [...FALLBACK_MODELS];

  return hydrated.sort((a, b) => {
    const rankA = CATEGORY_RANK[a.category] ?? 10;
    const rankB = CATEGORY_RANK[b.category] ?? 10;
    if (rankA !== rankB) return rankA - rankB;
    return a.title.localeCompare(b.title);
  });
}

function readJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * Extracts a clean Google Cookie header from a pasted cURL command (`-b` / `-H 'cookie: ...'`),
 * PowerShell `Invoke-WebRequest` snippet, or raw Cookie header string.
 */
export function extractCookieHeaderFromRawInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const patterns = [
    /(?:-b|--cookie)\s+['"]([^'"]+)['"]/i,
    /-H\s+['"]cookie\s*:\s*([^'"]+)['"]/i,
    /["']cookie["']\s*[:=]\s*["']([^"']+)["']/i,
    /^cookie\s*:\s*(.+)$/im,
  ];
  for (const pat of patterns) {
    const m = pat.exec(trimmed);
    if (m?.[1]?.trim()) {
      const cleaned = m[1].replace(/\\\r?\n\s*/g, "").trim();
      if (cleaned.includes("=")) return cleaned;
    }
  }

  if (trimmed.includes("__Secure-1PSID=") || trimmed.includes("SAPISID=")) {
    const singleLine = trimmed.replace(/\r?\n/g, " ").trim();
    if (!singleLine.startsWith("curl ") && singleLine.includes("=")) {
      return singleLine;
    }
  }

  return null;
}

export function validatePromptText(prompt: string): void {
  if (!prompt.trim() || prompt.length > 200_000) {
    throw new AntigravitlyError(
      "PROMPT_REJECTED",
      "Prompts must be between 1 and 200,000 characters.",
    );
  }
}

export interface StreamTurnOptions {
  modelId?: string;
  effort?: EffortOption;
  featureMode?: "chat" | "remy" | "auto";
  cursor?: ConversationCursor;
  onThought?: (fullThoughtText: string) => void;
  onTextDelta?: (accumulatedText: string) => void;
}

export interface StreamTurnResult {
  text: string;
  thoughts: string;
  modelDisplay: string;
  elapsedSeconds: number;
  cursor?: ConversationCursor;
}

export interface ReconnectAccountResult {
  account: AccountSummary;
  reconnected: boolean;
  needsBrowserLogin: boolean;
  browserAutoExtractSupported?: boolean;
  loginUrl: string | null;
  launchedBrowser: boolean;
  reason: string | null;
}

export interface AccountManagerDeps {
  extractChromiumGoogleCookies: typeof extractChromiumGoogleCookies;
  extractChromiumCookiesFromUserDataDir: typeof extractChromiumCookiesFromUserDataDir;
  resolvePersistentChromiumBinary: typeof resolvePersistentChromiumBinary;
  launchPersistentLoginWindow: typeof launchPersistentLoginWindow;
  refreshPersistentProfileCookies: typeof refreshPersistentProfileCookies;
  terminateBrowserGracefully: typeof terminateBrowserGracefully;
  syncGeminiSessionState: typeof syncGeminiSessionState;
  probeSignedInSlots: typeof probeSignedInSlots;
  rotateGoogleCookies: typeof rotateGoogleCookies;
  discoverInstalledBrowsers: typeof discoverInstalledBrowsers;
  launchBrowserProfileUrl: typeof launchBrowserProfileUrl;
  streamGemTurn: typeof streamGemTurn;
  usageReader: ReturnType<typeof createGeminiUsageReader>;
}

export interface PersistentGeminiLoginStartResult {
  sessionId: string;
  status: "waiting" | "connected";
  browserName: string;
  account?: AccountSummary;
}

export interface PersistentGeminiLoginStatusResult {
  status: "waiting" | "connected" | "error" | "canceled";
  account?: AccountSummary;
  error?: string | null;
}

interface PendingPersistentGeminiLogin {
  sessionId: string;
  targetAccountId: string | null;
  expectedEmail: string | null;
  preferredLabel?: string;
  browser: BrowserId;
  browserName: string;
  profileDir: string;
  isStaging: boolean;
  child: ChildProcess | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  status: "waiting" | "connected" | "error" | "canceled";
  account?: AccountSummary;
  error?: string | null;
  finalizing: boolean;
  completing: Promise<AccountSummary> | null;
}

export function createAccountManager(
  dataRoot: string,
  settingsStore: SettingsStore,
  depsOverride?: Partial<AccountManagerDeps>,
) {
  const accountsRoot = join(dataRoot, "accounts");
  const lifetime = new AbortController();
  const deps: AccountManagerDeps = {
    extractChromiumGoogleCookies,
    extractChromiumCookiesFromUserDataDir,
    resolvePersistentChromiumBinary,
    launchPersistentLoginWindow,
    refreshPersistentProfileCookies,
    terminateBrowserGracefully,
    syncGeminiSessionState,
    probeSignedInSlots,
    rotateGoogleCookies,
    discoverInstalledBrowsers,
    launchBrowserProfileUrl,
    streamGemTurn,
    usageReader: createGeminiUsageReader(),
    ...depsOverride,
  };
  const usageReader = deps.usageReader;

  const activities = new Map<string, AccountActivity>();
  const busyAccounts = new Set<string>();
  const activeTurns = new Map<string, Set<AbortController>>();
  const profileScans = new Map<string, ProfileScanState>();
  const activeScanJobs = new Map<string, Promise<void>>();
  const pendingPersistentLogins = new Map<string, PendingPersistentGeminiLogin>();
  const usageInFlight = new Map<string, Promise<WebUsageSummary>>();
  const usageCache = new Map<string, { value: WebUsageSummary; expiresAt: number }>();
  const autoRecoverInFlight = new Map<string, Promise<boolean>>();
  const autoRecoverLastAttempt = new Map<string, number>();
  let bulkRecoverInFlight: Promise<number> | null = null;
  const changeListeners = new Set<() => void>();
  let closing = false;
  const AUTO_RECOVER_COOLDOWN_MS = 30_000;
  const COOKIE_KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;
  const NON_PERSISTENT_ROTATE_INTERVAL_MS = 15 * 60 * 1000;
  const WAKE_GAP_THRESHOLD_MS = 12 * 60 * 1000;
  let lastKeepaliveTickAt = Date.now();
  let lastRotatePassAt = 0;

  function geminiProfileDirForAccount(accountId: string): string {
    return join(accountsRoot, accountId, "gemini-profile");
  }

  function hasActiveLoginForProfile(profileDir: string): boolean {
    for (const pending of pendingPersistentLogins.values()) {
      if (pending.status === "waiting" && pending.profileDir === profileDir) {
        return true;
      }
    }
    return false;
  }

  function notifyChange() {
    for (const listener of changeListeners) {
      try {
        listener();
      } catch {
        // Ignore observer errors.
      }
    }
  }

  function scanKey(browser: BrowserId, profileDir: string): string {
    return `${browser}::${profileDir}`;
  }

  async function readAccountRecord(id: string): Promise<SavedAccount> {
    const filePath = join(accountsRoot, id, "account.json");
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AntigravitlyError("ACCOUNT_NOT_FOUND", "Account not found.");
      }
      throw error;
    }
    return savedAccountSchema.parse(JSON.parse(raw));
  }

  async function writeAccountRecord(account: SavedAccount): Promise<void> {
    const accountDir = join(accountsRoot, account.id);
    await ensurePrivateDir(accountDir);
    await writePrivateFileAtomic(
      join(accountDir, "account.json"),
      JSON.stringify(account, null, 2) + "\n",
    );
  }

  async function readAllRecords(): Promise<SavedAccount[]> {
    let entries: string[];
    try {
      entries = await readdir(accountsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    const loaded = await Promise.all(
      entries
        .filter((name) => accountIdSchema.safeParse(name).success)
        .map(async (id) => {
          try {
            return await readAccountRecord(id);
          } catch {
            return undefined;
          }
        }),
    );

    return loaded
      .filter((item): item is SavedAccount => item !== undefined)
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  function toSummary(record: SavedAccount, defaultAccountId: string | null): AccountSummary {
    return {
      id: record.id,
      label: record.label,
      email: record.email,
      source: record.source,
      health: record.health,
      connected: Boolean(record.sessionDir) && record.health === "connected",
      isDefault: defaultAccountId === record.id,
      defaultModelId: record.defaultModelId,
      availableModels: record.availableModels,
      lastSyncedAt: record.lastSyncedAt,
      lastError: record.lastError,
      activity: activities.get(record.id),
    };
  }

  async function resolveEffectiveDefaultAccountId(records: SavedAccount[]): Promise<string | null> {
    const settings = await settingsStore.read();
    if (
      settings.defaultAccountId &&
      records.some((acc) => acc.id === settings.defaultAccountId)
    ) {
      return settings.defaultAccountId;
    }
    const firstConnected = records.find((acc) => Boolean(acc.sessionDir) && acc.health === "connected");
    return firstConnected?.id ?? records[0]?.id ?? null;
  }

  function parseDiskGemState(rawObj: unknown, fallbackSlot: string): GemSessionState | null {
    const parsed = rawSessionStateSchema.safeParse(rawObj);
    if (!parsed.success || parsed.data.logged_in !== true) return null;
    const d = parsed.data;
    const authuser = d.authuser !== undefined ? String(d.authuser) : fallbackSlot;
    return {
      logged_in: true,
      synced_at: d.synced_at || new Date().toISOString(),
      email: (d.email ?? "").trim().toLowerCase(),
      authuser,
      bl: d.bl ?? "",
      api_key: d.api_key ?? "",
      f_sid: d.f_sid ?? "",
      snlm0e: d.snlm0e ?? "",
      server_token: d.server_token ?? "",
      page_path: d.page_path ?? "/agent",
      agent_supported: d.agent_supported !== false,
      account_locale: d.account_locale ?? "en",
      rpc_prefix: d.rpc_prefix ?? (authuser === "0" ? "/_/BardChatUi" : `/u/${authuser}/_/BardChatUi`),
      pa_host: d.pa_host ?? "https://geminiweb-pa.clients6.google.com",
      ...(d.gql_sub_signature ? { gql_sub_signature: d.gql_sub_signature } : {}),
      available_models: (d.available_models ?? []).map((m) => ({
        id: String(m.id ?? ""),
        title: String(m.title ?? ""),
        description: String(m.description ?? ""),
        mode_category: String(m.mode_category ?? ""),
      })),
    };
  }

  async function enrichDiscoveredAccounts(
    probed: Array<{ email: string; canonicalEmail: string; slot: string }>,
  ): Promise<DiscoveredSlotAccount[]> {
    const existing = await readAllRecords();
    return probed.map((entry) => {
      const match = existing.find((saved) => googleEmailsMatch(saved.email, entry.email));
      return {
        email: entry.email,
        canonicalEmail: entry.canonicalEmail,
        slot: entry.slot,
        alreadyConnectedAccountId: match?.id ?? null,
      };
    });
  }

  async function performBrowserProfileScan(
    browser: BrowserId,
    profileDir: string,
  ): Promise<DiscoveredSlotAccount[]> {
    const gemBrowser = resolveGemBrowserArg(browser);
    if (!gemBrowser) {
      if (process.platform === "win32") {
        throw new AntigravitlyError(
          "APP_BOUND_ENCRYPTION",
          "Automatic browser cookie extraction is blocked on Windows (Chrome v127+ App-Bound Encryption). Switch to Import via Copy as cURL below.",
        );
      }
      throw new AntigravitlyError(
        "BROWSER_COOKIE_BLOCKED",
        `Automatic cookie extraction is not supported for ${browser}. Switch to Import via Copy as cURL below.`,
      );
    }

    const { cookie } = await deps.extractChromiumGoogleCookies(browser, profileDir);
    let probed = await deps.probeSignedInSlots(cookie, lifetime.signal, { maxSlots: 10 });
    if (probed.length === 0) {
      const rotated = await deps.rotateGoogleCookies(cookie, lifetime.signal).catch(() => null);
      if (rotated?.ok && rotated.changed) {
        probed = await deps.probeSignedInSlots(rotated.cookie, lifetime.signal, { maxSlots: 10 });
      }
    }
    if (probed.length === 0) {
      throw new AntigravitlyError(
        "NO_SIGNED_IN_ACCOUNTS",
        "No active Gemini Web Google accounts were found in this browser profile. Sign in at gemini.google.com in this profile and scan again.",
      );
    }
    return enrichDiscoveredAccounts(probed);
  }

  function pickDefaultModelId(models: HydratedModel[], preferred?: string): string {
    if (preferred && models.some((m) => m.id === preferred)) return preferred;
    return models[0]?.id ?? "auto";
  }

  async function persistSyncedSession(
    sessionPath: string,
    cookie: string,
    state: GemSessionState,
  ): Promise<void> {
    await ensurePrivateDir(sessionPath);
    await writePrivateFileAtomic(join(sessionPath, "cookie.txt"), `${cookie.trim()}\n`);
    await writePrivateFileAtomic(
      join(sessionPath, "session_state.json"),
      `${JSON.stringify(state, null, 2)}\n`,
    );
  }

  async function connectSingleBrowserSelection(input: {
    browser: BrowserId;
    browserName: string;
    profileDir: string;
    profileName: string;
    email: string;
    slot: string;
    label?: string;
    existingAccount?: SavedAccount;
  }): Promise<SavedAccount> {
    const gemBrowser = resolveGemBrowserArg(input.browser);
    if (!gemBrowser) {
      throw new AntigravitlyError(
        process.platform === "win32" ? "APP_BOUND_ENCRYPTION" : "BROWSER_COOKIE_BLOCKED",
        process.platform === "win32"
          ? "Automatic cookie extraction is unavailable on Windows due to App-Bound Encryption. Use Import via Copy as cURL instead."
          : `Automatic cookie extraction is unavailable for ${input.browserName}. Use Import via Copy as cURL instead.`,
      );
    }

    const id = input.existingAccount?.id ?? randomUUID();
    const accountDir = join(accountsRoot, id);
    await ensurePrivateDir(accountDir);

    const newSessionDirName = `session-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const newSessionPath = join(accountDir, newSessionDirName);
    await ensurePrivateDir(newSessionPath);

    let committed = false;
    try {
      const extracted = await deps.extractChromiumGoogleCookies(input.browser, input.profileDir);
      let activeCookie = extracted.cookie;
      const cookieSource = {
        mode: "chrome",
        browser: gemBrowser,
        profile_id: input.profileDir,
        authuser: input.slot,
        refreshed_at: new Date().toISOString(),
      };
      let state: GemSessionState;
      try {
        state = await deps.syncGeminiSessionState({
          cookie: activeCookie,
          slot: input.slot,
          cookieSource,
          signal: lifetime.signal,
        });
      } catch (syncError) {
        if (syncError instanceof AntigravitlyError && syncError.code === "SESSION_EXPIRED") {
          const rotated = await deps.rotateGoogleCookies(activeCookie, lifetime.signal).catch(() => null);
          if (rotated?.ok && rotated.changed) {
            activeCookie = rotated.cookie;
            state = await deps.syncGeminiSessionState({
              cookie: activeCookie,
              slot: input.slot,
              cookieSource,
              signal: lifetime.signal,
            });
          } else {
            throw syncError;
          }
        } else {
          throw syncError;
        }
      }

      if (!googleEmailsMatch(state.email, input.email)) {
        throw new AntigravitlyError(
          "EMAIL_MISMATCH",
          `Slot u/${input.slot} resolved to ${state.email} instead of ${input.email}. Re-scan the profile and select the intended account.`,
        );
      }
      if (Number(state.authuser) !== Number(input.slot)) {
        throw new AntigravitlyError(
          "SLOT_MISMATCH",
          `Expected sign-in slot u/${input.slot}, but Google served slot u/${state.authuser}. Re-scan the profile so Antigravitly binds the exact slot.`,
        );
      }

      await persistSyncedSession(newSessionPath, activeCookie, state);
      const hydratedModels = hydrateModelsFromSessionState(state);

      const source: AccountSource = {
        kind: "browser",
        browser: input.browser,
        browserName: input.browserName,
        profileDir: input.profileDir,
        profileName: input.profileName,
        slot: state.authuser,
      };

      const saved: SavedAccount = {
        id,
        label:
          input.label?.trim() ||
          input.existingAccount?.label ||
          defaultAccountLabel(state.email),
        email: state.email,
        source,
        health: "connected",
        defaultModelId: pickDefaultModelId(hydratedModels, input.existingAccount?.defaultModelId),
        availableModels: hydratedModels,
        lastSyncedAt: new Date().toISOString(),
        lastError: null,
        sessionDir: newSessionDirName,
      };

      await writeAccountRecord(saved);
      committed = true;

      if (input.existingAccount?.sessionDir && input.existingAccount.sessionDir !== newSessionDirName) {
        await rm(join(accountDir, input.existingAccount.sessionDir), {
          recursive: true,
          force: true,
        }).catch(() => {});
      }

      usageCache.delete(id);
      return saved;
    } finally {
      if (!committed) {
        await rm(newSessionPath, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  /**
   * Attempts automatic reconnect for a browser-linked account:
   * 1. Bound `(browser, profileDir, slot)` (with RotateCookies retry on SESSION_EXPIRED).
   * 2. Re-probing slots `u/0..u/9` in the bound profile if Google shifted authuser indices.
   * 3. Optionally probing sibling profiles of the same browser (reuses the cached Safe Storage key).
   */
  async function tryReconnectBrowserAccount(
    record: SavedAccount,
    options: { probeSiblingProfiles?: boolean } = {},
  ): Promise<SavedAccount> {
    if (record.source.kind !== "browser") {
      throw new AntigravitlyError(
        "BROWSER_COOKIE_BLOCKED",
        "This account was imported via Copy as cURL.",
      );
    }

    const src = record.source;
    let primaryError: unknown;
    try {
      return await connectSingleBrowserSelection({
        browser: src.browser,
        browserName: src.browserName,
        profileDir: src.profileDir,
        profileName: src.profileName,
        email: record.email,
        slot: src.slot,
        label: record.label,
        existingAccount: record,
      });
    } catch (err) {
      primaryError = err;
    }

    const primaryDiag = toPublicDiagnostic(primaryError, "Could not reconnect this account.");
    if (
      primaryDiag.code === "APP_BOUND_ENCRYPTION" ||
      primaryDiag.code === "BROWSER_COOKIE_BLOCKED"
    ) {
      throw primaryError;
    }

    const probeProfileForEmail = async (profileDir: string, profileName: string) => {
      const { cookie } = await deps.extractChromiumGoogleCookies(src.browser, profileDir);
      let probed = await deps.probeSignedInSlots(cookie, lifetime.signal, { maxSlots: 10 });
      if (probed.length === 0) {
        const rotated = await deps.rotateGoogleCookies(cookie, lifetime.signal).catch(() => null);
        if (rotated?.ok && rotated.changed) {
          probed = await deps.probeSignedInSlots(rotated.cookie, lifetime.signal, { maxSlots: 10 });
        }
      }
      const matchedSlot = probed.find((entry) => googleEmailsMatch(entry.email, record.email));
      if (!matchedSlot) return null;
      return connectSingleBrowserSelection({
        browser: src.browser,
        browserName: src.browserName,
        profileDir,
        profileName,
        email: record.email,
        slot: matchedSlot.slot,
        label: record.label,
        existingAccount: record,
      });
    };

    try {
      const sameProfileMatch = await probeProfileForEmail(src.profileDir, src.profileName);
      if (sameProfileMatch) return sameProfileMatch;
    } catch {
      // Continue to optional sibling profile probe or fall back to browser sign-in.
    }

    if (options.probeSiblingProfiles) {
      const browsers = await deps.discoverInstalledBrowsers().catch(() => []);
      const browserInfo = browsers.find((b) => b.id === src.browser && b.autoExtractSupported);
      for (const sibling of browserInfo?.profiles ?? []) {
        if (sibling.profileDir === src.profileDir) continue;
        try {
          const siblingMatch = await probeProfileForEmail(sibling.profileDir, sibling.profileName);
          if (siblingMatch) return siblingMatch;
        } catch {
          // Keep checking remaining profiles of the same browser.
        }
      }
    }

    throw primaryError;
  }

  /**
   * Rotates Google session cookies and re-syncs WIZ tokens in-place for any account
   * (browser-linked or cURL-imported) without needing to re-read browser SQLite.
   */
  async function tryRotateAndResyncSession(record: SavedAccount): Promise<boolean> {
    if (closing || !record.sessionDir || record.health === "disconnected") return false;
    const sessionPath = join(accountsRoot, record.id, record.sessionDir);
    let cookie = "";
    try {
      cookie = (await readFile(join(sessionPath, "cookie.txt"), "utf8")).trim();
    } catch {
      return false;
    }
    if (!cookie) return false;

    try {
      const rotated = await deps.rotateGoogleCookies(cookie, lifetime.signal);
      if (!rotated.ok) return false;
      const nextCookie = rotated.changed ? rotated.cookie : cookie;
      const state = await deps.syncGeminiSessionState({
        cookie: nextCookie,
        slot: record.source.slot,
        ...(record.source.kind === "browser"
          ? {
              cookieSource: {
                mode: "chrome",
                browser: resolveGemBrowserArg(record.source.browser) ?? record.source.browser,
                profile_id: record.source.profileDir,
                authuser: record.source.slot,
                refreshed_at: new Date().toISOString(),
              },
            }
          : {}),
        signal: lifetime.signal,
      });
      await persistSyncedSession(sessionPath, nextCookie, state);
      const hydratedModels = hydrateModelsFromSessionState(state);
      await writeAccountRecord({
        ...record,
        health: "connected",
        availableModels: hydratedModels,
        defaultModelId: pickDefaultModelId(hydratedModels, record.defaultModelId),
        lastSyncedAt: new Date().toISOString(),
        lastError: null,
      });
      usageCache.delete(record.id);
      notifyChange();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Silently refreshes a persistent isolated-profile Gemini account using headless Chromium CDP
   * so Google's native CheckCookie / DBSC / LSID rotation renews expired short-lived cookies.
   */
  async function tryReconnectPersistentAccount(record: SavedAccount): Promise<SavedAccount> {
    if (record.source.kind !== "persistent") {
      throw new AntigravitlyError(
        "BROWSER_COOKIE_BLOCKED",
        "This account does not use an isolated persistent Gemini profile.",
      );
    }

    const profileDir = geminiProfileDirForAccount(record.id);
    if (hasActiveLoginForProfile(profileDir)) {
      throw new AntigravitlyError(
        "ACCOUNT_BUSY",
        "Interactive Gemini sign-in is currently open for this account.",
      );
    }

    const refreshed = await deps.refreshPersistentProfileCookies({
      userDataDir: profileDir,
      preferredBrowser: record.source.browser,
      signal: lifetime.signal,
    });

    if (!googleEmailsMatch(refreshed.email, record.email)) {
      throw new AntigravitlyError(
        "EMAIL_MISMATCH",
        `Persistent profile is signed in as ${refreshed.email} instead of ${record.email}. Sign out Gemini and connect ${record.email} again.`,
      );
    }

    const cookieSource = {
      mode: "persistent",
      browser: record.source.browser,
      profile_id: "gemini-profile",
      authuser: refreshed.slot,
      refreshed_at: new Date().toISOString(),
    };
    const state = await deps.syncGeminiSessionState({
      cookie: refreshed.cookie,
      slot: refreshed.slot,
      cookieSource,
      signal: lifetime.signal,
    });

    const accountDir = join(accountsRoot, record.id);
    await ensurePrivateDir(accountDir);
    const newSessionDirName = `session-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const newSessionPath = join(accountDir, newSessionDirName);
    await ensurePrivateDir(newSessionPath);

    let committed = false;
    try {
      await persistSyncedSession(newSessionPath, refreshed.cookie, state);
      const hydratedModels = hydrateModelsFromSessionState(state);
      const updated: SavedAccount = {
        ...record,
        source: {
          kind: "persistent",
          browser: record.source.browser,
          browserName: record.source.browserName,
          slot: state.authuser || refreshed.slot || "0",
        },
        health: "connected",
        availableModels: hydratedModels,
        defaultModelId: pickDefaultModelId(hydratedModels, record.defaultModelId),
        lastSyncedAt: new Date().toISOString(),
        lastError: null,
        sessionDir: newSessionDirName,
      };
      await writeAccountRecord(updated);
      committed = true;

      if (record.sessionDir && record.sessionDir !== newSessionDirName) {
        await rm(join(accountDir, record.sessionDir), { recursive: true, force: true }).catch(
          () => {},
        );
      }
      usageCache.delete(record.id);
      return updated;
    } finally {
      if (!committed) {
        await rm(newSessionPath, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  /**
   * Silently re-extracts fresh cookies for an expired browser-linked (~30ms SQLite WAL read)
   * or persistent isolated-profile (~2s headless CDP refresh) account.
   */
  async function autoRecoverBrowserAccount(
    id: string,
    options: { bypassCooldown?: boolean } = {},
  ): Promise<boolean> {
    if (closing) return false;
    const existing = autoRecoverInFlight.get(id);
    if (existing) return existing;
    if (busyAccounts.has(id)) return false;

    const lastAt = autoRecoverLastAttempt.get(id) ?? 0;
    if (!options.bypassCooldown && Date.now() - lastAt < AUTO_RECOVER_COOLDOWN_MS) return false;
    autoRecoverLastAttempt.set(id, Date.now());

    const job = (async () => {
      let record: SavedAccount;
      try {
        record = await readAccountRecord(id);
      } catch {
        return false;
      }
      if (
        (record.source.kind !== "browser" && record.source.kind !== "persistent") ||
        record.health === "disconnected"
      ) {
        return false;
      }
      busyAccounts.add(id);
      activities.set(id, { status: "running", action: "reconnect" });
      try {
        if (record.source.kind === "persistent") {
          await tryReconnectPersistentAccount(record);
        } else {
          await tryReconnectBrowserAccount(record, { probeSiblingProfiles: false });
        }
        notifyChange();
        return true;
      } catch {
        return false;
      } finally {
        activities.delete(id);
        busyAccounts.delete(id);
      }
    })().finally(() => {
      autoRecoverInFlight.delete(id);
    });

    autoRecoverInFlight.set(id, job);
    return job;
  }

  async function reconnectExpiredBrowserAccounts(): Promise<number> {
    if (closing) return 0;
    if (bulkRecoverInFlight) return bulkRecoverInFlight;

    bulkRecoverInFlight = (async () => {
      const records = await readAllRecords();
      const candidates = records.filter(
        (r) =>
          (r.source.kind === "browser" || r.source.kind === "persistent") &&
          (r.health === "expired" || r.health === "error"),
      );
      let recovered = 0;
      for (const rec of candidates) {
        if (closing) break;
        autoRecoverLastAttempt.delete(rec.id);
        if (await autoRecoverBrowserAccount(rec.id)) {
          recovered += 1;
        }
      }
      return recovered;
    })().finally(() => {
      bulkRecoverInFlight = null;
    });

    return bulkRecoverInFlight;
  }

  async function runCookieKeepalivePass(): Promise<void> {
    if (closing) return;
    const now = Date.now();
    const wokeFromSleep = now - lastKeepaliveTickAt > WAKE_GAP_THRESHOLD_MS;
    lastKeepaliveTickAt = now;

    const shouldRotateNonPersistent =
      wokeFromSleep || now - lastRotatePassAt >= NON_PERSISTENT_ROTATE_INTERVAL_MS;
    if (!wokeFromSleep && !shouldRotateNonPersistent) return;
    if (shouldRotateNonPersistent) lastRotatePassAt = now;

    const records = await readAllRecords();
    let anyUpdated = false;
    for (const record of records) {
      if (closing || !record.sessionDir || record.health === "disconnected") continue;
      if (busyAccounts.has(record.id)) continue;

      if (record.source.kind === "persistent") {
        // Persistent accounts avoid rapid bare-Node RotateCookies polling; after host sleep/wake
        // verify lightweight WIZ state and trigger ~2s headless refresh only if actually expired.
        if (!wokeFromSleep && record.health === "connected") continue;
        const cookiePath = join(accountsRoot, record.id, record.sessionDir, "cookie.txt");
        let cookie = "";
        try {
          cookie = (await readFile(cookiePath, "utf8")).trim();
        } catch {
          cookie = "";
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        try {
          if (cookie) {
            await deps.syncGeminiSessionState({
              cookie,
              slot: record.source.slot,
              signal: controller.signal,
            });
          } else {
            throw new AntigravitlyError("SESSION_EXPIRED", "Empty cookie");
          }
        } catch (err) {
          if (err instanceof AntigravitlyError && err.code === "SESSION_EXPIRED") {
            if (await autoRecoverBrowserAccount(record.id, { bypassCooldown: true })) {
              anyUpdated = true;
            }
          }
        } finally {
          clearTimeout(timer);
        }
        continue;
      }

      if (record.health !== "connected" || !shouldRotateNonPersistent) continue;
      const cookiePath = join(accountsRoot, record.id, record.sessionDir, "cookie.txt");
      let cookie = "";
      try {
        cookie = (await readFile(cookiePath, "utf8")).trim();
      } catch {
        continue;
      }
      if (!cookie) continue;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        const rotated = await deps.rotateGoogleCookies(cookie, controller.signal);
        if (rotated.ok && rotated.changed) {
          await writePrivateFileAtomic(cookiePath, `${rotated.cookie}\n`);
          anyUpdated = true;
        } else if (!rotated.ok && (rotated.status === 401 || rotated.status === 403)) {
          if (record.source.kind === "browser") {
            await autoRecoverBrowserAccount(record.id);
          }
        }
      } catch {
        // Ignore transient network errors during background keepalive.
      } finally {
        clearTimeout(timer);
      }
    }
    if (anyUpdated) {
      notifyChange();
    }
  }

  const keepaliveTimer = setInterval(() => {
    void runCookieKeepalivePass().catch(() => {});
  }, COOKIE_KEEPALIVE_INTERVAL_MS);
  (keepaliveTimer as unknown as { unref?: () => void }).unref?.();

  async function loadAccountCredentialsById(
    accountId?: string | null,
    options: { strict?: boolean } = {},
  ): Promise<{
    accountId: string;
    label: string;
    email: string;
    slot: string;
    cookie: string;
    state: GemSessionState;
  } | null> {
    const records = await readAllRecords();
    const defaultId = await resolveEffectiveDefaultAccountId(records);
    const wanted = accountId?.trim() || (options.strict ? "" : defaultId);
    const target = options.strict
      ? wanted
        ? records.find((r) => r.id === wanted && Boolean(r.sessionDir) && r.health === "connected")
        : undefined
      : (wanted
          ? records.find((r) => r.id === wanted && Boolean(r.sessionDir) && r.health === "connected")
          : undefined) ??
        records.find((r) => Boolean(r.sessionDir) && r.health === "connected");
    if (!target || !target.sessionDir) return null;

    const sessionDir = join(accountsRoot, target.id, target.sessionDir);
    try {
      const [cookieRaw, stateRaw] = await Promise.all([
        readFile(join(sessionDir, "cookie.txt"), "utf8"),
        readFile(join(sessionDir, "session_state.json"), "utf8"),
      ]);
      const cookie = cookieRaw.trim();
      const state = parseDiskGemState(readJsonSafe(stateRaw), target.source.slot);
      if (!cookie || !state) return null;
      return {
        accountId: target.id,
        label: target.label,
        email: target.email,
        slot: target.source.slot,
        cookie,
        state,
      };
    } catch {
      return null;
    }
  }

  function stopPendingLoginTimers(pending: PendingPersistentGeminiLogin): void {
    if (pending.pollTimer) {
      clearInterval(pending.pollTimer);
      pending.pollTimer = null;
    }
    if (pending.timeoutTimer) {
      clearTimeout(pending.timeoutTimer);
      pending.timeoutTimer = null;
    }
  }

  async function commitPersistentProfileSession(params: {
    targetAccountId: string | null;
    expectedEmail: string | null;
    browser: BrowserId;
    browserName: string;
    sourceProfileDir: string;
    isStaging: boolean;
    cookie: string;
    state: GemSessionState;
    label?: string;
  }): Promise<AccountSummary> {
    if (params.expectedEmail && !googleEmailsMatch(params.state.email, params.expectedEmail)) {
      throw new AntigravitlyError(
        "EMAIL_MISMATCH",
        `Signed into Gemini as ${params.state.email}, which does not match ${params.expectedEmail}. Sign in again with ${params.expectedEmail}.`,
      );
    }

    const existingRecords = await readAllRecords();
    const existingAccount = params.targetAccountId
      ? await readAccountRecord(params.targetAccountId)
      : existingRecords.find((record) => googleEmailsMatch(record.email, params.state.email));

    const id = existingAccount?.id ?? randomUUID();
    const accountDir = join(accountsRoot, id);
    await ensurePrivateDir(accountDir);

    const destProfileDir = geminiProfileDirForAccount(id);
    if (params.isStaging && params.sourceProfileDir !== destProfileDir) {
      await ensurePrivateDir(dirname(destProfileDir));
      await rm(destProfileDir, { recursive: true, force: true }).catch(() => {});
      await rename(params.sourceProfileDir, destProfileDir).catch(async () => {
        await cp(params.sourceProfileDir, destProfileDir, { recursive: true });
        await rm(params.sourceProfileDir, { recursive: true, force: true }).catch(() => {});
      });
    }

    const newSessionDirName = `session-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const newSessionPath = join(accountDir, newSessionDirName);
    await ensurePrivateDir(newSessionPath);

    let committed = false;
    try {
      await persistSyncedSession(newSessionPath, params.cookie, params.state);
      const hydratedModels = hydrateModelsFromSessionState(params.state);
      const saved: SavedAccount = {
        id,
        label:
          params.label?.trim() ||
          existingAccount?.label ||
          defaultAccountLabel(params.state.email),
        email: params.state.email.trim().toLowerCase(),
        source: {
          kind: "persistent",
          browser: params.browser,
          browserName: params.browserName,
          slot: params.state.authuser || "0",
        },
        health: "connected",
        defaultModelId: pickDefaultModelId(hydratedModels, existingAccount?.defaultModelId),
        availableModels: hydratedModels,
        lastSyncedAt: new Date().toISOString(),
        lastError: null,
        sessionDir: newSessionDirName,
      };
      await writeAccountRecord(saved);
      committed = true;

      if (existingAccount?.sessionDir && existingAccount.sessionDir !== newSessionDirName) {
        await rm(join(accountDir, existingAccount.sessionDir), {
          recursive: true,
          force: true,
        }).catch(() => {});
      }

      const settings = await settingsStore.read();
      if (!settings.defaultAccountId) {
        await settingsStore.update({ defaultAccountId: saved.id });
      }
      usageCache.delete(id);
      notifyChange();

      const all = await readAllRecords();
      const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
      return toSummary(saved, defaultAccountId);
    } finally {
      if (!committed) {
        await rm(newSessionPath, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async function finalizePendingPersistentLogin(
    pending: PendingPersistentGeminiLogin,
    options: { label?: string; cookie?: string; state?: GemSessionState; closedByUser?: boolean } = {},
  ): Promise<AccountSummary> {
    if (pending.completing) return pending.completing;
    // Mark synchronously before any await so synchronous `close` events from terminateBrowserGracefully
    // never re-enter finalization a second time.
    pending.finalizing = true;

    const job = (async () => {
      stopPendingLoginTimers(pending);
      if (pending.child) {
        const childToClose = pending.child;
        pending.child = null;
        await deps.terminateBrowserGracefully(childToClose, 3000).catch(() => {});
      }

      let cookie = options.cookie ?? "";
      let state = options.state ?? null;
      if (!cookie || !state) {
        const refreshed = await deps.refreshPersistentProfileCookies({
          userDataDir: pending.profileDir,
          preferredBrowser: pending.browser,
          signal: lifetime.signal,
        });
        cookie = refreshed.cookie;
        state = await deps.syncGeminiSessionState({
          cookie,
          slot: refreshed.slot,
          cookieSource: {
            mode: "persistent",
            browser: pending.browser,
            profile_id: "gemini-profile",
            authuser: refreshed.slot,
            refreshed_at: new Date().toISOString(),
          },
          signal: lifetime.signal,
        });
      }

      const summary = await commitPersistentProfileSession({
        targetAccountId: pending.targetAccountId,
        expectedEmail: pending.expectedEmail,
        browser: pending.browser,
        browserName: pending.browserName,
        sourceProfileDir: pending.profileDir,
        isStaging: pending.isStaging,
        cookie,
        state,
        label: options.label ?? pending.preferredLabel,
      });

      pending.status = "connected";
      pending.account = summary;
      pending.error = null;
      return summary;
    })()
      .catch(async (err) => {
        const diag = toPublicDiagnostic(
          err,
          "Gemini sign-in did not complete. Click Connect Gemini to try again.",
        );
        if (pending.isStaging) {
          await rm(pending.profileDir, { recursive: true, force: true }).catch(() => {});
        }
        if (options.closedByUser && diag.code === "SESSION_EXPIRED") {
          pending.status = "canceled";
          pending.error = null;
        } else {
          pending.status = "error";
          pending.error = diag.message;
        }
        throw err;
      })
      .finally(() => {
        pending.completing = null;
        pending.finalizing = false;
      });

    pending.completing = job;
    return job;
  }

  return {
    onChange(listener: () => void) {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },

    async list(): Promise<{ accounts: AccountSummary[]; defaultAccountId: string | null }> {
      const records = await readAllRecords();
      const defaultAccountId = await resolveEffectiveDefaultAccountId(records);
      return {
        accounts: records.map((record) => toSummary(record, defaultAccountId)),
        defaultAccountId,
      };
    },

    async getAccountCredentials(
      accountId?: string | null,
      options?: { strict?: boolean },
    ) {
      return loadAccountCredentialsById(accountId, options);
    },

    async getAccountSessionPaths(accountId: string): Promise<{
      accountId: string;
      label: string;
      email: string;
      slot: string;
      cookiePath: string;
      statePath: string;
    } | null> {
      let record: SavedAccount;
      try {
        record = await readAccountRecord(accountId);
      } catch {
        return null;
      }
      if (!record.sessionDir || record.health !== "connected") return null;
      const sessionDir = join(accountsRoot, record.id, record.sessionDir);
      const cookiePath = join(sessionDir, "cookie.txt");
      const statePath = join(sessionDir, "session_state.json");
      try {
        await access(cookiePath, constants.R_OK);
        await access(statePath, constants.R_OK);
      } catch {
        return null;
      }
      return {
        accountId: record.id,
        label: record.label,
        email: record.email,
        slot: record.source.slot,
        cookiePath,
        statePath,
      };
    },

    async getActiveAccountSessionPaths() {
      const records = await readAllRecords();
      const defaultId = await resolveEffectiveDefaultAccountId(records);
      const target =
        records.find((r) => r.id === defaultId && Boolean(r.sessionDir) && r.health === "connected") ??
        records.find((r) => Boolean(r.sessionDir) && r.health === "connected");
      if (!target) return null;
      return this.getAccountSessionPaths(target.id);
    },

    getProfileScan(browser: BrowserId, profileDir: string): ProfileScanState {
      return profileScans.get(scanKey(browser, profileDir)) ?? { status: "idle" };
    },

    scanBrowserProfile(browser: BrowserId, profileDir: string): { accepted: true } {
      const key = scanKey(browser, profileDir);
      if (profileScans.get(key)?.status === "running") {
        return { accepted: true };
      }
      if (closing) {
        throw new AntigravitlyError("ACCOUNT_BUSY", "Plugin is shutting down.");
      }
      profileScans.set(key, { status: "running", browser, profileDir });
      const job = performBrowserProfileScan(browser, profileDir)
        .then((accounts) => {
          profileScans.set(key, {
            status: "ready",
            browser,
            profileDir,
            accounts,
            scannedAt: new Date().toISOString(),
          });
        })
        .catch((error: unknown) => {
          const diag = toPublicDiagnostic(
            error,
            "Could not scan signed-in Google accounts for this browser profile.",
          );
          profileScans.set(key, {
            status: "error",
            browser,
            profileDir,
            code: diag.code,
            message: diag.message,
          });
        })
        .finally(() => {
          activeScanJobs.delete(key);
        });
      activeScanJobs.set(key, job);
      return { accepted: true };
    },

    async connectBrowserAccounts(input: {
      browser: BrowserId;
      browserName: string;
      profileDir: string;
      profileName: string;
      selections: Array<{ email: string; slot: string; label?: string }>;
    }): Promise<AccountSummary[]> {
      if (closing) {
        throw new AntigravitlyError("ACCOUNT_BUSY", "Plugin is shutting down.");
      }

      const existingRecords = await readAllRecords();
      const connectedRecords: SavedAccount[] = [];

      for (const selection of input.selections) {
        const existingMatch = existingRecords.find((record) =>
          googleEmailsMatch(record.email, selection.email),
        );
        const saved = await connectSingleBrowserSelection({
          browser: input.browser,
          browserName: input.browserName,
          profileDir: input.profileDir,
          profileName: input.profileName,
          email: selection.email,
          slot: selection.slot,
          label: selection.label,
          existingAccount: existingMatch,
        });
        connectedRecords.push(saved);
      }

      const settings = await settingsStore.read();
      if (!settings.defaultAccountId && connectedRecords[0]) {
        await settingsStore.update({ defaultAccountId: connectedRecords[0].id });
      }

      notifyChange();
      const all = await readAllRecords();
      const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
      return connectedRecords.map((record) => toSummary(record, defaultAccountId));
    },

    async inspectCurl(rawInput: string): Promise<CurlInspectResult> {
      const detectedSlot = extractAuthuserFromRawInput(rawInput);
      const cookie = extractCookieHeaderFromRawInput(rawInput);
      if (!cookie || !checkCookieHealth(cookie).signingOk) {
        throw new AntigravitlyError(
          "INVALID_CURL_OR_COOKIE",
          "Could not extract Google session cookies (__Secure-1PSID / SAPISID) from the pasted text. Copy a gemini.google.com request as cURL from DevTools and try again.",
        );
      }

      const probed = await deps.probeSignedInSlots(cookie, lifetime.signal, {
        maxSlots: 10,
        preferredSlot: detectedSlot,
      });
      if (probed.length === 0) {
        throw new AntigravitlyError(
          "NO_SIGNED_IN_ACCOUNTS",
          "The pasted cookies are valid in format, but no signed-in Gemini Web account responded. Refresh gemini.google.com while signed in and copy a fresh cURL request.",
        );
      }

      const accounts = await enrichDiscoveredAccounts(probed);
      return { detectedSlot, accounts };
    },

    async importCurlAccount(input: {
      rawInput: string;
      slot: string;
      email: string;
      label?: string;
      replaceAccountId?: string;
    }): Promise<AccountSummary> {
      if (closing) {
        throw new AntigravitlyError("ACCOUNT_BUSY", "Plugin is shutting down.");
      }

      const cookie = extractCookieHeaderFromRawInput(input.rawInput);
      if (!cookie || !checkCookieHealth(cookie).signingOk) {
        throw new AntigravitlyError(
          "INVALID_CURL_OR_COOKIE",
          "Could not parse Google cookies from the pasted cURL or cookie header.",
        );
      }

      const existingRecords = await readAllRecords();
      const existingAccount = input.replaceAccountId
        ? await readAccountRecord(input.replaceAccountId)
        : existingRecords.find((record) => googleEmailsMatch(record.email, input.email));

      const id = existingAccount?.id ?? randomUUID();
      if (busyAccounts.has(id)) {
        throw new AntigravitlyError("ACCOUNT_BUSY", "An operation is already running for this account.");
      }

      busyAccounts.add(id);
      activities.set(id, { status: "running", action: "import" });

      const accountDir = join(accountsRoot, id);
      await ensurePrivateDir(accountDir);
      const newSessionDirName = `session-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const newSessionPath = join(accountDir, newSessionDirName);
      await ensurePrivateDir(newSessionPath);

      let committed = false;
      try {
        const state = await deps.syncGeminiSessionState({
          cookie,
          slot: input.slot,
          signal: lifetime.signal,
        });

        if (!googleEmailsMatch(state.email, input.email)) {
          throw new AntigravitlyError(
            "EMAIL_MISMATCH",
            `Slot u/${input.slot} resolved to ${state.email} instead of ${input.email}.`,
          );
        }

        await persistSyncedSession(newSessionPath, cookie, state);
        const hydratedModels = hydrateModelsFromSessionState(state);

        const saved: SavedAccount = {
          id,
          label:
            input.label?.trim() ||
            existingAccount?.label ||
            defaultAccountLabel(state.email),
          email: state.email,
          source: { kind: "curl", slot: state.authuser },
          health: "connected",
          defaultModelId: pickDefaultModelId(hydratedModels, existingAccount?.defaultModelId),
          availableModels: hydratedModels,
          lastSyncedAt: new Date().toISOString(),
          lastError: null,
          sessionDir: newSessionDirName,
        };

        await writeAccountRecord(saved);
        committed = true;

        if (existingAccount?.sessionDir && existingAccount.sessionDir !== newSessionDirName) {
          await rm(join(accountDir, existingAccount.sessionDir), {
            recursive: true,
            force: true,
          }).catch(() => {});
        }

        const settings = await settingsStore.read();
        if (!settings.defaultAccountId) {
          await settingsStore.update({ defaultAccountId: saved.id });
        }

        usageCache.delete(id);
        notifyChange();

        const all = await readAllRecords();
        const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
        return toSummary(saved, defaultAccountId);
      } finally {
        activities.delete(id);
        busyAccounts.delete(id);
        if (!committed) {
          await rm(newSessionPath, { recursive: true, force: true }).catch(() => {});
        }
      }
    },

    async refresh(id: string): Promise<AccountSummary> {
      if (busyAccounts.has(id) || activeTurns.has(id)) {
        throw new AntigravitlyError("ACCOUNT_BUSY", "This account already has an operation in progress.");
      }

      const record = await readAccountRecord(id);
      if (!record.sessionDir) {
        throw new AntigravitlyError(
          "SESSION_EXPIRED",
          "This account is disconnected. Click Reconnect to restore it.",
        );
      }

      const sessionPath = join(accountsRoot, id, record.sessionDir);
      busyAccounts.add(id);
      activities.set(id, { status: "running", action: "refresh" });
      try {
        const cookie = (await readFile(join(sessionPath, "cookie.txt"), "utf8")).trim();
        const state = await deps.syncGeminiSessionState({
          cookie,
          slot: record.source.slot,
          ...(record.source.kind === "browser"
            ? {
                cookieSource: {
                  mode: "chrome",
                  browser: resolveGemBrowserArg(record.source.browser) ?? record.source.browser,
                  profile_id: record.source.profileDir,
                  authuser: record.source.slot,
                  refreshed_at: new Date().toISOString(),
                },
              }
            : {}),
          signal: lifetime.signal,
        });

        await persistSyncedSession(sessionPath, cookie, state);
        const hydratedModels = hydrateModelsFromSessionState(state);

        const updated: SavedAccount = {
          ...record,
          health: "connected",
          availableModels: hydratedModels,
          defaultModelId: pickDefaultModelId(hydratedModels, record.defaultModelId),
          lastSyncedAt: new Date().toISOString(),
          lastError: null,
        };
        await writeAccountRecord(updated);
        usageCache.delete(id);
        notifyChange();

        const all = await readAllRecords();
        const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
        return toSummary(updated, defaultAccountId);
      } catch (error) {
        const diag = toPublicDiagnostic(error, "Could not refresh this Gemini Web session.");
        await writeAccountRecord({
          ...record,
          health: diag.code === "SESSION_EXPIRED" ? "expired" : "error",
          lastError: diag,
        }).catch(() => {});
        notifyChange();
        throw error;
      } finally {
        activities.delete(id);
        busyAccounts.delete(id);
      }
    },

    async reconnect(
      id: string,
      options: { checkOnly?: boolean } = {},
    ): Promise<ReconnectAccountResult> {
      const checkOnly = options.checkOnly === true;
      const record = await readAccountRecord(id);
      const loginUrl = buildGeminiBrowserLoginUrl(record.email);

      if (busyAccounts.has(id) || activeTurns.has(id)) {
        if (checkOnly) {
          const all = await readAllRecords();
          const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
          const connected = Boolean(record.sessionDir) && record.health === "connected";
          return {
            account: toSummary(record, defaultAccountId),
            reconnected: connected,
            needsBrowserLogin: !connected,
            loginUrl: connected ? null : loginUrl,
            launchedBrowser: false,
            reason: connected ? null : (record.lastError?.message ?? "Account is busy."),
          };
        }
        throw new AntigravitlyError(
          "ACCOUNT_BUSY",
          "Wait for active turns on this account to finish before reconnecting.",
        );
      }

      if (record.source.kind === "persistent") {
        // Fast path: try lightweight HTTP rotation/sync first; then silent ~2s headless CDP refresh.
        if (record.sessionDir && (await tryRotateAndResyncSession(record))) {
          const freshRecord = await readAccountRecord(id);
          const all = await readAllRecords();
          const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
          return {
            account: toSummary(freshRecord, defaultAccountId),
            reconnected: true,
            needsBrowserLogin: false,
            loginUrl: null,
            launchedBrowser: false,
            reason: null,
          };
        }

        busyAccounts.add(id);
        if (!checkOnly) {
          activities.set(id, { status: "running", action: "reconnect" });
        }
        try {
          const updated = await tryReconnectPersistentAccount(record);
          notifyChange();
          const all = await readAllRecords();
          const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
          return {
            account: toSummary(updated, defaultAccountId),
            reconnected: true,
            needsBrowserLogin: false,
            loginUrl: null,
            launchedBrowser: false,
            reason: null,
          };
        } catch (error) {
          const diag = toPublicDiagnostic(
            error,
            "Persistent Gemini session requires interactive sign-in. Click Connect Gemini to sign in again.",
          );
          const nextHealth: SavedAccount["health"] =
            diag.code === "SESSION_EXPIRED" || diag.code === "EMAIL_MISMATCH"
              ? "expired"
              : "error";
          const updatedRecord: SavedAccount = {
            ...record,
            health: nextHealth,
            lastError: diag,
          };
          await writeAccountRecord(updatedRecord).catch(() => {});
          notifyChange();
          const all = await readAllRecords();
          const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
          return {
            account: toSummary(updatedRecord, defaultAccountId),
            reconnected: false,
            needsBrowserLogin: true,
            browserAutoExtractSupported: true,
            loginUrl,
            launchedBrowser: false,
            reason: diag.message,
          };
        } finally {
          activities.delete(id);
          busyAccounts.delete(id);
        }
      }

      const browserCanAutoExtract =
        record.source.kind === "browser" && resolveGemBrowserArg(record.source.browser) !== null;

      if (record.source.kind !== "browser" || !browserCanAutoExtract) {
        // For cURL accounts OR browser accounts copied onto a host without Chromium cookie
        // extraction (e.g. Android / Windows), rotate & resync saved cookies first.
        if (record.sessionDir) {
          const sessionPath = join(accountsRoot, id, record.sessionDir);
          busyAccounts.add(id);
          if (!checkOnly) {
            activities.set(id, { status: "running", action: "reconnect" });
          }
          try {
            let cookie = (await readFile(join(sessionPath, "cookie.txt"), "utf8")).trim();
            let state: GemSessionState;
            try {
              state = await deps.syncGeminiSessionState({
                cookie,
                slot: record.source.slot,
                signal: lifetime.signal,
              });
            } catch (syncError) {
              if (syncError instanceof AntigravitlyError && syncError.code === "SESSION_EXPIRED") {
                const rotated = await deps.rotateGoogleCookies(cookie, lifetime.signal).catch(() => null);
                if (rotated?.ok && rotated.changed) {
                  cookie = rotated.cookie;
                  state = await deps.syncGeminiSessionState({
                    cookie,
                    slot: record.source.slot,
                    signal: lifetime.signal,
                  });
                } else {
                  throw syncError;
                }
              } else {
                throw syncError;
              }
            }
            await persistSyncedSession(sessionPath, cookie, state);
            const hydratedModels = hydrateModelsFromSessionState(state);
            const updated: SavedAccount = {
              ...record,
              source:
                record.source.kind === "browser" && !browserCanAutoExtract
                  ? { kind: "curl", slot: state.authuser }
                  : record.source,
              health: "connected",
              availableModels: hydratedModels,
              defaultModelId: pickDefaultModelId(hydratedModels, record.defaultModelId),
              lastSyncedAt: new Date().toISOString(),
              lastError: null,
            };
            await writeAccountRecord(updated);
            usageCache.delete(id);
            notifyChange();
            const all = await readAllRecords();
            const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
            return {
              account: toSummary(updated, defaultAccountId),
              reconnected: true,
              needsBrowserLogin: false,
              browserAutoExtractSupported: false,
              loginUrl: null,
              launchedBrowser: false,
              reason: null,
            };
          } catch (error) {
            const fallbackMsg =
              record.source.kind === "browser" && !browserCanAutoExtract
                ? "This host cannot extract desktop browser cookies directly. Import fresh sessions from a connected desktop host above, or paste Copy as cURL cookies below."
                : "This account was imported via Copy as cURL. Sign in at gemini.google.com and paste fresh cookies.";
            const diag = toPublicDiagnostic(error, fallbackMsg);
            const nextHealth = diag.code === "SESSION_EXPIRED" ? "expired" : "error";
            const updatedRecord: SavedAccount = {
              ...record,
              health: nextHealth,
              lastError: diag,
            };
            if (
              !checkOnly ||
              record.health !== nextHealth ||
              record.lastError?.code !== diag.code ||
              record.lastError?.message !== diag.message
            ) {
              await writeAccountRecord(updatedRecord).catch(() => {});
              notifyChange();
            }
            const all = await readAllRecords();
            const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
            return {
              account: toSummary(updatedRecord, defaultAccountId),
              reconnected: false,
              needsBrowserLogin: true,
              browserAutoExtractSupported: false,
              loginUrl,
              launchedBrowser: false,
              reason:
                record.source.kind === "browser" && !browserCanAutoExtract
                  ? fallbackMsg
                  : diag.message,
            };
          } finally {
            activities.delete(id);
            busyAccounts.delete(id);
          }
        }

        const all = await readAllRecords();
        const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
        return {
          account: toSummary(record, defaultAccountId),
          reconnected: false,
          needsBrowserLogin: true,
          browserAutoExtractSupported: false,
          loginUrl,
          launchedBrowser: false,
          reason:
            record.source.kind === "browser" && !browserCanAutoExtract
              ? "This host cannot extract desktop browser cookies directly. Import fresh sessions from a connected desktop host above, or paste Copy as cURL cookies below."
              : "This account was imported via Copy as cURL. Sign in at gemini.google.com and paste fresh cookies.",
        };
      }

      busyAccounts.add(id);
      if (!checkOnly) {
        activities.set(id, { status: "running", action: "reconnect" });
      }
      try {
        const updated = await tryReconnectBrowserAccount(record, { probeSiblingProfiles: true });
        notifyChange();
        const all = await readAllRecords();
        const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
        return {
          account: toSummary(updated, defaultAccountId),
          reconnected: true,
          needsBrowserLogin: false,
          loginUrl: null,
          launchedBrowser: false,
          reason: null,
        };
      } catch (error) {
        const diag = toPublicDiagnostic(error, "Could not reconnect this account.");
        const nextHealth: SavedAccount["health"] =
          diag.code === "SESSION_EXPIRED" ||
          diag.code === "NO_SIGNED_IN_ACCOUNTS" ||
          diag.code === "EMAIL_MISMATCH" ||
          diag.code === "SLOT_MISMATCH"
            ? "expired"
            : "error";
        const updatedRecord: SavedAccount = {
          ...record,
          health: nextHealth,
          lastError: diag,
        };
        if (
          !checkOnly ||
          record.health !== nextHealth ||
          record.lastError?.code !== diag.code ||
          record.lastError?.message !== diag.message
        ) {
          await writeAccountRecord(updatedRecord).catch(() => {});
          notifyChange();
        }

        const launchedBrowser = checkOnly
          ? false
          : await deps
              .launchBrowserProfileUrl(record.source.browser, record.source.profileDir, loginUrl)
              .catch(() => false);

        const all = await readAllRecords();
        const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
        return {
          account: toSummary(updatedRecord, defaultAccountId),
          reconnected: false,
          needsBrowserLogin: true,
          loginUrl,
          launchedBrowser,
          reason: diag.message,
        };
      } finally {
        activities.delete(id);
        busyAccounts.delete(id);
      }
    },

    async update(
      id: string,
      patch: { label?: string; defaultModelId?: string },
    ): Promise<AccountSummary> {
      const record = await readAccountRecord(id);
      const nextLabel = patch.label?.trim() || record.label;
      let nextModelId = record.defaultModelId;
      if (patch.defaultModelId) {
        const valid = record.availableModels.some((m) => m.id === patch.defaultModelId);
        if (!valid) {
          throw new AntigravitlyError(
            "UPSTREAM_ERROR",
            "Selected model is not available on this account.",
          );
        }
        nextModelId = patch.defaultModelId;
      }

      const updated: SavedAccount = {
        ...record,
        label: nextLabel,
        defaultModelId: nextModelId,
      };
      await writeAccountRecord(updated);
      notifyChange();

      const all = await readAllRecords();
      const defaultAccountId = await resolveEffectiveDefaultAccountId(all);
      return toSummary(updated, defaultAccountId);
    },

    async setDefault(id: string, minUpdatedAt = 0): Promise<string> {
      await readAccountRecord(id);
      const current = await settingsStore.read();
      const updatedAt = Math.max(
        Date.now(),
        (current.defaultAccountUpdatedAt ?? 0) + 1,
        minUpdatedAt,
      );
      await settingsStore.update({
        defaultAccountId: id,
        defaultAccountUpdatedAt: updatedAt,
      });
      notifyChange();
      return id;
    },

    async disconnect(id: string): Promise<{ accepted: true }> {
      if (busyAccounts.has(id) || activeTurns.has(id) || usageInFlight.has(id)) {
        throw new AntigravitlyError(
          "ACCOUNT_BUSY",
          "Wait for current operations on this account to finish before disconnecting.",
        );
      }
      busyAccounts.add(id);
      try {
        const record = await readAccountRecord(id);
        if (record.sessionDir) {
          await rm(join(accountsRoot, id, record.sessionDir), {
            recursive: true,
            force: true,
          }).catch(() => {});
        }
        // Clear isolated persistent Gemini profile on Sign Out Gemini (leaves agy-home intact).
        await rm(geminiProfileDirForAccount(id), {
          recursive: true,
          force: true,
        }).catch(() => {});
        const { sessionDir: _removed, ...rest } = record;
        await writeAccountRecord({
          ...rest,
          health: "disconnected",
          lastError: null,
        });
        usageCache.delete(id);
        notifyChange();
        return { accepted: true };
      } finally {
        busyAccounts.delete(id);
      }
    },

    async remove(id: string): Promise<{ accepted: true }> {
      if (busyAccounts.has(id) || activeTurns.has(id)) {
        throw new AntigravitlyError(
          "ACCOUNT_BUSY",
          "Wait for active sessions on this account to finish before removing it.",
        );
      }
      busyAccounts.add(id);
      try {
        await rm(join(accountsRoot, id), { recursive: true, force: true });
        usageCache.delete(id);
        const settings = await settingsStore.read();
        if (settings.defaultAccountId === id) {
          const remaining = await readAllRecords();
          await settingsStore.update({
            defaultAccountId: remaining[0]?.id ?? null,
          });
        }
        notifyChange();
        return { accepted: true };
      } finally {
        busyAccounts.delete(id);
      }
    },

    async getUsage(id: string, options: { force?: boolean } = {}): Promise<WebUsageSummary> {
      if (busyAccounts.has(id)) {
        throw new AntigravitlyError("ACCOUNT_BUSY", "This account is currently being updated.");
      }

      if (!options.force) {
        const cached = usageCache.get(id);
        if (cached && cached.expiresAt > Date.now()) {
          return cached.value;
        }
      }

      const existingRequest = usageInFlight.get(id);
      if (existingRequest) return existingRequest;

      const pending = (async () => {
        const record = await readAccountRecord(id);
        if (!record.sessionDir) {
          throw new AntigravitlyError(
            "SESSION_EXPIRED",
            "Connect this account before checking Gemini Web usage.",
          );
        }
        const sessionPath = join(accountsRoot, id, record.sessionDir);
        const cookie = (await readFile(join(sessionPath, "cookie.txt"), "utf8")).trim();
        if (!cookie) {
          throw new AntigravitlyError(
            "SESSION_EXPIRED",
            "Saved session cookie is empty. Click Reconnect on this account.",
          );
        }

        try {
          const usage = await usageReader(cookie, record.email, record.source.slot, lifetime.signal);
          usageCache.set(id, { value: usage, expiresAt: Date.now() + 60_000 });
          if (record.health !== "connected" || record.lastError !== null) {
            await writeAccountRecord({ ...record, health: "connected", lastError: null });
            notifyChange();
          }
          return usage;
        } catch (error) {
          if (error instanceof AntigravitlyError && error.code === "SESSION_EXPIRED") {
            const recovered =
              (await tryRotateAndResyncSession(record)) ||
              ((record.source.kind === "browser" || record.source.kind === "persistent") &&
                (await autoRecoverBrowserAccount(id, { bypassCooldown: true })));
            if (recovered) {
              const refreshed = await readAccountRecord(id);
              if (refreshed.sessionDir) {
                const freshCookie = (
                  await readFile(join(accountsRoot, id, refreshed.sessionDir, "cookie.txt"), "utf8")
                ).trim();
                if (freshCookie) {
                  const retriedUsage = await usageReader(
                    freshCookie,
                    refreshed.email,
                    refreshed.source.slot,
                    lifetime.signal,
                  );
                  usageCache.set(id, { value: retriedUsage, expiresAt: Date.now() + 60_000 });
                  return retriedUsage;
                }
              }
            }
            await writeAccountRecord({
              ...record,
              health: "expired",
              lastError: { code: error.code, message: error.message },
            }).catch(() => {});
            notifyChange();
          }
          throw error;
        }
      })().finally(() => {
        usageInFlight.delete(id);
      });

      usageInFlight.set(id, pending);
      return pending;
    },

    async streamTurn(
      id: string,
      prompt: string,
      parentSignal: AbortSignal,
      options: StreamTurnOptions = {},
      _retriedAfterRecover = false,
    ): Promise<StreamTurnResult> {
      validatePromptText(prompt);
      const inFlightRecovery = autoRecoverInFlight.get(id);
      if (inFlightRecovery) {
        await inFlightRecovery.catch(() => false);
      }
      if (closing || busyAccounts.has(id)) {
        throw new AntigravitlyError(
          "ACCOUNT_BUSY",
          "This account is currently reconnecting or updating. Try again in a moment.",
        );
      }

      const turnController = new AbortController();
      const onParentAbort = () => turnController.abort();
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
      if (parentSignal.aborted) turnController.abort();

      const accountTurnSet = activeTurns.get(id) ?? new Set<AbortController>();
      accountTurnSet.add(turnController);
      activeTurns.set(id, accountTurnSet);

      let shouldRetryAfterRecover = false;
      try {
        let record = await readAccountRecord(id);
        if (
          (!record.sessionDir || record.health !== "connected") &&
          !_retriedAfterRecover &&
          record.health !== "disconnected"
        ) {
          const preRecovered =
            (await tryRotateAndResyncSession(record)) ||
            ((record.source.kind === "browser" || record.source.kind === "persistent") &&
              (await autoRecoverBrowserAccount(id, { bypassCooldown: true })));
          if (preRecovered) {
            record = await readAccountRecord(id);
          }
        }
        if (!record.sessionDir || record.health === "disconnected") {
          throw new AntigravitlyError(
            "SESSION_EXPIRED",
            "This account is disconnected. Open Settings > Plugins > Antigravitly and click Reconnect.",
          );
        }

        const creds = await loadAccountCredentialsById(id, { strict: true });
        if (!creds) {
          throw new AntigravitlyError(
            "SESSION_EXPIRED",
            "Saved session state is missing or expired. Click Reconnect on this account.",
          );
        }

        const selectedModelId = options.modelId ?? record.defaultModelId;
        const hydrated = record.availableModels.find((m) => m.id === selectedModelId);
        const effort = options.effort ?? (await settingsStore.read()).defaultEffort;

        try {
          const result = await deps.streamGemTurn({
            prompt,
            state: creds.state,
            cookie: creds.cookie,
            modelId: hydrated?.modeId ?? hydrated?.alias ?? selectedModelId,
            effort,
            featureMode: options.featureMode ?? "auto",
            autoDelete: true,
            signal: turnController.signal,
            onThought: options.onThought,
            onTextDelta(_delta, accumulated) {
              options.onTextDelta?.(accumulated);
            },
          });

          if (!result.text.trim()) {
            const upstreamMsg = result.errors
              .map((entry) => (typeof entry.message === "string" ? entry.message.trim() : ""))
              .find(Boolean);
            throw new AntigravitlyError(
              "UPSTREAM_ERROR",
              upstreamMsg || "Gemini Web returned an empty response.",
            );
          }

          const nextCursor = conversationCursorSchema.safeParse({
            conversationId: result.conversationId || options.cursor?.conversationId,
            requestId:
              result.requestId && opaqueIdSchema.safeParse(result.requestId).success
                ? result.requestId
                : undefined,
            responseId:
              result.responseId && opaqueIdSchema.safeParse(result.responseId).success
                ? result.responseId
                : undefined,
          });

          return {
            text: result.text.slice(0, 120_000),
            thoughts: result.thoughts.slice(0, 60_000),
            modelDisplay: result.modelDisplay || hydrated?.title || selectedModelId,
            elapsedSeconds: result.elapsedSeconds,
            cursor: nextCursor.success ? nextCursor.data : options.cursor,
          };
        } catch (err) {
          if (
            err instanceof AntigravitlyError &&
            err.code === "SESSION_EXPIRED" &&
            !_retriedAfterRecover
          ) {
            const recovered =
              (await tryRotateAndResyncSession(record)) ||
              ((record.source.kind === "browser" || record.source.kind === "persistent") &&
                (await autoRecoverBrowserAccount(id, { bypassCooldown: true })));
            if (recovered) {
              shouldRetryAfterRecover = true;
            }
          }
          if (!shouldRetryAfterRecover) {
            if (err instanceof AntigravitlyError && err.code === "SESSION_EXPIRED") {
              await writeAccountRecord({
                ...record,
                health: "expired",
                lastError: { code: err.code, message: err.message },
              }).catch(() => {});
              notifyChange();
            }
            throw err;
          }
        }
      } finally {
        parentSignal.removeEventListener("abort", onParentAbort);
        accountTurnSet.delete(turnController);
        if (accountTurnSet.size === 0) activeTurns.delete(id);
      }

      if (shouldRetryAfterRecover) {
        return this.streamTurn(id, prompt, parentSignal, options, true);
      }
      throw new AntigravitlyError("UPSTREAM_ERROR", "Gemini Web turn ended unexpectedly.");
    },

    async listWebConversations(
      id: string,
      options: { limit?: number; timeoutMs?: number } = {},
    ): Promise<GeminiWebConversationEntry[] | null> {
      const creds = await loadAccountCredentialsById(id, { strict: true });
      if (!creds) return null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 6000);
      try {
        let snlm0e = creds.state.snlm0e;
        let bl = creds.state.bl;
        let fSid = creds.state.f_sid;
        if (!snlm0e) {
          const pageInfo = await readGeminiAccountPage(creds.cookie, creds.slot, controller.signal);
          const fresh = parseWizSessionTokens(pageInfo.page);
          snlm0e = fresh.snlm0e;
          bl = bl || fresh.bl;
          fSid = fSid || fresh.fSid;
        }
        if (!snlm0e) return null;
        const res = await listGeminiWebConversations({
          cookie: creds.cookie,
          slot: creds.slot,
          snlm0e,
          bl,
          fSid,
          rpcPrefix: creds.state.rpc_prefix,
          limit: options.limit ?? 15,
          signal: controller.signal,
        });
        return res.ok ? res.conversations : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },

    async deleteWebConversation(id: string, conversationId: string): Promise<boolean> {
      const cleanConvId = conversationId.trim();
      if (!/^c_[0-9a-f]{8,}$/i.test(cleanConvId)) return false;
      const creds = await loadAccountCredentialsById(id, { strict: true });
      if (!creds) return false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        let snlm0e = creds.state.snlm0e;
        let bl = creds.state.bl;
        let fSid = creds.state.f_sid;
        if (!snlm0e) {
          const pageInfo = await readGeminiAccountPage(creds.cookie, creds.slot, controller.signal);
          const fresh = parseWizSessionTokens(pageInfo.page);
          snlm0e = fresh.snlm0e;
          bl = bl || fresh.bl;
          fSid = fSid || fresh.fSid;
        }
        if (!snlm0e) return false;
        return await deleteGeminiWebConversation({
          conversationId: cleanConvId,
          cookie: creds.cookie,
          slot: creds.slot,
          snlm0e,
          bl,
          fSid,
          rpcPrefix: creds.state.rpc_prefix,
          signal: controller.signal,
        });
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    },

    async upsertStandaloneAgyAccount(input: {
      email: string;
      label?: string;
    }): Promise<AccountSummary> {
      const normalizedEmail = input.email.trim().toLowerCase();
      const existingRecords = await readAllRecords();
      const existing = existingRecords.find((r) => googleEmailsMatch(r.email, normalizedEmail));
      if (existing) {
        if (input.label?.trim() && input.label.trim() !== existing.label) {
          const updated = { ...existing, label: input.label.trim() };
          await writeAccountRecord(updated);
          notifyChange();
          const all = await readAllRecords();
          return toSummary(updated, await resolveEffectiveDefaultAccountId(all));
        }
        return toSummary(existing, await resolveEffectiveDefaultAccountId(existingRecords));
      }

      const id = randomUUID();
      const saved: SavedAccount = {
        id,
        label: input.label?.trim() || defaultAccountLabel(normalizedEmail),
        email: normalizedEmail,
        source: { kind: "curl", slot: "0" },
        health: "disconnected",
        defaultModelId: FALLBACK_MODELS[0]!.id,
        availableModels: [...FALLBACK_MODELS],
        lastSyncedAt: null,
        lastError: null,
      };
      await writeAccountRecord(saved);
      const settings = await settingsStore.read();
      if (!settings.defaultAccountId) {
        await settingsStore.update({ defaultAccountId: id });
      }
      notifyChange();
      const all = await readAllRecords();
      return toSummary(saved, await resolveEffectiveDefaultAccountId(all));
    },

    async exportPortableWebData(options: { refreshBeforeExport?: boolean } = {}): Promise<
      Array<{
        record: SavedAccount;
        cookie: string | null;
        sessionStateJson: string | null;
        isDefault: boolean;
      }>
    > {
      let records = await readAllRecords();
      if (options.refreshBeforeExport) {
        // Re-extract fresh cookies from local desktop browsers or persistent profiles so remote
        // hosts receive newly rotated SID/SIDTS cookies ready for immediate use.
        for (const rec of records) {
          if (rec.source.kind === "persistent") {
            await tryReconnectPersistentAccount(rec).catch(() => {});
          } else if (
            rec.source.kind === "browser" &&
            resolveGemBrowserArg(rec.source.browser) !== null
          ) {
            await tryReconnectBrowserAccount(rec, { probeSiblingProfiles: false }).catch(() => {});
          }
        }
        records = await readAllRecords();
      }
      const defaultId = await resolveEffectiveDefaultAccountId(records);
      const out: Array<{
        record: SavedAccount;
        cookie: string | null;
        sessionStateJson: string | null;
        isDefault: boolean;
      }> = [];
      for (const rec of records) {
        let cookie: string | null = null;
        let sessionStateJson: string | null = null;
        if (rec.sessionDir) {
          const dir = join(accountsRoot, rec.id, rec.sessionDir);
          cookie = await readFile(join(dir, "cookie.txt"), "utf8")
            .then((s) => s.trim() || null)
            .catch(() => null);
          sessionStateJson = await readFile(join(dir, "session_state.json"), "utf8")
            .then((s) => s.trim() || null)
            .catch(() => null);
        }
        out.push({ record: rec, cookie, sessionStateJson, isDefault: rec.id === defaultId });
      }
      return out;
    },

    async importPortableAccount(item: {
      id: string;
      label: string;
      email: string;
      slot: string;
      defaultModelId: string;
      availableModels: HydratedModel[];
      cookie: string | null;
      sessionStateJson: string | null;
      isDefault: boolean;
    }): Promise<{ account: SavedAccount; webConnected: boolean }> {
      const existingRecords = await readAllRecords();
      const existing = existingRecords.find(
        (r) => r.id === item.id || googleEmailsMatch(r.email, item.email),
      );
      const id = existing?.id ?? item.id;
      const accountDir = join(accountsRoot, id);
      await ensurePrivateDir(accountDir);

      let nextSessionDir = existing?.sessionDir;
      let nextHealth: SavedAccount["health"] = existing?.health ?? "disconnected";
      let nextModels =
        item.availableModels.length > 0
          ? item.availableModels
          : (existing?.availableModels ?? [...FALLBACK_MODELS]);
      let nextSlot = item.slot;
      let nextSyncedAt = existing?.lastSyncedAt ?? null;
      let nextError = existing?.lastError ?? null;
      let webConnected = false;

      if (item.cookie && checkCookieHealth(item.cookie).signingOk) {
        const newSessionDirName = `session-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const newSessionPath = join(accountDir, newSessionDirName);
        await ensurePrivateDir(newSessionPath);
        try {
          // Prefer live WIZ sync on the target host; fall back to the transferred session_state.json.
          let state: GemSessionState | null = null;
          try {
            state = await deps.syncGeminiSessionState({
              cookie: item.cookie,
              slot: item.slot,
              signal: lifetime.signal,
            });
          } catch {
            if (item.sessionStateJson) {
              state = parseDiskGemState(readJsonSafe(item.sessionStateJson), item.slot);
            }
          }
          if (state) {
            await persistSyncedSession(newSessionPath, item.cookie, state);
            const hydrated = hydrateModelsFromSessionState(state);
            if (hydrated.length > 0) nextModels = hydrated;
            nextSlot = state.authuser || item.slot;
            nextSessionDir = newSessionDirName;
            nextHealth = "connected";
            nextSyncedAt = new Date().toISOString();
            nextError = null;
            webConnected = true;
            if (existing?.sessionDir && existing.sessionDir !== newSessionDirName) {
              await rm(join(accountDir, existing.sessionDir), {
                recursive: true,
                force: true,
              }).catch(() => {});
            }
          } else {
            await rm(newSessionPath, { recursive: true, force: true }).catch(() => {});
          }
        } catch {
          await rm(newSessionPath, { recursive: true, force: true }).catch(() => {});
        }
      }

      const saved: SavedAccount = {
        id,
        label: item.label.trim() || existing?.label || defaultAccountLabel(item.email),
        email: item.email.trim().toLowerCase(),
        // Store as cookie/cURL source so remote/Android hosts rotate cookies directly instead of probing Chrome.
        source: { kind: "curl", slot: nextSlot },
        health: nextHealth,
        defaultModelId: pickDefaultModelId(nextModels, item.defaultModelId || existing?.defaultModelId),
        availableModels: nextModels,
        lastSyncedAt: nextSyncedAt,
        lastError: nextError,
        ...(nextSessionDir ? { sessionDir: nextSessionDir } : {}),
      };

      await writeAccountRecord(saved);
      usageCache.delete(id);
      if (item.isDefault) {
        await settingsStore.update({ defaultAccountId: id });
      } else {
        const settings = await settingsStore.read();
        if (!settings.defaultAccountId && webConnected) {
          await settingsStore.update({ defaultAccountId: id });
        }
      }
      notifyChange();
      return { account: saved, webConnected };
    },

    async startPersistentLogin(
      options: { accountId?: string; label?: string } = {},
    ): Promise<PersistentGeminiLoginStartResult> {
      if (closing) {
        throw new AntigravitlyError("ACCOUNT_BUSY", "Plugin is shutting down.");
      }

      const targetRecord = options.accountId ? await readAccountRecord(options.accountId) : null;
      const preferredBrowser =
        targetRecord && (targetRecord.source.kind === "persistent" || targetRecord.source.kind === "browser")
          ? targetRecord.source.browser
          : null;
      const bin = await deps.resolvePersistentChromiumBinary(preferredBrowser);
      if (!bin) {
        throw new AntigravitlyError(
          "BROWSER_COOKIE_BLOCKED",
          "No Chromium browser (Chrome, Brave, Edge, or Chromium) was found on this host. Use Sync from Host or Import via Copy as cURL instead.",
        );
      }

      // Cancel any existing pending login for the same account so we never race on SingletonLock.
      for (const existing of [...pendingPersistentLogins.values()]) {
        if (
          existing.status === "waiting" &&
          ((targetRecord && existing.targetAccountId === targetRecord.id) ||
            (!targetRecord && existing.isStaging))
        ) {
          await this.cancelPersistentLogin(existing.sessionId);
        }
      }

      const sessionId = randomUUID();
      const isStaging = !targetRecord;
      const profileDir = targetRecord
        ? geminiProfileDirForAccount(targetRecord.id)
        : join(dataRoot, "gemini-login-staging", sessionId);

      // Fast check: if this account already has a valid signed-in isolated profile, reconnect immediately.
      if (targetRecord) {
        const hasExistingProfile = await access(profileDir, constants.R_OK)
          .then(() => true)
          .catch(() => false);
        if (hasExistingProfile) {
          try {
            const refreshed = await deps.refreshPersistentProfileCookies({
              userDataDir: profileDir,
              preferredBrowser: bin.browser,
              timeoutMs: 12_000,
              signal: lifetime.signal,
            });
            if (googleEmailsMatch(refreshed.email, targetRecord.email)) {
              const state = await deps.syncGeminiSessionState({
                cookie: refreshed.cookie,
                slot: refreshed.slot,
                cookieSource: {
                  mode: "persistent",
                  browser: bin.browser,
                  profile_id: "gemini-profile",
                  authuser: refreshed.slot,
                  refreshed_at: new Date().toISOString(),
                },
                signal: lifetime.signal,
              });
              const summary = await commitPersistentProfileSession({
                targetAccountId: targetRecord.id,
                expectedEmail: targetRecord.email,
                browser: bin.browser,
                browserName: bin.browserName,
                sourceProfileDir: profileDir,
                isStaging: false,
                cookie: refreshed.cookie,
                state,
              });
              return {
                sessionId,
                status: "connected",
                browserName: bin.browserName,
                account: summary,
              };
            }
          } catch {
            // Existing profile requires interactive sign-in; fall through to launch login window.
          }
        }
      }

      const child = await deps.launchPersistentLoginWindow({
        executablePath: bin.executablePath,
        userDataDir: profileDir,
        email: targetRecord?.email,
      });

      const pending: PendingPersistentGeminiLogin = {
        sessionId,
        targetAccountId: targetRecord?.id ?? null,
        expectedEmail: targetRecord?.email ?? null,
        preferredLabel: options.label?.trim() || undefined,
        browser: bin.browser,
        browserName: bin.browserName,
        profileDir,
        isStaging,
        child,
        pollTimer: null,
        timeoutTimer: null,
        status: "waiting",
        finalizing: false,
        completing: null,
      };
      pendingPersistentLogins.set(sessionId, pending);

      // On macOS/Linux, silently watch the isolated profile's Cookies WAL every 2s so sign-in
      // completes and auto-closes the login window the moment gemini.google.com loads.
      if (process.platform !== "win32") {
        let pollInFlight = false;
        pending.pollTimer = setInterval(() => {
          if (pollInFlight || pending.status !== "waiting" || pending.completing || closing) return;
          pollInFlight = true;
          void (async () => {
            try {
              const extracted = await deps.extractChromiumCookiesFromUserDataDir(
                bin.browser,
                profileDir,
                "Default",
              );
              const state = await deps.syncGeminiSessionState({
                cookie: extracted.cookie,
                slot: "0",
                cookieSource: {
                  mode: "persistent",
                  browser: bin.browser,
                  profile_id: "gemini-profile",
                  authuser: "0",
                  refreshed_at: new Date().toISOString(),
                },
                signal: lifetime.signal,
              });
              if (pending.expectedEmail && !googleEmailsMatch(state.email, pending.expectedEmail)) {
                return;
              }
              await finalizePendingPersistentLogin(pending, {
                cookie: extracted.cookie,
                state,
              });
            } catch {
              // User has not finished signing in yet; keep polling cleanly.
            } finally {
              pollInFlight = false;
            }
          })();
        }, 2000);
        (pending.pollTimer as unknown as { unref?: () => void }).unref?.();
      }

      // If the user closes the sign-in window manually (standard flow on Windows, or fallback on macOS/Linux),
      // immediately check via ~1.5s headless CDP whether sign-in succeeded before marking canceled.
      child.once("close", () => {
        if (pending.child === child) pending.child = null;
        if (pending.finalizing || pending.status !== "waiting" || pending.completing || closing) return;
        void finalizePendingPersistentLogin(pending, { closedByUser: true }).catch(() => {});
      });

      pending.timeoutTimer = setTimeout(() => {
        if (pending.status === "waiting") {
          void this.cancelPersistentLogin(sessionId);
        }
      }, 15 * 60 * 1000);
      (pending.timeoutTimer as unknown as { unref?: () => void }).unref?.();

      return {
        sessionId,
        status: "waiting",
        browserName: bin.browserName,
      };
    },

    getPersistentLoginStatus(sessionId: string): PersistentGeminiLoginStatusResult {
      const pending = pendingPersistentLogins.get(sessionId);
      if (!pending) {
        return {
          status: "canceled",
          error: null,
        };
      }
      return {
        status: pending.status,
        ...(pending.account ? { account: pending.account } : {}),
        error: pending.error ?? null,
      };
    },

    async completePersistentLogin(sessionId: string, label?: string): Promise<AccountSummary> {
      const pending = pendingPersistentLogins.get(sessionId);
      if (!pending) {
        throw new AntigravitlyError(
          "SESSION_EXPIRED",
          "No active Gemini sign-in window was found. Click Connect Gemini to start again.",
        );
      }
      if (pending.status === "connected" && pending.account) {
        return pending.account;
      }
      return finalizePendingPersistentLogin(pending, { label });
    },

    async cancelPersistentLogin(sessionId: string): Promise<{ accepted: true }> {
      const pending = pendingPersistentLogins.get(sessionId);
      if (!pending) return { accepted: true };
      stopPendingLoginTimers(pending);
      if (pending.status === "waiting") {
        pending.status = "canceled";
      }
      if (pending.child) {
        const childToClose = pending.child;
        pending.child = null;
        await deps.terminateBrowserGracefully(childToClose, 2500).catch(() => {});
      }
      if (pending.isStaging && pending.status !== "connected") {
        await rm(pending.profileDir, { recursive: true, force: true }).catch(() => {});
      }
      pendingPersistentLogins.delete(sessionId);
      return { accepted: true };
    },

    autoRecoverBrowserAccount,
    reconnectExpiredBrowserAccounts,

    async close(): Promise<void> {
      closing = true;
      clearInterval(keepaliveTimer);
      for (const pending of [...pendingPersistentLogins.values()]) {
        stopPendingLoginTimers(pending);
        if (pending.child) {
          void deps.terminateBrowserGracefully(pending.child, 1500).catch(() => {});
          pending.child = null;
        }
        if (pending.isStaging && pending.status !== "connected") {
          void rm(pending.profileDir, { recursive: true, force: true }).catch(() => {});
        }
      }
      pendingPersistentLogins.clear();
      lifetime.abort();
      for (const turnSet of activeTurns.values()) {
        for (const controller of turnSet) {
          controller.abort();
        }
      }
      await Promise.allSettled([...activeScanJobs.values()]);
    },
  };
}

export type AccountManager = ReturnType<typeof createAccountManager>;
