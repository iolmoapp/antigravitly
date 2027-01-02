import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const PROVIDER_ID = "antigravitly" as const;
export const USAGE_SOURCE_ID = "antigravitly-gemini-web" as const;
export const AGY_USAGE_SOURCE_ID = "antigravitly-agy-accounts" as const;

export const accountIdSchema = z.uuid();
export const slotIndexSchema = z.string().regex(/^\d{1,3}$/);

export const EFFORT_OPTIONS = ["low", "medium", "high"] as const;
export const effortSchema = z.enum(EFFORT_OPTIONS);
export type EffortOption = z.output<typeof effortSchema>;

export function normalizeEffortOption(raw: unknown, fallback: EffortOption = "high"): EffortOption {
  if (raw === "low" || raw === "medium" || raw === "high") {
    return raw;
  }
  if (
    raw === "xhigh" ||
    raw === "max" ||
    raw === "extra" ||
    raw === "deep" ||
    raw === "deep-think" ||
    raw === "auto"
  ) {
    return "high";
  }
  return fallback;
}

export const QUOTA_DISPLAY_MODES = ["consumed", "remaining"] as const;
export const quotaDisplayModeSchema = z.enum(QUOTA_DISPLAY_MODES);
export type QuotaDisplayMode = z.output<typeof quotaDisplayModeSchema>;

export const BROWSER_IDS = [
  "chrome",
  "canary",
  "brave",
  "arc",
  "edge",
  "chromium",
  "vivaldi",
] as const;
export const browserIdSchema = z.enum(BROWSER_IDS);
export type BrowserId = z.output<typeof browserIdSchema>;

export const HARNESS_IDS = ["codex", "pi", "opencode"] as const;
export const harnessIdSchema = z.enum(HARNESS_IDS);
export type HarnessId = z.output<typeof harnessIdSchema>;

export const piWireApiSchema = z.enum(["openai-completions", "openai-responses"]);
export type PiWireApi = z.output<typeof piWireApiSchema>;

export const hostPlatformSchema = z.enum(["darwin", "linux", "win32", "other"]);
export type HostPlatform = z.output<typeof hostPlatformSchema>;

export const hydratedModelSchema = z.object({
  id: z.string().min(1),
  modeId: z.string().optional(),
  alias: z.string().optional(),
  title: z.string().min(1),
  description: z.string(),
  category: z.string(),
});
export type HydratedModel = z.output<typeof hydratedModelSchema>;

export const accountSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("persistent"),
    browser: browserIdSchema,
    browserName: z.string().min(1),
    slot: slotIndexSchema,
  }),
  z.object({
    kind: z.literal("browser"),
    browser: browserIdSchema,
    browserName: z.string().min(1),
    profileDir: z.string().min(1),
    profileName: z.string().min(1),
    slot: slotIndexSchema,
  }),
  z.object({
    kind: z.literal("curl"),
    slot: slotIndexSchema,
  }),
]);
export type AccountSource = z.output<typeof accountSourceSchema>;

export const accountHealthSchema = z.enum([
  "connected",
  "expired",
  "error",
  "disconnected",
]);
export type AccountHealth = z.output<typeof accountHealthSchema>;

export const diagnosticErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
});
export type DiagnosticError = z.output<typeof diagnosticErrorSchema>;

export const accountActivitySchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("running"),
    action: z.enum(["connect", "reconnect", "refresh", "import"]),
  }),
  z.object({
    status: z.literal("error"),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type AccountActivity = z.output<typeof accountActivitySchema>;

export const antigravityAccountLinkSchema = z.object({
  mode: z.enum(["system", "isolated", "unlinked"]),
  connected: z.boolean(),
  signedInEmail: z.string().nullable(),
  isActiveForAgy: z.boolean(),
  pendingLoginUrl: z.string().nullable(),
});
export type AntigravityAccountLink = z.output<typeof antigravityAccountLinkSchema>;

export const accountSummarySchema = z.object({
  id: accountIdSchema,
  label: z.string().min(1).max(60),
  email: z.email(),
  source: accountSourceSchema,
  health: accountHealthSchema,
  connected: z.boolean(),
  isDefault: z.boolean(),
  defaultModelId: z.string().min(1),
  availableModels: z.array(hydratedModelSchema),
  lastSyncedAt: z.string().nullable(),
  lastError: diagnosticErrorSchema.nullable(),
  activity: accountActivitySchema.optional(),
  antigravity: antigravityAccountLinkSchema.optional(),
});
export type AccountSummary = z.output<typeof accountSummarySchema>;

export const usageWindowSchema = z.object({
  kind: z.enum(["fiveHours", "weekly"]),
  label: z.string().min(1),
  fractionUsed: z.number().min(0).max(1).nullable(),
  resetsAt: z.iso.datetime().nullable(),
});
export type UsageWindowSummary = z.output<typeof usageWindowSchema>;

export const webUsageSchema = z.object({
  checkedAt: z.iso.datetime(),
  planLabel: z.string().nullable().optional(),
  windows: z.array(usageWindowSchema),
});
export type WebUsageSummary = z.output<typeof webUsageSchema>;

export const antigravityQuotaWindowSchema = z.object({
  id: z.string().min(1),
  group: z.string().min(1),
  label: z.string().min(1),
  shortLabel: z.string().min(1),
  window: z.enum(["5h", "weekly"]),
  fractionRemaining: z.number().min(0).max(1).nullable(),
  fractionUsed: z.number().min(0).max(1).nullable(),
  resetsAt: z.iso.datetime().nullable(),
});
export type AntigravityQuotaWindow = z.output<typeof antigravityQuotaWindowSchema>;

export const antigravityUsageSchema = z.object({
  checkedAt: z.iso.datetime(),
  mode: z.enum(["system", "isolated"]),
  email: z.string().nullable(),
  windows: z.array(antigravityQuotaWindowSchema),
});
export type AntigravityUsageSummary = z.output<typeof antigravityUsageSchema>;

export const agyHealthSchema = z.object({
  available: z.boolean(),
  version: z.string().nullable(),
  resolvedPath: z.string().nullable(),
  systemSignedInEmail: z.string().nullable(),
  autoInstalled: z.boolean().optional(),
  installing: z.boolean().optional(),
  error: z.string().nullable(),
});
export type AgyHealth = z.output<typeof agyHealthSchema>;

export const piHealthSchema = z.object({
  available: z.boolean(),
  version: z.string().nullable(),
  resolvedPath: z.string().nullable(),
  autoInstalled: z.boolean().optional(),
  installing: z.boolean().optional(),
  error: z.string().nullable(),
});
export type PiHealth = z.output<typeof piHealthSchema>;

export const INSTALLABLE_TOOL_IDS = ["gem", "agy", "pi"] as const;
export const installableToolIdSchema = z.enum(INSTALLABLE_TOOL_IDS);
export type InstallableToolId = z.output<typeof installableToolIdSchema>;

export const UPDATABLE_TOOL_IDS = ["agy", "gem", "pi", "opencode", "codex"] as const;
export const updatableToolIdSchema = z.enum(UPDATABLE_TOOL_IDS);
export type UpdatableToolId = z.output<typeof updatableToolIdSchema>;

export const cliToolHealthSchema = z.object({
  available: z.boolean(),
  version: z.string().nullable(),
  resolvedPath: z.string().nullable(),
});
export type CliToolHealth = z.output<typeof cliToolHealthSchema>;

export const toolUpdateResultSchema = z.object({
  tool: updatableToolIdSchema,
  label: z.string(),
  command: z.string(),
  status: z.enum(["updated", "up_to_date", "not_installed", "failed"]),
  previousVersion: z.string().nullable(),
  currentVersion: z.string().nullable(),
  message: z.string(),
});
export type ToolUpdateResult = z.output<typeof toolUpdateResultSchema>;

export interface InstallableCliDescriptor {
  id: InstallableToolId;
  name: string;
  purpose: string;
  sourceUrl: string;
  fallbackSource: string | null;
  targetPathHint: string;
}

export function getInstallableCliCatalog(
  platform: HostPlatform,
): Record<InstallableToolId, InstallableCliDescriptor> {
  const isWin = platform === "win32";
  return {
    gem: {
      id: "gem",
      name: "gem CLI (optional)",
      purpose:
        "Standalone terminal CLI for Gemini Web. Paseo's Gemini provider and local gateway already run via the embedded runtime without installing this CLI.",
      sourceUrl: isWin
        ? "https://raw.githubusercontent.com/iolmoapp/gem/main/install.ps1"
        : "https://raw.githubusercontent.com/iolmoapp/gem/main/install.sh",
      fallbackSource: "Local launcher script for Antigravitly's embedded gateway (if offline)",
      targetPathHint: isWin ? "%USERPROFILE%\\.local\\bin\\gem.cmd" : "~/.local/bin/gem",
    },
    agy: {
      id: "agy",
      name: "Antigravity CLI (agy)",
      purpose: "Required for multi-account Antigravity sign-in and Antigravity quota tracking.",
      sourceUrl: isWin
        ? "https://antigravity.google/cli/install.ps1"
        : "https://antigravity.google/cli/install.sh",
      fallbackSource: null,
      targetPathHint: isWin ? "%USERPROFILE%\\.local\\bin\\agy.exe" : "~/.local/bin/agy",
    },
    pi: {
      id: "pi",
      name: "Pi Coding Agent (pi)",
      purpose: "Optional coding harness engine for running Gemini Web models via Pi.",
      sourceUrl: isWin ? "https://pi.dev/install.ps1" : "https://pi.dev/install.sh",
      fallbackSource: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
      targetPathHint: isWin ? "%APPDATA%\\npm\\pi.cmd" : "~/.local/bin/pi",
    },
  };
}

export const gemHealthSchema = z.object({
  available: z.boolean(),
  embedded: z.boolean(),
  cliInstalled: z.boolean().optional(),
  version: z.string().nullable(),
  resolvedPath: z.string().nullable(),
  source: z.enum(["embedded", "setting", "env", "standard", "path", "missing"]),
  platform: hostPlatformSchema,
  autoInstalled: z.boolean().optional(),
  persistentLoginSupported: z.boolean().optional(),
  persistentBrowserName: z.string().nullable().optional(),
  error: z.string().nullable(),
});
export type GemHealth = z.output<typeof gemHealthSchema>;

export const enabledHarnessesSchema = z.object({
  codex: z.boolean(),
  pi: z.boolean(),
  opencode: z.boolean(),
});
export type EnabledHarnesses = z.output<typeof enabledHarnessesSchema>;

export const pluginSettingsSchema = z.object({
  gemBinaryPath: z.string(),
  defaultAccountId: accountIdSchema.nullable(),
  defaultAccountUpdatedAt: z.number().nonnegative().default(0),
  activeAgyAccountId: accountIdSchema.nullable(),
  activeAgyAccountUpdatedAt: z.number().nonnegative().default(0),
  defaultEffort: effortSchema,
  showThinking: z.boolean(),
  quotaDisplayMode: quotaDisplayModeSchema,
  gatewayAutoStart: z.boolean(),
  gatewayPort: z.number().int().min(1024).max(65535),
  autoResyncHarnesses: z.boolean(),
  enabledHarnesses: enabledHarnessesSchema,
  piWireApi: piWireApiSchema,
});
export type PluginSettings = z.output<typeof pluginSettingsSchema>;

export const browserProfileSchema = z.object({
  browser: browserIdSchema,
  browserName: z.string().min(1),
  profileDir: z.string().min(1),
  profileName: z.string().min(1),
  displayLabel: z.string().min(1),
  hintEmail: z.string().nullable(),
  autoExtractSupported: z.boolean(),
  autoExtractReason: z.string().nullable(),
});
export type BrowserProfileInfo = z.output<typeof browserProfileSchema>;

export const discoveredBrowserSchema = z.object({
  id: browserIdSchema,
  name: z.string().min(1),
  userDataDir: z.string().min(1),
  autoExtractSupported: z.boolean(),
  autoExtractReason: z.string().nullable(),
  profiles: z.array(browserProfileSchema),
});
export type DiscoveredBrowser = z.output<typeof discoveredBrowserSchema>;

export const discoveredSlotAccountSchema = z.object({
  email: z.email(),
  canonicalEmail: z.string().min(1),
  slot: slotIndexSchema,
  alreadyConnectedAccountId: accountIdSchema.nullable(),
});
export type DiscoveredSlotAccount = z.output<typeof discoveredSlotAccountSchema>;

export const profileScanStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("idle") }),
  z.object({
    status: z.literal("running"),
    browser: browserIdSchema,
    profileDir: z.string().min(1),
  }),
  z.object({
    status: z.literal("ready"),
    browser: browserIdSchema,
    profileDir: z.string().min(1),
    accounts: z.array(discoveredSlotAccountSchema),
    scannedAt: z.iso.datetime(),
  }),
  z.object({
    status: z.literal("error"),
    browser: browserIdSchema,
    profileDir: z.string().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
  }),
]);
export type ProfileScanState = z.output<typeof profileScanStateSchema>;

export const curlInspectResultSchema = z.object({
  detectedSlot: slotIndexSchema.nullable(),
  accounts: z.array(discoveredSlotAccountSchema),
});
export type CurlInspectResult = z.output<typeof curlInspectResultSchema>;

export const gatewayModelInfoSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  reasoning: z.boolean(),
});
export type GatewayModelInfo = z.output<typeof gatewayModelInfoSchema>;

export const gatewayStatusSchema = z.object({
  running: z.boolean(),
  managedByPlugin: z.boolean(),
  port: z.number().int(),
  baseUrl: z.string(),
  openaiBaseUrl: z.string(),
  hasApiKey: z.boolean(),
  maskedApiKey: z.string().nullable(),
  apiKeyFilePath: z.string(),
  pid: z.number().int().nullable(),
  uptimeSeconds: z.number().nullable(),
  loggedIn: z.boolean(),
  protocols: z.array(z.string()),
  models: z.array(gatewayModelInfoSchema),
  boundAccountId: accountIdSchema.nullable(),
  boundAccountEmail: z.string().nullable(),
  statelessNotice: z.string(),
});
export type GatewayStatus = z.output<typeof gatewayStatusSchema>;

export const gatewayTestResultSchema = z.object({
  ok: z.boolean(),
  wire: z.enum(["models", "openai-completions", "openai-responses"]),
  latencyMs: z.number().nonnegative(),
  modelsCount: z.number().int().nonnegative(),
  httpStatus: z.number().int().nullable(),
  message: z.string(),
});
export type GatewayTestResult = z.output<typeof gatewayTestResultSchema>;

export const harnessSyncStatusSchema = z.enum([
  "not_installed",
  "ready",
  "synced",
  "out_of_sync",
]);
export type HarnessSyncStatus = z.output<typeof harnessSyncStatusSchema>;

export const harnessStateSchema = z.object({
  id: harnessIdSchema,
  name: z.string().min(1),
  description: z.string().min(1),
  installed: z.boolean(),
  enabled: z.boolean(),
  status: harnessSyncStatusSchema,
  statusDetail: z.string().nullable(),
  configPath: z.string(),
  providerId: z.string().min(1),
  wireApi: z.enum(["openai-completions", "openai-responses"]),
  syncedBaseUrl: z.string().nullable(),
  syncedModels: z.array(z.string()),
  isDefaultProvider: z.boolean(),
  backupPath: z.string().nullable(),
  notes: z.string().nullable(),
});
export type HarnessState = z.output<typeof harnessStateSchema>;

export const harnessActionResultSchema = z.object({
  harness: harnessStateSchema,
  backupPath: z.string().nullable(),
  message: z.string(),
});
export type HarnessActionResult = z.output<typeof harnessActionResultSchema>;

const acceptedSchema = z.object({ accepted: z.literal(true) });

export const envStatusRpc = defineRpc({
  name: "env.status",
  input: z.object({}),
  output: z.object({
    health: gemHealthSchema,
    agyHealth: agyHealthSchema,
    piHealth: piHealthSchema,
    opencodeHealth: cliToolHealthSchema.optional(),
    codexHealth: cliToolHealthSchema.optional(),
    settings: pluginSettingsSchema,
  }),
});

export const ensureDepsRpc = defineRpc({
  name: "env.ensure-deps",
  input: z.object({
    approved: z.literal(true),
    tools: z.array(installableToolIdSchema).min(1).max(3),
  }),
  output: z.object({
    health: gemHealthSchema,
    agyHealth: agyHealthSchema,
    piHealth: piHealthSchema,
    opencodeHealth: cliToolHealthSchema.optional(),
    codexHealth: cliToolHealthSchema.optional(),
    settings: pluginSettingsSchema,
  }),
});

export const updateToolsRpc = defineRpc({
  name: "env.update-tools",
  input: z.object({
    approved: z.literal(true),
    tools: z.array(updatableToolIdSchema).min(1).max(5),
  }),
  output: z.object({
    results: z.array(toolUpdateResultSchema),
    resyncedHarnesses: z.array(harnessIdSchema),
    health: gemHealthSchema,
    agyHealth: agyHealthSchema,
    piHealth: piHealthSchema,
    opencodeHealth: cliToolHealthSchema.optional(),
    codexHealth: cliToolHealthSchema.optional(),
    settings: pluginSettingsSchema,
  }),
});

export const updateSettingsRpc = defineRpc({
  name: "env.update-settings",
  input: z.object({
    gemBinaryPath: z.string().max(1024).optional(),
    defaultAccountId: accountIdSchema.nullable().optional(),
    activeAgyAccountId: accountIdSchema.nullable().optional(),
    defaultEffort: effortSchema.optional(),
    showThinking: z.boolean().optional(),
    quotaDisplayMode: quotaDisplayModeSchema.optional(),
    gatewayAutoStart: z.boolean().optional(),
    gatewayPort: z.number().int().min(1024).max(65535).optional(),
    autoResyncHarnesses: z.boolean().optional(),
    enabledHarnesses: enabledHarnessesSchema.partial().optional(),
    piWireApi: piWireApiSchema.optional(),
  }),
  output: z.object({
    health: gemHealthSchema,
    agyHealth: agyHealthSchema,
    piHealth: piHealthSchema,
    opencodeHealth: cliToolHealthSchema.optional(),
    codexHealth: cliToolHealthSchema.optional(),
    settings: pluginSettingsSchema,
  }),
});

export const listBrowsersRpc = defineRpc({
  name: "browsers.list",
  input: z.object({}),
  output: z.object({
    platform: hostPlatformSchema,
    browsers: z.array(discoveredBrowserSchema),
  }),
});

export const scanBrowserProfileRpc = defineRpc({
  name: "browsers.scan-profile",
  input: z.object({
    browser: browserIdSchema,
    profileDir: z.string().trim().min(1).max(120),
  }),
  output: acceptedSchema,
});

export const getProfileScanRpc = defineRpc({
  name: "browsers.get-scan",
  input: z.object({
    browser: browserIdSchema,
    profileDir: z.string().trim().min(1).max(120),
  }),
  output: profileScanStateSchema,
});

export const listAccountsRpc = defineRpc({
  name: "accounts.list",
  input: z.object({}),
  output: z.object({
    accounts: z.array(accountSummarySchema),
    defaultAccountId: accountIdSchema.nullable(),
    defaultAccountUpdatedAt: z.number().nonnegative().optional(),
    activeAgyAccountId: accountIdSchema.nullable(),
    activeAgyAccountUpdatedAt: z.number().nonnegative().optional(),
  }),
});

export const connectBrowserAccountsRpc = defineRpc({
  name: "accounts.connect-browser",
  input: z.object({
    browser: browserIdSchema,
    browserName: z.string().trim().min(1).max(80),
    profileDir: z.string().trim().min(1).max(120),
    profileName: z.string().trim().min(1).max(120),
    selections: z
      .array(
        z.object({
          email: z.email().max(254),
          slot: slotIndexSchema,
          label: z.string().trim().min(1).max(60).optional(),
        }),
      )
      .min(1)
      .max(10),
  }),
  output: z.object({
    accounts: z.array(accountSummarySchema),
  }),
});

export const inspectCurlRpc = defineRpc({
  name: "accounts.inspect-curl",
  input: z.object({
    rawInput: z.string().trim().min(1).max(200_000),
  }),
  output: curlInspectResultSchema,
});

export const importCurlAccountRpc = defineRpc({
  name: "accounts.import-curl",
  input: z.object({
    rawInput: z.string().trim().min(1).max(200_000),
    slot: slotIndexSchema,
    email: z.email().max(254),
    label: z.string().trim().min(1).max(60).optional(),
    replaceAccountId: accountIdSchema.optional(),
  }),
  output: z.object({
    account: accountSummarySchema,
  }),
});

export const refreshAccountRpc = defineRpc({
  name: "accounts.refresh",
  input: z.object({ id: accountIdSchema }),
  output: z.object({ account: accountSummarySchema }),
});

export const reconnectAccountRpc = defineRpc({
  name: "accounts.reconnect",
  input: z.object({
    id: accountIdSchema,
    checkOnly: z.boolean().optional(),
  }),
  output: z.object({
    account: accountSummarySchema,
    reconnected: z.boolean(),
    needsBrowserLogin: z.boolean(),
    browserAutoExtractSupported: z.boolean().optional(),
    loginUrl: z.string().url().nullable(),
    launchedBrowser: z.boolean(),
    reason: z.string().nullable(),
  }),
});

export const setDefaultAccountRpc = defineRpc({
  name: "accounts.set-default",
  input: z.object({ id: accountIdSchema }),
  output: z.object({
    defaultAccountId: accountIdSchema,
    defaultAccountUpdatedAt: z.number().nonnegative().optional(),
  }),
});

export const updateAccountRpc = defineRpc({
  name: "accounts.update",
  input: z.object({
    id: accountIdSchema,
    label: z.string().trim().min(1).max(60).optional(),
    defaultModelId: z.string().trim().min(1).max(120).optional(),
  }),
  output: z.object({ account: accountSummarySchema }),
});

export const disconnectAccountRpc = defineRpc({
  name: "accounts.disconnect",
  input: z.object({ id: accountIdSchema }),
  output: acceptedSchema,
});

export const removeAccountRpc = defineRpc({
  name: "accounts.remove",
  input: z.object({ id: accountIdSchema }),
  output: acceptedSchema,
});

export const getAccountUsageRpc = defineRpc({
  name: "accounts.usage",
  input: z.object({
    id: accountIdSchema,
    force: z.boolean().optional(),
  }),
  output: webUsageSchema,
});

// Persistent isolated-profile Gemini sign-in RPCs (mirroring Antigravity's one-time sign-in)
export const geminiStartLoginRpc = defineRpc({
  name: "gemini.start-login",
  input: z.object({
    accountId: accountIdSchema.optional(),
    label: z.string().trim().min(1).max(60).optional(),
  }),
  output: z.object({
    sessionId: z.string().min(1),
    status: z.enum(["waiting", "connected"]),
    browserName: z.string().min(1),
    account: accountSummarySchema.optional(),
  }),
});

export const geminiLoginStatusRpc = defineRpc({
  name: "gemini.login-status",
  input: z.object({
    sessionId: z.string().min(1).max(120),
  }),
  output: z.object({
    status: z.enum(["waiting", "connected", "error", "canceled"]),
    account: accountSummarySchema.optional(),
    error: z.string().nullable().optional(),
  }),
});

export const geminiCompleteLoginRpc = defineRpc({
  name: "gemini.complete-login",
  input: z.object({
    sessionId: z.string().min(1).max(120),
    label: z.string().trim().min(1).max(60).optional(),
  }),
  output: z.object({
    account: accountSummarySchema,
  }),
});

export const geminiCancelLoginRpc = defineRpc({
  name: "gemini.cancel-login",
  input: z.object({
    sessionId: z.string().min(1).max(120),
  }),
  output: acceptedSchema,
});

// Antigravity (`agy`) multi-account RPCs (paired with each unified Google account)
export const agyStartLoginRpc = defineRpc({
  name: "agy.start-login",
  input: z.object({ accountId: accountIdSchema }),
  output: z.object({
    authUrl: z.string().url(),
    alreadySignedInEmail: z.string().nullable(),
  }),
});

export const agyCompleteLoginRpc = defineRpc({
  name: "agy.complete-login",
  input: z.object({
    accountId: accountIdSchema,
    codeOrUrl: z.string().trim().min(1).max(4096),
  }),
  output: z.object({
    signedInEmail: z.string(),
    usage: antigravityUsageSchema.nullable(),
  }),
});

export const agyCancelLoginRpc = defineRpc({
  name: "agy.cancel-login",
  input: z.object({ accountId: accountIdSchema }),
  output: acceptedSchema,
});

export const agyStartStandaloneLoginRpc = defineRpc({
  name: "agy.start-standalone-login",
  input: z.object({}),
  output: z.object({
    sessionId: z.string().min(1),
    authUrl: z.string().url(),
  }),
});

export const agyCompleteStandaloneLoginRpc = defineRpc({
  name: "agy.complete-standalone-login",
  input: z.object({
    sessionId: z.string().min(1).max(120),
    codeOrUrl: z.string().trim().min(1).max(4096),
    label: z.string().trim().min(1).max(60).optional(),
  }),
  output: z.object({
    account: accountSummarySchema,
    signedInEmail: z.string(),
    usage: antigravityUsageSchema.nullable(),
  }),
});

export const agyCancelStandaloneLoginRpc = defineRpc({
  name: "agy.cancel-standalone-login",
  input: z.object({ sessionId: z.string().min(1).max(120) }),
  output: acceptedSchema,
});

export const portableAccountSchema = z.object({
  id: accountIdSchema,
  label: z.string().min(1).max(60),
  email: z.email(),
  slot: slotIndexSchema,
  defaultModelId: z.string().min(1),
  availableModels: z.array(hydratedModelSchema),
  cookie: z.string().nullable(),
  sessionStateJson: z.string().nullable(),
  agyOAuthTokenBase64: z.string().nullable(),
  agyOAuthUnifiedBase64: z.string().nullable(),
  agyUnifiedSessionBase64: z.string().nullable(),
  isDefault: z.boolean(),
  isActiveForAgy: z.boolean(),
});
export type PortableAccount = z.output<typeof portableAccountSchema>;

export const hostIdentityRpc = defineRpc({
  name: "host.identity",
  input: z.object({}),
  output: z.object({
    serverId: z.string().min(1),
    hostname: z.string().min(1),
    platform: hostPlatformSchema,
    connectedWebCount: z.number().int().nonnegative(),
    connectedAgyCount: z.number().int().nonnegative(),
    totalAccountCount: z.number().int().nonnegative(),
  }),
});

export const exportPortableAccountsRpc = defineRpc({
  name: "accounts.export-portable",
  input: z.object({
    refreshBeforeExport: z.boolean().optional(),
  }),
  output: z.object({
    sourceHostname: z.string().min(1),
    accounts: z.array(portableAccountSchema),
  }),
});

export const importPortableAccountsRpc = defineRpc({
  name: "accounts.import-portable",
  input: z.object({
    sourceHostname: z.string().min(1).max(120).optional(),
    accounts: z.array(portableAccountSchema).min(1).max(20),
  }),
  output: z.object({
    importedCount: z.number().int().nonnegative(),
    webConnectedCount: z.number().int().nonnegative(),
    agyConnectedCount: z.number().int().nonnegative(),
    accounts: z.array(accountSummarySchema),
  }),
});

export const agyDisconnectRpc = defineRpc({
  name: "agy.disconnect",
  input: z.object({ accountId: accountIdSchema }),
  output: acceptedSchema,
});

export const agyUsageRpc = defineRpc({
  name: "agy.usage",
  input: z.object({
    accountId: accountIdSchema,
    force: z.boolean().optional(),
  }),
  output: antigravityUsageSchema,
});

export const agySetActiveAccountRpc = defineRpc({
  name: "agy.set-active",
  input: z.object({
    accountId: accountIdSchema.nullable(),
  }),
  output: z.object({
    activeAgyAccountId: accountIdSchema.nullable(),
    activeAgyAccountUpdatedAt: z.number().nonnegative().optional(),
  }),
});

export const agyRefreshLoginRpc = defineRpc({
  name: "agy.refresh-login",
  input: z.object({
    accountId: accountIdSchema,
  }),
  output: z.object({
    connected: z.boolean(),
    signedInEmail: z.string().nullable(),
    usage: antigravityUsageSchema.nullable(),
  }),
});

export const agySyncAccountSwitchRpc = defineRpc({
  name: "agy.sync-account-switch",
  input: z.object({}),
  output: z.object({
    reloadedCount: z.number().int().nonnegative(),
  }),
});

export const agyHostUsageMetaRpc = defineRpc({
  name: "agy.host-usage-meta",
  input: z.object({}),
  output: z.object({
    serverId: z.string().optional(),
    hostAgyEmail: z.string().nullable(),
    accountOrder: z.array(z.string()),
  }),
});

export const clearSessionHistoryRpc = defineRpc({
  name: "sessions.clear-history",
  input: z.object({}),
  output: z.object({
    clearedCount: z.number().int().nonnegative(),
  }),
});

export const gatewayStatusRpc = defineRpc({
  name: "gateway.status",
  input: z.object({}),
  output: gatewayStatusSchema,
});

export const gatewayStartRpc = defineRpc({
  name: "gateway.start",
  input: z.object({}),
  output: gatewayStatusSchema,
});

export const gatewayStopRpc = defineRpc({
  name: "gateway.stop",
  input: z.object({}),
  output: gatewayStatusSchema,
});

export const gatewayRestartRpc = defineRpc({
  name: "gateway.restart",
  input: z.object({}),
  output: gatewayStatusSchema,
});

export const gatewayRevealKeyRpc = defineRpc({
  name: "gateway.reveal-key",
  input: z.object({}),
  output: z.object({
    apiKey: z.string().min(1),
    openaiBaseUrl: z.string().min(1),
  }),
});

export const gatewaySelectAccountRpc = defineRpc({
  name: "gateway.select-account",
  input: z.object({
    accountId: accountIdSchema,
  }),
  output: z.object({
    boundAccountId: accountIdSchema.nullable(),
    boundAccountEmail: z.string().nullable(),
  }),
});

export const listHarnessesRpc = defineRpc({
  name: "harnesses.list",
  input: z.object({}),
  output: z.object({
    harnesses: z.array(harnessStateSchema),
    gatewayRunning: z.boolean(),
  }),
});

export const syncHarnessesRpc = defineRpc({
  name: "harnesses.sync",
  input: z.object({
    ids: z.array(harnessIdSchema).min(1).max(3),
  }),
  output: z.object({
    results: z.array(harnessActionResultSchema),
  }),
});

export const unsyncHarnessRpc = defineRpc({
  name: "harnesses.unsync",
  input: z.object({
    id: harnessIdSchema,
  }),
  output: harnessActionResultSchema,
});

export const setDefaultHarnessRpc = defineRpc({
  name: "harnesses.set-default",
  input: z.object({
    id: harnessIdSchema,
  }),
  output: harnessActionResultSchema,
});

export const testHarnessEndpointRpc = defineRpc({
  name: "harnesses.test",
  input: z.object({
    id: harnessIdSchema,
  }),
  output: gatewayTestResultSchema,
});
