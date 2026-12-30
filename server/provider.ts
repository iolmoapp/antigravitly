import { randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type McpToolIdentity,
  type ProviderConnection,
  type ProviderContent,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMode,
  type ProviderModel,
  type ProviderPermissionResponse,
  type ProviderRegistration,
  type ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  accountIdSchema,
  effortSchema,
  normalizeEffortOption,
  PROVIDER_ID,
  type AccountSummary,
  type EffortOption,
} from "../shared/contracts";
import { buildAccessibleGeminiModels, type AccessibleGeminiModel } from "../shared/models";
import { conversationCursorSchema, type AccountManager } from "./accounts";
import { AntigravitlyError, toPublicDiagnostic } from "./errors";
import {
  buildPendingToolCallDetail,
  executeLocalTool,
  isMutatingLocalTool,
  LOCAL_TOOL_DEFINITIONS,
} from "./gem/local-tools";
import {
  GeminiMcpHub,
  loadSessionMcpServers,
  MCP_BRIDGE_TOOL_DEFINITIONS,
} from "./gem/mcp-client";
import {
  buildToolSystemInstruction,
  compactTextMiddle,
  fitPromptSectionsWithinLimit,
  GEM_MAX_PROMPT_CHARS,
  GemStreamingToolParser,
  type NormalizedToolDef,
  type ParsedToolCall,
} from "./gem/tool-bridge";
import {
  ensurePrivateDir,
  type SettingsStore,
  writePrivateFileAtomic,
} from "./settings";
import { resolveGemCommandSync } from "./gem";

const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.image",
  "session.configure",
  "session.persistence",
  "permission",
] as const;

const LEGACY_SINGLE_NEWLINE_ATTACHMENT_RE =
  /([^\n])\n(?=(?:Workspace file: |Quoted from (?:assistant message|user message|conversation)(?: \(@quote-\d+\))?:\n))/g;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
};

function extensionForImageMime(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_TO_EXT[normalized] ?? "png";
}

export function normalizeLegacyReplayMessageText(text: string): string {
  if (!text) return text;
  return text.replace(LEGACY_SINGLE_NEWLINE_ATTACHMENT_RE, "$1\n\n");
}

export const MAX_AGENT_TOOL_ROUNDS = 250;
const GEMINI_CONTEXT_WINDOW_MAX_TOKENS = 1_000_000;
const TRANSIENT_ROUND_RETRY_CODES = new Set([
  "NETWORK_ERROR",
  "TIMEOUT",
  "UPSTREAM_ERROR",
  "RATE_LIMITED",
]);
const DEFAULT_ROUND_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

function isRetryableRoundError(error: unknown): boolean {
  if (error instanceof AntigravitlyError) {
    return TRANSIENT_ROUND_RETRY_CODES.has(error.code);
  }
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("socket hang up") ||
    msg.includes("epipe") ||
    msg.includes("timed out") ||
    msg.includes("network")
  );
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error("Request canceled.");
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Request canceled."));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function parseSkillFrontmatter(raw: string): { name?: string; description?: string } {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!m) return {};
  const fm = m[1]!;
  let name: string | undefined;
  let description: string | undefined;
  for (const line of fm.split(/\r?\n/)) {
    const nm = /^name:\s*(.+?)\s*$/.exec(line);
    if (nm) {
      name = nm[1]!.replace(/^["']|["']$/g, "").trim();
      continue;
    }
    const dm = /^description:\s*(.+?)\s*$/.exec(line);
    if (dm) {
      description = dm[1]!.replace(/^["']|["']$/g, "").trim();
    }
  }
  return { name, description };
}

async function loadSkillsPromptFromDir(skillsDir: string): Promise<string> {
  if (!skillsDir.trim()) return "";
  let entries: string[];
  try {
    entries = await readdir(skillsDir);
  } catch {
    return "";
  }
  const items: string[] = [];
  for (const entry of entries.sort()) {
    if (entry.startsWith(".")) continue;
    const skillPath = join(skillsDir, entry, "SKILL.md");
    try {
      const info = await stat(skillPath);
      if (!info.isFile()) continue;
      const raw = await readFile(skillPath, "utf8");
      const { name, description } = parseSkillFrontmatter(raw.slice(0, 4096));
      const label = name || entry;
      const desc = description ? `: ${description}` : "";
      items.push(`- ${label} (${skillPath})${desc}`);
    } catch {
      // Skip non-skill folders.
    }
  }
  if (items.length === 0) return "";
  return [
    "<available_skills>",
    "If a skill below matches the user's request, call read_file on its SKILL.md path and follow its instructions before proceeding:",
    ...items,
    "</available_skills>",
  ].join("\n");
}

export const THINKING_OPTIONS: readonly ProviderThinkingOption[] = [
  { id: "low", label: "Low", description: "Fast responses with lighter reasoning" },
  { id: "medium", label: "Medium", description: "Balanced reasoning depth" },
  { id: "high", label: "High", description: "Deep reasoning for complex tasks", isDefault: true },
];

export const ANTIGRAVITLY_MODES: readonly ProviderMode[] = [
  {
    id: "chat",
    label: "Chat only",
    description: "Plain-text Gemini Web chat with zero host filesystem or shell access.",
    icon: "Shield",
    permissionTier: "safe",
  },
  {
    id: "agent",
    label: "Ask before edits",
    description: "Read local files automatically; ask for approval before editing files or running commands.",
    icon: "ShieldCheck",
    permissionTier: "moderate",
  },
  {
    id: "full-access",
    label: "Full access",
    description: "Read, edit, and write local files and run shell commands without asking.",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
];

const modeSchema = z.enum(["chat", "agent", "full-access"]);
type AntigravitlyMode = z.output<typeof modeSchema>;

const storedMessageStatsSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
  steps: z.number().int().positive().optional(),
  modelDisplay: z.string().optional(),
});

const storedMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant", "reasoning"]),
  text: z.string(),
  promptText: z.string().optional(),
  clientMessageId: z.string().optional(),
  timestamp: z.string().optional(),
  stats: storedMessageStatsSchema.optional(),
});
type StoredMessage = z.output<typeof storedMessageSchema>;

const storedConversationSchema = z.object({
  accountId: accountIdSchema,
  modelId: z.string().min(1),
  mode: modeSchema.default("chat"),
  effort: z.preprocess((value) => normalizeEffortOption(value, "high"), effortSchema).default("high"),
  cursor: conversationCursorSchema.optional(),
  messages: z.array(storedMessageSchema),
});
type StoredConversation = z.output<typeof storedConversationSchema>;

interface ActiveSession {
  key: string;
  agentId?: string;
  cwd: string;
  systemPrompt?: string;
  skillsPrompt: string;
  mcpHub: GeminiMcpHub;
  epoch: number;
  persist: boolean;
  conversation: StoredConversation;
  choices: ProviderModel[];
  pendingPermissions: Map<string, (response: ProviderPermissionResponse) => void>;
  activeTurn?: { abort: AbortController; done: Promise<void> };
  pendingDefaultAccountId?: string;
}

export interface MaterializedImageInfo {
  path: string;
  bytes: number;
  mimeType: string;
}

async function materializePromptImages(
  parts: readonly ProviderContent[],
  attachmentsDir: string,
  turnId: string,
): Promise<Map<number, MaterializedImageInfo>> {
  const saved = new Map<number, MaterializedImageInfo>();
  let imageOrdinal = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.type !== "image") continue;
    imageOrdinal += 1;
    const rawData = part.data.trim();
    const commaIdx = rawData.startsWith("data:") ? rawData.indexOf(",") : -1;
    const base64Payload = commaIdx >= 0 ? rawData.slice(commaIdx + 1) : rawData;
    const buf = Buffer.from(base64Payload, "base64");
    const ext = extensionForImageMime(part.mimeType);
    await ensurePrivateDir(attachmentsDir);
    const filePath = join(attachmentsDir, `${turnId}-image-${imageOrdinal}.${ext}`);
    await writeFile(filePath, buf, { mode: 0o600 });
    saved.set(i, {
      path: filePath,
      bytes: buf.byteLength,
      mimeType: part.mimeType,
    });
  }

  return saved;
}

export function serializeProviderContent(
  parts: readonly ProviderContent[],
  savedImagesByIndex?: ReadonlyMap<number, MaterializedImageInfo>,
): {
  displayText: string;
  promptText: string;
} {
  const plainTextSegments: string[] = [];
  const textAttachmentSegments: string[] = [];
  const fallbackDisplaySegments: string[] = [];
  const promptSegments: string[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.type === "text") {
      const trimmed = part.text.trim();
      if (!trimmed) continue;
      const isTextAttachment =
        ("mimeType" in part && part.mimeType === "text/plain") ||
        ("title" in part && Boolean(part.title)) ||
        ("contextKind" in part && Boolean(part.contextKind));
      if (isTextAttachment) {
        textAttachmentSegments.push(trimmed);
        const labeled = "title" in part && part.title ? `[${part.title}]\n${trimmed}` : trimmed;
        promptSegments.push(labeled);
      } else {
        plainTextSegments.push(trimmed);
        promptSegments.push(trimmed);
      }
      continue;
    }
    if (part.type === "uploaded_file") {
      const line = `[Attached local file: ${part.fileName} at ${part.path} (${part.mimeType}, ${part.size} bytes)]`;
      fallbackDisplaySegments.push(`[File: ${part.fileName}]`);
      promptSegments.push(line);
      continue;
    }
    if (part.type === "image") {
      const saved = savedImagesByIndex?.get(i);
      fallbackDisplaySegments.push("[Attached image]");
      if (saved) {
        promptSegments.push(
          `[Attached image saved at ${saved.path} (${part.mimeType}, ${saved.bytes} bytes). Note: Gemini Web text transport does not directly ingest raw image bytes; inspect this local image file with local or MCP tools if needed.]`,
        );
      } else {
        promptSegments.push(
          `[Attached image (${part.mimeType}). Note: Gemini Web text transport does not directly ingest raw image bytes.]`,
        );
      }
      continue;
    }
    if (part.type === "review") {
      const summary = part.comments
        .map((c) => `${c.filePath}:${c.lineNumber}: ${c.body}`)
        .join("\n");
      const block = `[Code review comments in ${part.cwd}]\n${summary}`;
      fallbackDisplaySegments.push(block);
      promptSegments.push(block);
      continue;
    }
    if (
      part.type === "github_pr" ||
      part.type === "github_issue" ||
      part.type === "forge_change_request" ||
      part.type === "forge_issue"
    ) {
      const bodyText = part.body ? `\n${part.body}` : "";
      const block = `[${part.type} #${part.number}: ${part.title} (${part.url})]${bodyText}`;
      fallbackDisplaySegments.push(block);
      promptSegments.push(block);
    }
  }

  const promptText = promptSegments.join("\n\n").trim();
  const userText = plainTextSegments.join("\n\n").trim();
  const attachmentsText = textAttachmentSegments.join("\n\n").trim();
  // Separate user text from Paseo text attachments (`Workspace file:`, `Quoted from ...`) with
  // `\n\n` so Attachly and Forkly recover pills cleanly on reload, fork, and rewind.
  const structuredDisplay = [userText, attachmentsText].filter(Boolean).join("\n\n").trim();
  const displayText =
    structuredDisplay || fallbackDisplaySegments.join("\n").trim() || promptText;
  return { displayText, promptText };
}

function toProviderModels(models: readonly AccessibleGeminiModel[], defaultGatewayId?: string): ProviderModel[] {
  const ordered = [...models].sort((a, b) => {
    if (defaultGatewayId && a.gatewayId === defaultGatewayId) return -1;
    if (defaultGatewayId && b.gatewayId === defaultGatewayId) return 1;
    return 0;
  });

  return ordered.map((model, index) => ({
    id: model.gatewayId,
    aliases: model.modeId ? [model.modeId] : undefined,
    label: model.displayName,
    description: model.description,
    isDefault: index === 0,
    contextWindowMaxTokens: GEMINI_CONTEXT_WINDOW_MAX_TOKENS,
    thinkingOptions: [...THINKING_OPTIONS],
    defaultThinkingOptionId: "high",
  }));
}

function buildDeduplicatedCatalogModels(
  accounts: AccountSummary[],
  defaultAccountId: string | null,
): ProviderModel[] {
  const connected = accounts.filter((a) => a.connected);
  // Fall back to expired/error accounts' cached models so Gemini tabs, fork/rewind, and
  // the composer Account switcher stay alive while the user refreshes sign-in.
  const candidates =
    connected.length > 0
      ? connected
      : accounts.filter((a) => a.health !== "disconnected" && a.availableModels.length > 0);
  if (candidates.length === 0) return [];

  const preferredAccount =
    candidates.find((a) => a.id === defaultAccountId) ?? candidates[0];
  const preferredModels = buildAccessibleGeminiModels(preferredAccount.availableModels);
  const preferredDefault = preferredAccount.availableModels.find(
    (m) => m.id === preferredAccount.defaultModelId,
  );
  const defaultGatewayId = preferredDefault
    ? buildAccessibleGeminiModels([preferredDefault])[0]?.gatewayId
    : preferredModels[0]?.gatewayId;

  // Union accessible models across candidate accounts without duplicating per account
  // (the composer Account switcher handles picking which Google account backs the session).
  const byGatewayId = new Map<string, AccessibleGeminiModel>();
  for (const m of preferredModels) {
    byGatewayId.set(m.gatewayId, m);
  }
  for (const acc of candidates) {
    for (const m of buildAccessibleGeminiModels(acc.availableModels)) {
      if (!byGatewayId.has(m.gatewayId)) {
        byGatewayId.set(m.gatewayId, m);
      }
    }
  }

  return toProviderModels([...byGatewayId.values()], defaultGatewayId);
}

function buildAccountModels(account: AccountSummary): ProviderModel[] {
  const accessible = buildAccessibleGeminiModels(account.availableModels);
  const defaultHydrated = account.availableModels.find((m) => m.id === account.defaultModelId);
  const defaultGatewayId = defaultHydrated
    ? buildAccessibleGeminiModels([defaultHydrated])[0]?.gatewayId
    : accessible[0]?.gatewayId;
  return toProviderModels(accessible, defaultGatewayId);
}

/**
 * Resolves a provider model ID (`gemini-neon`, raw 16-hex `modeId`, or legacy `<accountId>:<id>`)
 * to the account's exact hydrated model ID.
 */
function resolveHydratedModelIdForAccount(
  account: AccountSummary,
  requestedModel: string | undefined,
): string {
  const accessible = buildAccessibleGeminiModels(account.availableModels);
  if (requestedModel) {
    const stripped = requestedModel.includes(":")
      ? requestedModel.slice(requestedModel.indexOf(":") + 1)
      : requestedModel;
    const byGateway = accessible.find((m) => m.gatewayId === stripped);
    if (byGateway) return byGateway.gatewayId;
    const byModeId = accessible.find((m) => m.modeId === stripped);
    if (byModeId) return byModeId.gatewayId;
    const byHydrated = account.availableModels.find(
      (m) => m.id === stripped || m.alias === stripped,
    );
    if (byHydrated) {
      return buildAccessibleGeminiModels([byHydrated])[0]?.gatewayId ?? accessible[0]?.gatewayId ?? "gemini-auto";
    }
  }
  const defaultHydrated = account.availableModels.find((m) => m.id === account.defaultModelId);
  if (defaultHydrated) {
    return buildAccessibleGeminiModels([defaultHydrated])[0]?.gatewayId ?? accessible[0]?.gatewayId ?? "gemini-auto";
  }
  return accessible[0]?.gatewayId ?? "gemini-auto";
}

function resolveAccountTurnModelArg(account: AccountSummary, gatewayModelId: string): string {
  const accessible = buildAccessibleGeminiModels(account.availableModels);
  const match = accessible.find((m) => m.gatewayId === gatewayModelId);
  if (match?.modeId) return match.modeId;
  const hydrated = account.availableModels.find(
    (m) => m.id === gatewayModelId || m.modeId === gatewayModelId,
  );
  if (hydrated) return hydrated.id;
  return gatewayModelId.replace(/^gemini-/, "") || "auto";
}

function toTimelineItem(item: StoredMessage, options: { replay?: boolean } = {}) {
  if (item.role === "user") {
    return {
      type: "user_message" as const,
      id: item.id,
      text: options.replay ? normalizeLegacyReplayMessageText(item.text) : item.text,
      clientMessageId: item.clientMessageId,
    };
  }
  if (item.role === "reasoning") {
    return {
      type: "reasoning" as const,
      id: item.id,
      text: item.text,
    };
  }
  return {
    type: "assistant_message" as const,
    id: item.id,
    text: item.text,
  };
}

export function createAntigravitlyProvider(
  accounts: AccountManager,
  settingsStore: SettingsStore,
  sessionsDir: string,
  options: {
    onAccountsRecovered?: () => void;
    maxAgentToolRounds?: number;
    roundRetryDelaysMs?: readonly number[];
  } = {},
) {
  const activeSessionKeys = new Set<string>();
  const openConnections = new Set<ProviderConnection>();
  const defaultAccountAppliers = new Set<(accountId: string) => Promise<number>>();
  const liveAccountByAgentId = new Map<string, string>();
  let historyEpoch = 0;
  let pendingWrites = 0;
  let clearingHistory = false;

  function setAgentAccountId(agentId: string, accountId: string): void {
    const cleanAgent = agentId.trim();
    const cleanAccount = accountId.trim();
    if (!cleanAgent || !cleanAccount) return;
    liveAccountByAgentId.set(cleanAgent, cleanAccount);
  }

  function getAgentAccountId(agentId: string): string | null {
    const clean = agentId.trim();
    if (!clean) return null;
    return liveAccountByAgentId.get(clean) ?? null;
  }

  function clearAgentAccountId(agentId: string): void {
    liveAccountByAgentId.delete(agentId.trim());
  }

  async function listCatalogModels(): Promise<ProviderModel[]> {
    const { accounts: all, defaultAccountId } = await accounts.list();
    return buildDeduplicatedCatalogModels(all, defaultAccountId);
  }

  async function persistConversation(session: ActiveSession, next: StoredConversation): Promise<void> {
    if (clearingHistory || session.epoch !== historyEpoch) {
      throw new Error("Session history was cleared. Start a new session.");
    }
    if (!session.persist) return;
    pendingWrites++;
    try {
      await ensurePrivateDir(sessionsDir);
      await writePrivateFileAtomic(
        join(sessionsDir, `${session.key}.json`),
        JSON.stringify(next, null, 2) + "\n",
      );
    } finally {
      pendingWrites--;
    }
  }

  async function clearHistory(): Promise<number> {
    if (activeSessionKeys.size > 0 || pendingWrites > 0 || clearingHistory) {
      throw new Error("Wait for active Antigravitly sessions to finish before clearing history.");
    }
    clearingHistory = true;
    try {
      const files = await readdir(sessionsDir).catch(() => []);
      const jsonFiles = files.filter((f) => f.endsWith(".json"));
      await rm(sessionsDir, { recursive: true, force: true });
      await rm(join(dirname(sessionsDir), "attachments"), { recursive: true, force: true }).catch(
        () => {},
      );
      historyEpoch++;
      return jsonFiles.length;
    } finally {
      clearingHistory = false;
    }
  }

  let lastStatusRecoverAt = 0;

  const registration: ProviderRegistration = {
    id: PROVIDER_ID,
    label: "Gemini",
    description: "Gemini sessions powered by your signed-in Google accounts",
    icon: "assets/gemini.svg",
    // Declaring command enables Paseo's session usage popover (usageSession requires a resolved launch).
    command: resolveGemCommandSync(),
    async getCatalogCacheKey() {
      const models = await listCatalogModels();
      return JSON.stringify({
        label: "Gemini",
        icon: "assets/gemini.svg#v4",
        models: models.map(({ id, label }) => [id, label]),
        modes: ANTIGRAVITLY_MODES.map(({ id, label }) => [id, label]),
        thinking: THINKING_OPTIONS.map(({ id, label }) => [id, label]),
      });
    },
    async status() {
      const { accounts: all } = await accounts.list();
      const connected = all.filter((a) => a.connected);
      if (connected.length > 0) {
        return { available: true };
      }

      const recoverable = all.filter((a) => a.health !== "disconnected");
      if (recoverable.length > 0) {
        // Attempt silent recovery at most once per minute so status() never stalls repeated polls.
        if (Date.now() - lastStatusRecoverAt > 60_000) {
          lastStatusRecoverAt = Date.now();
          const recovered = await accounts.reconnectExpiredBrowserAccounts().catch(() => 0);
          if (recovered > 0) {
            options.onAccountsRecovered?.();
          }
        }
        // Keep the Gemini provider available when accounts are configured (even if expired) so
        // existing Gemini chats, fork/rewind, and the composer Account switcher remain usable.
        return { available: true };
      }

      return {
        available: false,
        diagnostic:
          "Connect at least one Google account in Antigravitly to start Gemini sessions.",
      };
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new Error("Antigravitly requires Paseo Provider protocol version 1.");
      }
      const negotiated = negotiateProviderCapabilities(
        request.capabilities,
        SUPPORTED_CAPABILITIES,
      );
      const conn = createConnection(negotiated);
      openConnections.add(conn);
      return conn;
    },
  };

  function createConnection(negotiated: readonly string[]): ProviderConnection {
    const sessions = new Map<string, ActiveSession>();
    const listeners = new Set<(event: ProviderEvent) => void>();
    let closed = false;

    function emit(event: ProviderEvent) {
      if (closed) return;
      for (const listener of listeners) {
        listener(event);
      }
    }

    function publishConfig(sessionId: string, session: ActiveSession) {
      const { accountId, modelId, mode, effort } = session.conversation;
      emit({
        type: "session.config",
        sessionId,
        config: {
          model: modelId,
          mode,
          thinkingOption: effort,
          models: session.choices,
          modes: [...ANTIGRAVITLY_MODES],
          thinkingOptions: [...THINKING_OPTIONS],
          providerOptions: { accountId },
        },
      });
    }

    async function handleOpen(input: Extract<ProviderInput, { type: "session.open" }>) {
      if (sessions.has(input.sessionId)) {
        throw new Error("This Antigravitly session is already open.");
      }
      const openingEpoch = historyEpoch;
      const [{ accounts: allAccounts, defaultAccountId }, settings] = await Promise.all([
        accounts.list(),
        settingsStore.read(),
      ]);
      const connectedAccounts = allAccounts.filter((a) => a.connected);

      if (input.persistence && input.persistence.version !== 1) {
        throw new Error("Unsupported persisted session version.");
      }

      const key = input.persistence ? accountIdSchema.parse(input.persistence.data) : randomUUID();

      let existing: StoredConversation | undefined;
      if (input.persistence) {
        const raw = await readFile(join(sessionsDir, `${key}.json`), "utf8").catch(() => {
          throw new Error("Saved Antigravitly session history could not be found.");
        });
        existing = storedConversationSchema.parse(JSON.parse(raw));
      }

      // Resolve target Google account from explicit composer option, session env, legacy model prefix, or default account.
      const envAgentId =
        typeof input.config.env?.ANTIGRAVITLY_AGENT_ID === "string"
          ? input.config.env.ANTIGRAVITLY_AGENT_ID.trim()
          : "";
      const envAccountId =
        typeof input.config.env?.ANTIGRAVITLY_ACCOUNT_ID === "string"
          ? input.config.env.ANTIGRAVITLY_ACCOUNT_ID.trim()
          : "";
      const explicitOptionAccountId =
        typeof input.config.providerOptions?.accountId === "string"
          ? input.config.providerOptions.accountId
          : typeof input.config.settings?.accountId === "string"
            ? input.config.settings.accountId
            : undefined;
      const requestedOptionAccountId = explicitOptionAccountId || envAccountId || undefined;
      const legacyModelAccountId =
        input.config.model && input.config.model.includes(":")
          ? input.config.model.slice(0, input.config.model.indexOf(":"))
          : undefined;
      const nonDisconnectedAccounts = allAccounts.filter((a) => a.health !== "disconnected");

      const resolvedAccount =
        (envAccountId &&
          (connectedAccounts.find((a) => a.id === envAccountId) ??
            nonDisconnectedAccounts.find((a) => a.id === envAccountId))) ||
        (explicitOptionAccountId &&
          (connectedAccounts.find((a) => a.id === explicitOptionAccountId) ??
            nonDisconnectedAccounts.find((a) => a.id === explicitOptionAccountId))) ||
        (existing &&
          (connectedAccounts.find((a) => a.id === existing.accountId) ??
            nonDisconnectedAccounts.find((a) => a.id === existing.accountId))) ||
        (requestedOptionAccountId &&
          (connectedAccounts.find((a) => a.id === requestedOptionAccountId) ??
            nonDisconnectedAccounts.find((a) => a.id === requestedOptionAccountId))) ||
        (legacyModelAccountId &&
          (connectedAccounts.find((a) => a.id === legacyModelAccountId) ??
            nonDisconnectedAccounts.find((a) => a.id === legacyModelAccountId))) ||
        connectedAccounts.find((a) => a.id === defaultAccountId) ||
        connectedAccounts[0] ||
        nonDisconnectedAccounts.find((a) => a.id === defaultAccountId) ||
        nonDisconnectedAccounts[0];

      if (!existing && !resolvedAccount) {
        throw new Error(
          "No Google account is configured in Antigravitly. Add an account in Antigravitly first.",
        );
      }

      if (existing && !resolvedAccount && input.history !== "replay") {
        throw new Error(
          "The Google account bound to this session was removed or disconnected. Reconnect it in Antigravitly.",
        );
      }

      const initialMode: AntigravitlyMode =
        modeSchema.safeParse(input.config.mode).data ?? "agent";
      const initialEffort: EffortOption =
        input.config.thinkingOption !== undefined
          ? normalizeEffortOption(input.config.thinkingOption, settings.defaultEffort)
          : settings.defaultEffort;

      const accountChangedOnReopen = Boolean(
        existing && resolvedAccount && existing.accountId !== resolvedAccount.id,
      );
      const conversation: StoredConversation = existing
        ? {
            ...existing,
            accountId: resolvedAccount ? resolvedAccount.id : existing.accountId,
            modelId: resolvedAccount
              ? resolveHydratedModelIdForAccount(resolvedAccount, existing.modelId)
              : existing.modelId,
            ...(accountChangedOnReopen ? { cursor: undefined } : {}),
          }
        : {
            accountId: resolvedAccount!.id,
            modelId: resolveHydratedModelIdForAccount(resolvedAccount!, input.config.model),
            mode: initialMode,
            effort: initialEffort,
            messages: [],
          };

      const choices = resolvedAccount
        ? buildAccountModels(resolvedAccount)
        : buildDeduplicatedCatalogModels(allAccounts, defaultAccountId);

      const persist =
        negotiated.includes("session.persistence") &&
        Boolean(input.persistence || input.config.persist);

      const pluginDataRoot = dirname(sessionsDir);
      const hasExplicitSkillsDir = typeof input.config.env?.SKILLSLY_SKILLS_DIR === "string";
      const skillsDir = hasExplicitSkillsDir
        ? input.config.env!.SKILLSLY_SKILLS_DIR!.trim()
        : join(pluginDataRoot, "skills");
      const hasExplicitMcpConfig = typeof input.config.env?.MCPSLY_GEMINI_MCP_CONFIG === "string";
      const mcpConfigPath = hasExplicitMcpConfig
        ? input.config.env!.MCPSLY_GEMINI_MCP_CONFIG!.trim()
        : join(pluginDataRoot, "mcp.json");

      const [skillsPrompt, mcpServersMap] = await Promise.all([
        loadSkillsPromptFromDir(skillsDir),
        loadSessionMcpServers(input.config.mcpServers, mcpConfigPath),
      ]);
      const mcpHub = new GeminiMcpHub(mcpServersMap);

      const session: ActiveSession = {
        key,
        ...(envAgentId ? { agentId: envAgentId } : {}),
        cwd: input.config.cwd || "/",
        ...(input.config.systemPrompt ? { systemPrompt: input.config.systemPrompt } : {}),
        skillsPrompt,
        mcpHub,
        epoch: openingEpoch,
        persist,
        conversation,
        choices,
        pendingPermissions: new Map(),
      };
      if (envAgentId) {
        setAgentAccountId(envAgentId, conversation.accountId);
      }

      if (clearingHistory || historyEpoch !== openingEpoch) {
        mcpHub.close();
        throw new Error("Session history is being cleared. Try again in a moment.");
      }

      if (!existing) {
        await persistConversation(session, conversation);
      }
      if (closed) {
        mcpHub.close();
        return;
      }

      sessions.set(input.sessionId, session);
      emit({
        type: "session.opened",
        requestId: input.requestId,
        sessionId: input.sessionId,
        capabilities: negotiated,
        restoration: "core",
        cwd: input.config.cwd,
        title: input.config.title,
        ...(persist ? { persistence: { version: 1, data: key } } : {}),
      });
      publishConfig(input.sessionId, session);

      if (input.history === "replay") {
        for (const item of conversation.messages) {
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            item: toTimelineItem(item, { replay: true }),
          });
        }
      }

      if (conversation.messages.length > 0) {
        const nonReasoningChars = conversation.messages
          .filter((m) => m.role !== "reasoning")
          .reduce((sum, m) => sum + m.text.length, 0);
        const totalIn = conversation.messages.reduce((sum, m) => sum + (m.stats?.inputTokens ?? 0), 0);
        const totalOut = conversation.messages.reduce((sum, m) => sum + (m.stats?.outputTokens ?? 0), 0);
        emit({
          type: "session.usage",
          sessionId: input.sessionId,
          usage: {
            ...(totalIn > 0 ? { inputTokens: totalIn } : {}),
            ...(totalOut > 0 ? { outputTokens: totalOut } : {}),
            contextWindowMaxTokens: GEMINI_CONTEXT_WINDOW_MAX_TOKENS,
            contextWindowUsedTokens: Math.min(
              GEMINI_CONTEXT_WINDOW_MAX_TOKENS,
              Math.ceil(nonReasoningChars / 4),
            ),
          },
        });
      }

      emit({
        type: "session.ready",
        requestId: input.requestId,
        sessionId: input.sessionId,
      });
    }

    function handlePrompt(
      input: Extract<ProviderInput, { type: "session.prompt" }>,
      session: ActiveSession,
    ) {
      const { sessionId, prompt } = input;
      const failPrompt = (message: string) => {
        emit({
          type: "session.prompt_result",
          sessionId,
          clientMessageId: prompt.clientMessageId,
          result: { type: "failed", error: { message } },
        });
      };

      if (clearingHistory || session.epoch !== historyEpoch) {
        return failPrompt("Session history was cleared. Start a new session.");
      }
      if (activeSessionKeys.has(session.key)) {
        return failPrompt("Wait for the current Gemini Web response to finish.");
      }
      if (
        prompt.delivery !== "auto" ||
        prompt.input.type !== "message" ||
        prompt.outputSchema
      ) {
        return failPrompt("Antigravitly currently supports standard chat messages only.");
      }

      const messageContent = prompt.input.content;
      const hasAnyContent = messageContent.some(
        (part) =>
          part.type === "image" ||
          part.type === "uploaded_file" ||
          part.type === "review" ||
          part.type === "github_pr" ||
          part.type === "github_issue" ||
          part.type === "forge_change_request" ||
          part.type === "forge_issue" ||
          (part.type === "text" && part.text.trim().length > 0),
      );
      if (!hasAnyContent) {
        return failPrompt("Enter a message before sending.");
      }

      const turnId = randomUUID();
      const turnStartedAtMs = Date.now();
      const abort = new AbortController();
      const initialSerialized = serializeProviderContent(messageContent);
      const userMessage: StoredMessage = {
        id: `user:${turnId}`,
        role: "user",
        text: initialSerialized.displayText,
        clientMessageId: prompt.clientMessageId,
        timestamp: new Date(turnStartedAtMs).toISOString(),
      };

      emit({
        type: "timeline.item",
        sessionId,
        item: toTimelineItem(userMessage),
      });
      emit({
        type: "session.prompt_result",
        sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "turn", turnId },
      });
      emit({
        type: "session.turn",
        sessionId,
        turnId,
        state: "started",
      });

      activeSessionKeys.add(session.key);

      const requestToolPermission = async (
        tc: ParsedToolCall,
        argsObj: Record<string, unknown>,
        detail: ReturnType<typeof buildPendingToolCallDetail>,
        mcp?: McpToolIdentity,
      ): Promise<ProviderPermissionResponse> => {
        if (!negotiated.includes("permission")) {
          return {
            behavior: "deny",
            message: "Permission prompt is not supported by this Paseo client; switch mode to Full access.",
          };
        }
        const permissionId = `perm:${randomUUID()}`;
        emit({
          type: "session.permission",
          sessionId,
          request: {
            id: permissionId,
            name: tc.name,
            ...(mcp ? { mcp } : {}),
            kind: "tool",
            title: mcp ? `Allow ${mcp.server}.${mcp.tool}` : `Allow ${tc.name}`,
            description: mcp
              ? `Gemini wants to call MCP tool ${mcp.tool} on ${mcp.server}.`
              : `Gemini wants to run ${tc.name}.`,
            input: argsObj as Record<string, never>,
            detail,
          },
        });
        return new Promise<ProviderPermissionResponse>((resolvePerm) => {
          const onAbort = () => {
            session.pendingPermissions.delete(permissionId);
            emit({ type: "session.permission_resolved", sessionId, permissionId });
            resolvePerm({ behavior: "deny", message: "Request was canceled.", interrupt: true });
          };
          abort.signal.addEventListener("abort", onAbort, { once: true });
          session.pendingPermissions.set(permissionId, (response) => {
            abort.signal.removeEventListener("abort", onAbort);
            session.pendingPermissions.delete(permissionId);
            emit({ type: "session.permission_resolved", sessionId, permissionId });
            resolvePerm(response);
          });
        });
      };

      const done = (async () => {
        const attachmentsDir = join(dirname(sessionsDir), "attachments", session.key);
        const savedImages = await materializePromptImages(
          messageContent,
          attachmentsDir,
          turnId,
        ).catch(() => new Map<number, MaterializedImageInfo>());
        const { displayText, promptText } = serializeProviderContent(
          messageContent,
          savedImages,
        );
        const persistedUserMessage: StoredMessage = {
          ...userMessage,
          text: displayText,
          ...(promptText !== displayText ? { promptText } : {}),
        };

        const [settings, { accounts: allAccounts }] = await Promise.all([
          settingsStore.read(),
          accounts.list(),
        ]);
        const pendingConversation: StoredConversation = {
          ...session.conversation,
          messages: [...session.conversation.messages, persistedUserMessage],
        };
        await persistConversation(session, pendingConversation);
        session.conversation = pendingConversation;

        const { accountId, modelId, effort, mode } = session.conversation;
        const boundAccount = allAccounts.find((a) => a.id === accountId);
        const turnModelArg = boundAccount
          ? resolveAccountTurnModelArg(boundAccount, modelId)
          : modelId;

        const toolsEnabled = mode === "full-access" || mode === "agent";

        // Build stateless multi-turn transcript when prior turns exist, because each remote
        // Gemini Web chat is auto-deleted right after the model responds.
        const priorMessages = session.conversation.messages.slice(0, -1).filter((m) => m.role !== "reasoning");
        const buildBaseTranscript = (reserveChars: number): string => {
          if (priorMessages.length === 0) return "";
          const transcriptLines: string[] = [];
          const budget = Math.max(0, 60_000 - reserveChars);
          let used = 0;
          for (let i = priorMessages.length - 1; i >= 0; i--) {
            const msg = priorMessages[i]!;
            const prefix = msg.role === "user" ? "User" : "Assistant";
            const content = (msg.promptText ?? msg.text).trim();
            const line = `${prefix}: ${content}`;
            if (used + line.length + 2 > budget) break;
            transcriptLines.unshift(line);
            used += line.length + 2;
          }
          return transcriptLines.length > 0
            ? `Previous conversation:\n${transcriptLines.join("\n\n")}`
            : "";
        };

        const nextMessages: StoredMessage[] = [...pendingConversation.messages];
        const turnToolSteps: string[] = [];
        let lastModelDisplay = "";
        let totalElapsedSeconds = 0;
        let turnInputTokens = 0;
        let turnOutputTokens = 0;
        let roundsExecuted = 0;

        const connectedMcpServers = session.mcpHub.listServerNames();
        const activeToolDefs: readonly NormalizedToolDef[] =
          connectedMcpServers.length > 0
            ? [...LOCAL_TOOL_DEFINITIONS, ...MCP_BRIDGE_TOOL_DEFINITIONS]
            : LOCAL_TOOL_DEFINITIONS;
        const allowedToolNames = new Set(activeToolDefs.map((t) => t.name));

        const configuredMaxRounds = Math.max(
          1,
          Math.floor(options.maxAgentToolRounds ?? MAX_AGENT_TOOL_ROUNDS),
        );
        const roundRetryDelays = options.roundRetryDelaysMs ?? DEFAULT_ROUND_RETRY_DELAYS_MS;
        const maxRounds = toolsEnabled ? configuredMaxRounds : 1;

        const buildBoundedEffectivePrompt = (
          pinnedToolSections: string[],
          roundToolSteps: string[],
          customContinueCue?: string,
        ): string => {
          const continueCue =
            customContinueCue !== undefined
              ? customContinueCue
              : roundToolSteps.length > 0
                ? "[System]\nContinue working toward the user's request using the tool outputs above. Emit another tool call if more actions are needed, or provide your final answer cleanly."
                : "";
          const pinnedLen = pinnedToolSections.reduce((sum, s) => sum + s.length + 2, 0);
          const cueLen = continueCue ? continueCue.length + 2 : 0;
          const totalBudget = GEM_MAX_PROMPT_CHARS - pinnedLen - cueLen;

          const skillsBlock = session.skillsPrompt
            ? compactTextMiddle(session.skillsPrompt, Math.min(20_000, Math.floor(totalBudget * 0.14)))
            : "";
          const rawSystem = session.systemPrompt?.trim() ? `[System]\n${session.systemPrompt.trim()}` : "";
          const systemBlock = rawSystem
            ? compactTextMiddle(rawSystem, Math.min(60_000, Math.floor(totalBudget * 0.35)))
            : "";

          const fixedHeaderLen =
            (skillsBlock ? skillsBlock.length + 2 : 0) + (systemBlock ? systemBlock.length + 2 : 0);
          const dynamicBudget = Math.max(8_000, totalBudget - fixedHeaderLen);

          // Reserve generous space for the current user prompt (compacting only if extremely large).
          const maxUserChars =
            roundToolSteps.length > 0
              ? Math.max(12_000, Math.floor(dynamicBudget * 0.45))
              : Math.max(20_000, Math.floor(dynamicBudget * 0.72));
          const userBlock = `[User]\n${compactTextMiddle(promptText, maxUserChars)}`;

          // Compact older tool outputs inside this turn first so multi-round agentic loops stay
          // well under Gemini Web's 200,000-character ceiling without dropping recent results.
          let fittedToolSteps = [...roundToolSteps];
          const toolBudget = Math.max(0, dynamicBudget - userBlock.length - 4);
          const sumSteps = (steps: readonly string[]) =>
            steps.reduce((acc, step, idx) => acc + step.length + (idx > 0 ? 2 : 0), 0);

          if (fittedToolSteps.length > 0 && sumSteps(fittedToolSteps) > toolBudget) {
            // Pass 1: shrink earlier tool outputs (all except the latest 2) to 4,000 chars.
            for (let idx = 0; idx < fittedToolSteps.length - 2 && sumSteps(fittedToolSteps) > toolBudget; idx++) {
              fittedToolSteps[idx] = compactTextMiddle(fittedToolSteps[idx]!, 4_000);
            }
            // Pass 2: shrink earlier tool outputs further to 1,200 chars.
            for (let idx = 0; idx < fittedToolSteps.length - 1 && sumSteps(fittedToolSteps) > toolBudget; idx++) {
              fittedToolSteps[idx] = compactTextMiddle(fittedToolSteps[idx]!, 1_200);
            }
            // Pass 3: keep newest tool outputs that fit within toolBudget.
            if (sumSteps(fittedToolSteps) > toolBudget) {
              const kept: string[] = [];
              let used = 0;
              let omitted = 0;
              for (let idx = fittedToolSteps.length - 1; idx >= 0; idx--) {
                const step = fittedToolSteps[idx]!;
                const sep = kept.length > 0 ? 2 : 0;
                if (used + step.length + sep <= toolBudget - 120) {
                  kept.unshift(step);
                  used += step.length + sep;
                } else if (kept.length === 0) {
                  kept.unshift(compactTextMiddle(step, Math.max(1_000, toolBudget - 120)));
                  omitted += idx;
                  break;
                } else {
                  omitted += idx + 1;
                  break;
                }
              }
              fittedToolSteps =
                omitted > 0
                  ? [
                      `[...${omitted} earlier tool step(s) omitted to fit Gemini's 200,000-character prompt limit...]`,
                      ...kept,
                    ]
                  : kept;
            }
          }

          const usedByDynamic =
            userBlock.length + (fittedToolSteps.length > 0 ? sumSteps(fittedToolSteps) + 2 : 0);
          const priorBudget = Math.min(60_000, Math.max(0, dynamicBudget - usedByDynamic - 4));
          const priorText = buildBaseTranscript(Math.max(0, 60_000 - priorBudget));

          const orderedSections = [
            ...pinnedToolSections,
            ...(skillsBlock ? [skillsBlock] : []),
            ...(systemBlock ? [systemBlock] : []),
            ...(priorText ? [priorText] : []),
            userBlock,
            ...fittedToolSteps,
            ...(continueCue ? [continueCue] : []),
          ];
          return fitPromptSectionsWithinLimit(
            orderedSections,
            GEM_MAX_PROMPT_CHARS,
            pinnedToolSections.length,
          );
        };

        const executeModelRound = async (params: {
          roundIndex: number;
          allowTools: boolean;
          customContinueCue?: string;
        }): Promise<ParsedToolCall[]> => {
          if (abort.signal.aborted) {
            throw new Error("Request canceled.");
          }
          roundsExecuted++;

          const reasoningId =
            params.roundIndex === 0 ? `reasoning:${turnId}` : `reasoning:${turnId}:r${params.roundIndex}`;
          const assistantId =
            params.roundIndex === 0 ? `assistant:${turnId}` : `assistant:${turnId}:r${params.roundIndex}`;
          const nonce = params.allowTools ? randomBytes(4).toString("hex") : null;

          const pinnedToolSections: string[] = [];
          if (nonce) {
            pinnedToolSections.push(
              buildToolSystemInstruction(activeToolDefs, nonce, undefined, {
                cwd: session.cwd,
              }),
            );
            if (connectedMcpServers.length > 0) {
              const mcpLines = connectedMcpServers.map(
                (s) => `- ${s.name}${s.description ? `: ${s.description}` : ""}`,
              );
              pinnedToolSections.push(
                `[Connected MCP Servers]\nUse mcp_list_tools(server) to inspect schemas and mcp_call_tool(server, tool, arguments) to invoke tools:\n${mcpLines.join("\n")}`,
              );
            }
          }
          const effectivePrompt = buildBoundedEffectivePrompt(
            pinnedToolSections,
            turnToolSteps,
            params.customContinueCue,
          );
          turnInputTokens += estimateTokens(effectivePrompt);

          let result: Awaited<ReturnType<AccountManager["streamTurn"]>> | null = null;
          let visibleProse = "";
          let roundToolCalls: ParsedToolCall[] = [];

          for (let attempt = 0; attempt <= roundRetryDelays.length; attempt++) {
            const parser = nonce ? new GemStreamingToolParser(nonce, allowedToolNames) : null;
            let seenAccLen = 0;
            visibleProse = "";
            roundToolCalls = [];
            try {
              result = await accounts.streamTurn(accountId, effectivePrompt, abort.signal, {
                modelId: turnModelArg,
                effort,
                featureMode: "auto",
                onThought(thoughtText) {
                  if (!settings.showThinking || abort.signal.aborted) return;
                  emit({
                    type: "timeline.item",
                    sessionId,
                    item: { type: "reasoning", id: reasoningId, text: thoughtText },
                  });
                },
                onTextDelta(accumulatedText) {
                  if (abort.signal.aborted) return;
                  if (parser) {
                    const delta =
                      accumulatedText.length >= seenAccLen
                        ? accumulatedText.slice(seenAccLen)
                        : accumulatedText;
                    seenAccLen = accumulatedText.length;
                    if (!delta) return;
                    const parsed = parser.feed(delta);
                    if (parsed.textDelta) {
                      visibleProse += parsed.textDelta;
                      if (visibleProse.trim()) {
                        emit({
                          type: "timeline.item",
                          sessionId,
                          item: { type: "assistant_message", id: assistantId, text: visibleProse.trimStart() },
                        });
                      }
                    }
                    if (parsed.toolCalls.length > 0) {
                      roundToolCalls.push(...parsed.toolCalls);
                    }
                  } else {
                    visibleProse = accumulatedText;
                    emit({
                      type: "timeline.item",
                      sessionId,
                      item: { type: "assistant_message", id: assistantId, text: accumulatedText },
                    });
                  }
                },
              });

              if (abort.signal.aborted) {
                throw new Error("Request canceled.");
              }

              if (parser) {
                // Feed any unstreamed tail from result.text then flush the tag buffer.
                if (result.text.length > seenAccLen) {
                  const rem = parser.feed(result.text.slice(seenAccLen));
                  if (rem.textDelta) visibleProse += rem.textDelta;
                  if (rem.toolCalls.length > 0) roundToolCalls.push(...rem.toolCalls);
                }
                const tail = parser.flush();
                if (tail.textDelta) visibleProse += tail.textDelta;
                if (tail.toolCalls.length > 0) roundToolCalls.push(...tail.toolCalls);
              } else {
                visibleProse = result.text;
              }
              break;
            } catch (err) {
              if (
                abort.signal.aborted ||
                attempt >= roundRetryDelays.length ||
                !isRetryableRoundError(err)
              ) {
                throw err;
              }
              await sleepAbortable(roundRetryDelays[attempt]!, abort.signal);
            }
          }

          if (!result) {
            throw new AntigravitlyError("UPSTREAM_ERROR", "Gemini Web failed to produce a response.");
          }

          if (result.modelDisplay) lastModelDisplay = result.modelDisplay;
          totalElapsedSeconds += result.elapsedSeconds;
          turnOutputTokens += estimateTokens(result.text) + estimateTokens(result.thoughts ?? "");

          if (settings.showThinking && result.thoughts) {
            const reasoningMessage: StoredMessage = {
              id: reasoningId,
              role: "reasoning",
              text: result.thoughts,
              timestamp: new Date().toISOString(),
            };
            nextMessages.push(reasoningMessage);
            emit({
              type: "timeline.item",
              sessionId,
              item: toTimelineItem(reasoningMessage),
            });
          }

          const cleanProse = visibleProse.trim();
          if (cleanProse) {
            const assistantMessage: StoredMessage = {
              id: assistantId,
              role: "assistant",
              text: cleanProse,
              timestamp: new Date().toISOString(),
            };
            nextMessages.push(assistantMessage);
            emit({
              type: "timeline.item",
              sessionId,
              item: toTimelineItem(assistantMessage),
            });
          }

          return roundToolCalls;
        };

        let hitRoundCeiling = false;

        for (let round = 0; round < maxRounds; round++) {
          const roundToolCalls = await executeModelRound({
            roundIndex: round,
            allowTools: toolsEnabled,
          });

          if (!toolsEnabled || roundToolCalls.length === 0) {
            break;
          }

          // Execute each requested local or MCP tool and feed outputs into the next model round.
          for (let i = 0; i < roundToolCalls.length; i++) {
            const tc = roundToolCalls[i]!;
            let argsObj: Record<string, unknown> = {};
            try {
              const parsedArgs: unknown = JSON.parse(tc.argumentsJson);
              if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
                argsObj = parsedArgs as Record<string, unknown>;
              }
            } catch {
              argsObj = {};
            }

            const itemId = `tool:${turnId}:r${round}:${i}`;
            const isMcpList = tc.name === "mcp_list_tools";
            const isMcpCall = tc.name === "mcp_call_tool";
            const mcpServerName = typeof argsObj.server === "string" ? argsObj.server.trim() : "";
            const mcpToolName = typeof argsObj.tool === "string" ? argsObj.tool.trim() : "";
            const mcpIdentity: McpToolIdentity | undefined =
              isMcpCall && mcpServerName && mcpToolName
                ? { server: mcpServerName, tool: mcpToolName }
                : isMcpList && mcpServerName
                  ? { server: mcpServerName, tool: "list_tools" }
                  : undefined;

            const pendingDetail =
              isMcpList || isMcpCall
                ? ({
                    type: "plain_text",
                    label: isMcpCall ? `${mcpServerName}.${mcpToolName}` : `List tools: ${mcpServerName}`,
                    icon: "wrench",
                  } as const)
                : buildPendingToolCallDetail(tc.name, argsObj, session.cwd);

            emit({
              type: "timeline.item",
              sessionId,
              item: {
                type: "tool_call",
                id: itemId,
                callId: tc.id,
                name: isMcpCall && mcpToolName ? mcpToolName : tc.name,
                ...(mcpIdentity ? { mcp: mcpIdentity } : {}),
                status: "running",
                error: null,
                detail: pendingDetail,
              },
            });

            if (mode === "agent" && (isMcpCall || isMutatingLocalTool(tc.name))) {
              const permResp = await requestToolPermission(tc, argsObj, pendingDetail, mcpIdentity);
              if (permResp.behavior === "deny") {
                const denyMsg = permResp.message || "User denied permission to run this tool.";
                emit({
                  type: "timeline.item",
                  sessionId,
                  item: {
                    type: "tool_call",
                    id: itemId,
                    callId: tc.id,
                    name: isMcpCall && mcpToolName ? mcpToolName : tc.name,
                    ...(mcpIdentity ? { mcp: mcpIdentity } : {}),
                    status: "canceled",
                    error: null,
                    detail: pendingDetail,
                  },
                });
                turnToolSteps.push(
                  `[Assistant called tool ${tc.name}]: ${tc.argumentsJson}\n[Tool Output ${tc.name}]: Permission denied: ${denyMsg}`,
                );
                if (permResp.interrupt) {
                  throw new Error("Request canceled.");
                }
                continue;
              }
              if (permResp.updatedInput) {
                argsObj = permResp.updatedInput;
              }
            }

            let toolRes: { ok: boolean; output: string; detail: ReturnType<typeof buildPendingToolCallDetail> };
            if (isMcpList) {
              const res = await session.mcpHub.listTools(mcpServerName, abort.signal);
              toolRes = {
                ok: res.ok,
                output: res.output,
                detail: {
                  type: "plain_text",
                  label: `List tools: ${mcpServerName}`,
                  text: res.output,
                  icon: "wrench",
                },
              };
            } else if (isMcpCall) {
              const callArgs =
                argsObj.arguments && typeof argsObj.arguments === "object" && !Array.isArray(argsObj.arguments)
                  ? (argsObj.arguments as Record<string, unknown>)
                  : {};
              const res = await session.mcpHub.callTool(mcpServerName, mcpToolName, callArgs, abort.signal);
              toolRes = {
                ok: res.ok,
                output: res.output,
                detail: {
                  type: "plain_text",
                  label: `${mcpServerName}.${mcpToolName}`,
                  text: res.output,
                  icon: "wrench",
                },
              };
            } else {
              toolRes = await executeLocalTool(tc.name, argsObj, session.cwd, abort.signal);
            }

            emit({
              type: "timeline.item",
              sessionId,
              item: toolRes.ok
                ? {
                    type: "tool_call",
                    id: itemId,
                    callId: tc.id,
                    name: isMcpCall && mcpToolName ? mcpToolName : tc.name,
                    ...(mcpIdentity ? { mcp: mcpIdentity } : {}),
                    status: "completed",
                    error: null,
                    detail: toolRes.detail,
                  }
                : {
                    type: "tool_call",
                    id: itemId,
                    callId: tc.id,
                    name: isMcpCall && mcpToolName ? mcpToolName : tc.name,
                    ...(mcpIdentity ? { mcp: mcpIdentity } : {}),
                    status: "failed",
                    error: toolRes.output,
                    detail: toolRes.detail,
                  },
            });

            const clippedOutput =
              toolRes.output.length > 24_000
                ? `${toolRes.output.slice(0, 24_000)}\n... [truncated]`
                : toolRes.output;
            turnToolSteps.push(
              `[Assistant called tool ${tc.name}]: ${tc.argumentsJson}\n[Tool Output ${tc.name}]:\n${clippedOutput}`,
            );
          }

          if (round === maxRounds - 1) {
            hitRoundCeiling = true;
          }
        }

        // If the safety round cap is ever hit while tool calls were still pending, run one final
        // synthesis round without tool tags so Gemini always delivers a wrap-up response instead of stopping silently.
        if (hitRoundCeiling && !abort.signal.aborted) {
          await executeModelRound({
            roundIndex: maxRounds,
            allowTools: false,
            customContinueCue:
              "[System]\nMaximum tool-call rounds for this turn reached. Do not call any more tools. Summarize everything completed so far and state any remaining work clearly.",
          });
        }

        const turnElapsedMs = Math.max(1, Date.now() - turnStartedAtMs);
        // Attach turn stats to the last assistant message produced in this turn so Forkly
        // can compute accurate per-turn stats and context window metrics natively.
        for (let idx = nextMessages.length - 1; idx >= pendingConversation.messages.length; idx--) {
          if (nextMessages[idx]?.role === "assistant") {
            nextMessages[idx] = {
              ...nextMessages[idx]!,
              stats: {
                inputTokens: turnInputTokens,
                outputTokens: turnOutputTokens,
                elapsedMs: turnElapsedMs,
                steps: roundsExecuted,
                ...(lastModelDisplay ? { modelDisplay: lastModelDisplay } : {}),
              },
            };
            break;
          }
        }

        const updatedConversation: StoredConversation = {
          ...pendingConversation,
          cursor: undefined,
          messages: nextMessages,
        };
        await persistConversation(session, updatedConversation);
        session.conversation = updatedConversation;

        const nonReasoningChars = nextMessages
          .filter((m) => m.role !== "reasoning")
          .reduce((sum, m) => sum + m.text.length, 0);
        emit({
          type: "session.usage",
          sessionId,
          turnId,
          usage: {
            inputTokens: turnInputTokens,
            outputTokens: turnOutputTokens,
            contextWindowMaxTokens: GEMINI_CONTEXT_WINDOW_MAX_TOKENS,
            contextWindowUsedTokens: Math.min(
              GEMINI_CONTEXT_WINDOW_MAX_TOKENS,
              Math.ceil(nonReasoningChars / 4),
            ),
          },
        });

        const metrics = [
          ...(boundAccount ? [{ label: "Account", value: boundAccount.label }] : []),
          ...(lastModelDisplay ? [{ label: "Model", value: lastModelDisplay }] : []),
          ...(totalElapsedSeconds > 0
            ? [{ label: "Latency", value: `${totalElapsedSeconds.toFixed(1)}s` }]
            : []),
        ];

        emit({
          type: "session.turn",
          sessionId,
          turnId,
          state: "completed",
          ...(metrics.length > 0 ? { metrics } : {}),
        });
      })()
        .catch((error: unknown) => {
          if (abort.signal.aborted) {
            emit({
              type: "session.turn",
              sessionId,
              turnId,
              state: "canceled",
            });
          } else {
            const diag = toPublicDiagnostic(
              error,
              "Gemini Web failed to complete the response.",
            );
            emit({
              type: "session.turn",
              sessionId,
              turnId,
              state: "failed",
              error: { code: diag.code, message: diag.message },
            });
          }
        })
        .finally(() => {
          session.activeTurn = undefined;
          activeSessionKeys.delete(session.key);
          const deferredAccountId = session.pendingDefaultAccountId;
          if (deferredAccountId) {
            session.pendingDefaultAccountId = undefined;
            void switchSessionToAccount(input.sessionId, session, deferredAccountId).catch(
              () => {},
            );
          }
        });

      session.activeTurn = { abort, done };
    }

    async function dispatch(input: ProviderInput) {
      if (input.type === "catalog") {
        const models = await listCatalogModels();
        const settings = await settingsStore.read();
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models,
            modes: [...ANTIGRAVITLY_MODES],
            thinkingOptions: [...THINKING_OPTIONS],
            defaultModel: models[0]?.id,
            defaultMode: "agent",
            defaultThinkingOption: settings.defaultEffort,
          },
        });
        return;
      }

      if (input.type === "session.open") {
        return handleOpen(input);
      }

      if (!("sessionId" in input)) {
        throw new Error("Unsupported Antigravitly provider request.");
      }

      const session = sessions.get(input.sessionId);
      if (!session) {
        throw new Error("Antigravitly session is not open.");
      }

      switch (input.type) {
        case "session.prompt":
          return handlePrompt(input, session);

        case "session.permission": {
          const resolver = session.pendingPermissions.get(input.permissionId);
          if (resolver) {
            resolver(input.response);
          }
          return;
        }

        case "session.configure": {
          if (activeSessionKeys.has(session.key)) {
            throw new Error("Wait for the current turn to finish before changing session settings.");
          }
          const changes = input.changes;
          const opts = changes.providerOptions ?? changes.settings ?? {};
          const unknownOptKeys = Object.keys(opts).filter((k) => k !== "accountId");
          if (unknownOptKeys.length > 0) {
            throw new Error(`Unsupported Antigravitly options: ${unknownOptKeys.join(", ")}`);
          }

          const { accounts: allAccounts } = await accounts.list();
          let nextAccountId = session.conversation.accountId;
          let nextCursor = session.conversation.cursor;
          let nextModelId = session.conversation.modelId;
          let nextMode: AntigravitlyMode = session.conversation.mode;
          let nextEffort: EffortOption = session.conversation.effort;

          if ("accountId" in opts && typeof opts.accountId === "string") {
            const target = allAccounts.find((a) => a.id === opts.accountId && a.connected);
            if (!target) {
              throw new Error("Selected Google account is not connected.");
            }
            if (target.id !== nextAccountId) {
              nextAccountId = target.id;
              // Clear remote Gemini Web conversation cursor when switching to a different Google account.
              nextCursor = undefined;
              session.choices = buildAccountModels(target);
              nextModelId = resolveHydratedModelIdForAccount(target, nextModelId);
            }
          }

          const boundAccount = allAccounts.find((a) => a.id === nextAccountId && a.connected);
          if (boundAccount) {
            session.choices = buildAccountModels(boundAccount);
          }

          if (changes.model !== undefined) {
            if (changes.model === null) {
              nextModelId = session.choices[0]?.id ?? "gemini-auto";
            } else if (boundAccount) {
              nextModelId = resolveHydratedModelIdForAccount(boundAccount, changes.model);
            } else {
              const selected = session.choices.find((c) => c.id === changes.model);
              if (!selected) throw new Error("Selected model is not available on this account.");
              nextModelId = selected.id;
            }
          }

          if (changes.mode !== undefined) {
            if (changes.mode === null) {
              nextMode = "agent";
            } else {
              const parsedMode = modeSchema.safeParse(changes.mode);
              if (!parsedMode.success) throw new Error("Unsupported access mode.");
              nextMode = parsedMode.data;
            }
          }

          if (changes.thinkingOption !== undefined) {
            if (changes.thinkingOption === null) {
              nextEffort = "high";
            } else {
              const parsedEffort = effortSchema.safeParse(changes.thinkingOption);
              if (parsedEffort.success) {
                nextEffort = parsedEffort.data;
              } else if (
                changes.thinkingOption === "xhigh" ||
                changes.thinkingOption === "max" ||
                changes.thinkingOption === "extra"
              ) {
                // Gracefully normalize legacy or cross-harness Extra/Max thinking selections to High.
                nextEffort = "high";
              } else {
                throw new Error("Unsupported thinking effort option.");
              }
            }
          }

          const updated: StoredConversation = {
            ...session.conversation,
            accountId: nextAccountId,
            modelId: nextModelId,
            mode: nextMode,
            effort: nextEffort,
            cursor: nextCursor,
          };
          await persistConversation(session, updated);
          session.conversation = updated;
          if (session.agentId) {
            setAgentAccountId(session.agentId, nextAccountId);
          }
          publishConfig(input.sessionId, session);
          break;
        }

        case "session.interrupt":
          for (const resolver of session.pendingPermissions.values()) {
            resolver({ behavior: "deny", message: "Interrupted.", interrupt: true });
          }
          session.pendingPermissions.clear();
          session.activeTurn?.abort.abort();
          await session.activeTurn?.done;
          break;

        case "session.close":
          for (const resolver of session.pendingPermissions.values()) {
            resolver({ behavior: "deny", message: "Session closed.", interrupt: true });
          }
          session.pendingPermissions.clear();
          session.activeTurn?.abort.abort();
          await session.activeTurn?.done;
          session.mcpHub.close();
          sessions.delete(input.sessionId);
          emit({ type: "session.closed", sessionId: input.sessionId });
          break;

        default:
          throw new Error("Unsupported Antigravitly session operation.");
      }

      emit({ type: "request.completed", requestId: input.requestId });
    }

    async function switchSessionToAccount(
      sessionId: string,
      session: ActiveSession,
      accountId: string,
    ): Promise<boolean> {
      if (closed || session.conversation.accountId === accountId) return false;
      const { accounts: allAccounts } = await accounts.list();
      const target =
        allAccounts.find((a) => a.id === accountId && a.connected) ??
        allAccounts.find((a) => a.id === accountId && a.health !== "disconnected");
      if (!target) return false;
      if (activeSessionKeys.has(session.key)) {
        session.pendingDefaultAccountId = target.id;
        return false;
      }
      session.pendingDefaultAccountId = undefined;
      session.choices = buildAccountModels(target);
      const updated: StoredConversation = {
        ...session.conversation,
        accountId: target.id,
        modelId: resolveHydratedModelIdForAccount(target, session.conversation.modelId),
        cursor: undefined,
      };
      await persistConversation(session, updated).catch(() => {});
      session.conversation = updated;
      if (session.agentId) {
        setAgentAccountId(session.agentId, target.id);
      }
      publishConfig(sessionId, session);
      return true;
    }

    const applyDefaultToConnection = async (accountId: string): Promise<number> => {
      if (closed) return 0;
      let updatedCount = 0;
      for (const [sessionId, session] of sessions.entries()) {
        if (await switchSessionToAccount(sessionId, session, accountId)) {
          updatedCount += 1;
        }
      }
      return updatedCount;
    };
    defaultAccountAppliers.add(applyDefaultToConnection);

    const conn: ProviderConnection = {
      version: 1,
      capabilities: negotiated,
      async send(input) {
        if (closed) {
          throw new Error("Antigravitly provider connection is closed.");
        }
        requireProviderCapabilities(negotiated, input);
        queueMicrotask(() => {
          if (closed) return;
          void dispatch(input).catch((error: unknown) => {
            const diag = toPublicDiagnostic(error, "Antigravitly provider request failed.");
            if ("requestId" in input) {
              emit({
                type: "request.failed",
                requestId: input.requestId,
                error: { code: diag.code, message: diag.message },
              });
            } else if (input.type === "session.prompt") {
              emit({
                type: "session.prompt_result",
                sessionId: input.sessionId,
                clientMessageId: input.prompt.clientMessageId,
                result: {
                  type: "failed",
                  error: { code: diag.code, message: diag.message },
                },
              });
            }
          });
        });
      },
      onEvent(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async close() {
        closed = true;
        defaultAccountAppliers.delete(applyDefaultToConnection);
        openConnections.delete(conn);
        const turns = [...sessions.values()]
          .map((session) => session.activeTurn)
          .filter((turn): turn is NonNullable<ActiveSession["activeTurn"]> => Boolean(turn));
        for (const turn of turns) turn.abort.abort();
        await Promise.allSettled(turns.map((turn) => turn.done));
        for (const session of sessions.values()) session.mcpHub.close();
        sessions.clear();
        listeners.clear();
      },
    };

    return conn;
  }

  async function applyDefaultAccount(accountId: string): Promise<number> {
    let total = 0;
    for (const apply of [...defaultAccountAppliers]) {
      total += await apply(accountId).catch(() => 0);
    }
    return total;
  }

  return {
    registration,
    clearHistory,
    setAgentAccountId,
    getAgentAccountId,
    clearAgentAccountId,
    applyDefaultAccount,
    async close() {
      const connections = [...openConnections];
      await Promise.allSettled(connections.map((conn) => conn.close()));
      openConnections.clear();
      defaultAccountAppliers.clear();
      liveAccountByAgentId.clear();
    },
  };
}
