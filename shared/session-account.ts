import type { AccountSummary } from "./contracts";

export const AGY_ACCOUNT_META_KEY = "antigravitly.agyAccountId";
export const AGY_ACCOUNT_SELECTED_AT_META_KEY = "antigravitly.agyAccountSelectedAt";
export const WEB_ACCOUNT_META_KEY = "antigravitly.webAccountId";
export const WEB_ACCOUNT_SELECTED_AT_META_KEY = "antigravitly.webAccountSelectedAt";
export const RUNNING_AGY_ACCOUNT_META_KEY = "antigravitly.runningAgyAccountId";
export const RUNNING_WEB_ACCOUNT_META_KEY = "antigravitly.runningWebAccountId";
export const LAST_TURN_ACCOUNT_META_KEY = "antigravitly.lastTurnAccountId";
export const LAST_TURN_AGY_ACCOUNT_META_KEY = "antigravitly.lastTurnAgyAccountId";
export const LAST_TURN_WEB_ACCOUNT_META_KEY = "antigravitly.lastTurnWebAccountId";

export type SessionAccountKind = "antigravity" | "gemini-web";

type MetadataLike = Readonly<Record<string, unknown>> | null | undefined;

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readEpochMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

/**
 * Extracts the Google account UUID from an isolated Antigravity session symlink target such as
 * `.../plugin-data/antigravitly/accounts/<uuid>/agy-home/.gemini/antigravity-cli`.
 */
export function extractAccountIdFromSessionSymlinkTarget(targetPath: string): string | null {
  const match =
    /[/\\]accounts[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[/\\]agy-home(?:[/\\]|$)/i.exec(
      targetPath,
    );
  return match?.[1] ? match[1].toLowerCase() : null;
}

export interface SessionAccountMetadataIds {
  explicitId: string | null;
  selectedAt: number;
  runningId: string | null;
  lastTurnId: string | null;
  legacyLastTurnId: string | null;
}

/**
 * Reads explicit manual-override, running, and last-turn account metadata for a provider family
 * (`antigravity` or `gemini-web`).
 */
export function readSessionAccountMetadataIds(params: {
  kind: SessionAccountKind;
  metadata: MetadataLike;
  optionAccountId?: string | null;
}): SessionAccountMetadataIds {
  const meta = params.metadata ?? {};
  const optionId = readNonEmptyString(params.optionAccountId);
  const agyExplicit = readNonEmptyString(meta[AGY_ACCOUNT_META_KEY]);
  const agySelectedAt = readEpochMs(meta[AGY_ACCOUNT_SELECTED_AT_META_KEY]);
  const webExplicit = readNonEmptyString(meta[WEB_ACCOUNT_META_KEY]);
  const webSelectedAt = readEpochMs(meta[WEB_ACCOUNT_SELECTED_AT_META_KEY]);
  const agyRunning = readNonEmptyString(meta[RUNNING_AGY_ACCOUNT_META_KEY]);
  const webRunning = readNonEmptyString(meta[RUNNING_WEB_ACCOUNT_META_KEY]);
  const agyLastTurn = readNonEmptyString(meta[LAST_TURN_AGY_ACCOUNT_META_KEY]);
  const webLastTurn = readNonEmptyString(meta[LAST_TURN_WEB_ACCOUNT_META_KEY]);
  const rawLegacyLastTurn = readNonEmptyString(meta[LAST_TURN_ACCOUNT_META_KEY]);

  if (params.kind === "antigravity") {
    const legacyBelongsToWeb =
      rawLegacyLastTurn !== null &&
      (rawLegacyLastTurn === webLastTurn ||
        (webRunning !== null && agyRunning === null && agyLastTurn === null));
    return {
      explicitId: agyExplicit,
      selectedAt: agySelectedAt,
      runningId: agyRunning,
      lastTurnId: agyLastTurn,
      legacyLastTurnId: legacyBelongsToWeb ? null : rawLegacyLastTurn,
    };
  }

  const legacyBelongsToAgy =
    rawLegacyLastTurn !== null &&
    (rawLegacyLastTurn === agyLastTurn ||
      (agyRunning !== null && webRunning === null && webLastTurn === null));
  return {
    // Only trust providerOptions.accountId if a manual selection timestamp accompanies it.
    explicitId: webExplicit ?? (webSelectedAt > 0 ? optionId : null),
    selectedAt: webSelectedAt,
    runningId: webRunning,
    lastTurnId: webLastTurn,
    legacyLastTurnId: legacyBelongsToAgy ? null : rawLegacyLastTurn,
  };
}

/**
 * Returns the manually selected account ID ONLY when it was explicitly chosen by the user
 * (or pinned by a scheduled send) at or after the most recent starred-default change.
 * Returning `null` means the session follows the starred/default account.
 */
export function resolveManualSessionAccountId(params: {
  kind: SessionAccountKind;
  metadata: MetadataLike;
  defaultUpdatedAt?: number | null;
  optionAccountId?: string | null;
}): string | null {
  const ids = readSessionAccountMetadataIds(params);
  if (!ids.explicitId || ids.selectedAt <= 0) return null;
  const starredAt =
    typeof params.defaultUpdatedAt === "number" && Number.isFinite(params.defaultUpdatedAt)
      ? params.defaultUpdatedAt
      : 0;
  return ids.selectedAt >= starredAt ? ids.explicitId : null;
}

/**
 * Returns candidate explicit account IDs for server open/turn hooks. Empty means follow the
 * starred/default account (both new and old sessions follow the starred default unless manually
 * selected after the last star).
 */
export function getSessionAccountCandidateIds(params: {
  kind: SessionAccountKind;
  metadata: MetadataLike;
  defaultUpdatedAt?: number | null;
  optionAccountId?: string | null;
}): string[] {
  const manualId = resolveManualSessionAccountId(params);
  return manualId ? [manualId] : [];
}

/**
 * Resolves the active manual override account ID from session metadata, or `null` when the
 * session should follow the starred/default account.
 */
export function resolveSessionAccountIdFromMetadata(params: {
  kind: SessionAccountKind;
  metadata: MetadataLike;
  defaultUpdatedAt?: number | null;
  optionAccountId?: string | null;
}): string | null {
  return resolveManualSessionAccountId(params);
}

/**
 * Resolves which account is active in the composer input bar AND quota popover:
 * - Both new and old sessions follow the starred/default account by default.
 * - A manual selection overrides the starred default until a newer account is starred.
 */
export function resolveComposerSelectedAccount(params: {
  kind: SessionAccountKind;
  context: "agent" | "draft" | "new-workspace";
  accounts: readonly AccountSummary[];
  defaultAccountId: string | null;
  activeAgyAccountId: string | null;
  defaultAccountUpdatedAt?: number | null;
  activeAgyAccountUpdatedAt?: number | null;
  metadata: MetadataLike;
  optionAccountId?: string | null;
}): AccountSummary | undefined {
  const {
    kind,
    accounts,
    defaultAccountId,
    activeAgyAccountId,
    defaultAccountUpdatedAt,
    activeAgyAccountUpdatedAt,
    metadata,
    optionAccountId,
  } = params;

  if (kind === "gemini-web") {
    if (accounts.length === 0) return undefined;
    const findConnected = (id: string | null | undefined) =>
      id ? accounts.find((acc) => acc.id === id && acc.connected) : undefined;
    const findById = (id: string | null | undefined) =>
      id ? accounts.find((acc) => acc.id === id) : undefined;

    const manualId = resolveManualSessionAccountId({
      kind: "gemini-web",
      metadata,
      defaultUpdatedAt: defaultAccountUpdatedAt,
      optionAccountId,
    });
    if (manualId) {
      const manual = findConnected(manualId) ?? findById(manualId);
      if (manual) return manual;
    }

    return (
      findById(defaultAccountId) ??
      accounts.find((acc) => acc.connected) ??
      accounts[0]
    );
  }

  const agyAccounts = accounts.filter((acc) =>
    Boolean(acc.antigravity && (acc.antigravity.connected || acc.antigravity.mode !== "unlinked")),
  );
  if (agyAccounts.length === 0) return undefined;
  const findConnectedAgy = (id: string | null | undefined) =>
    id ? agyAccounts.find((acc) => acc.id === id && Boolean(acc.antigravity?.connected)) : undefined;
  const findAnyAgy = (id: string | null | undefined) =>
    id ? agyAccounts.find((acc) => acc.id === id) : undefined;

  const manualId = resolveManualSessionAccountId({
    kind: "antigravity",
    metadata,
    defaultUpdatedAt: activeAgyAccountUpdatedAt,
  });
  if (manualId) {
    const manual = findConnectedAgy(manualId);
    if (manual) return manual;
  }

  const activeGlobal = findConnectedAgy(activeAgyAccountId) ?? findAnyAgy(activeAgyAccountId);
  const systemLinked = agyAccounts.find((acc) => acc.antigravity?.mode === "system");
  return activeGlobal ?? systemLinked ?? agyAccounts.find((acc) => acc.antigravity?.connected) ?? agyAccounts[0];
}
