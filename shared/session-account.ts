import type { AccountSummary } from "./contracts";

export const AGY_ACCOUNT_META_KEY = "antigravitly.agyAccountId";
export const WEB_ACCOUNT_META_KEY = "antigravitly.webAccountId";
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
  runningId: string | null;
  lastTurnId: string | null;
  legacyLastTurnId: string | null;
}

/**
 * Reads explicit, currently-running, and latest-used account IDs for a given provider family
 * (`antigravity` or `gemini-web`) from agent metadata while preventing legacy cross-provider
 * `lastTurnAccountId` values from bleeding into a different provider's staged switch.
 */
export function readSessionAccountMetadataIds(params: {
  kind: SessionAccountKind;
  metadata: MetadataLike;
  optionAccountId?: string | null;
}): SessionAccountMetadataIds {
  const meta = params.metadata ?? {};
  const optionId = readNonEmptyString(params.optionAccountId);
  const agyExplicit = readNonEmptyString(meta[AGY_ACCOUNT_META_KEY]);
  const webExplicit = readNonEmptyString(meta[WEB_ACCOUNT_META_KEY]);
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
    explicitId: optionId ?? webExplicit,
    runningId: webRunning,
    lastTurnId: webLastTurn,
    legacyLastTurnId: legacyBelongsToAgy ? null : rawLegacyLastTurn,
  };
}

/**
 * Returns the ordered candidate account IDs for an already-created session (most authoritative
 * first): explicit per-session selection -> currently running -> latest completed turn -> legacy
 * lastTurnAccountId. Returns an empty array when the session has no prior account binding.
 */
export function getSessionAccountCandidateIds(params: {
  kind: SessionAccountKind;
  metadata: MetadataLike;
  optionAccountId?: string | null;
}): string[] {
  const ids = readSessionAccountMetadataIds(params);
  const out: string[] = [];
  for (const id of [ids.explicitId, ids.runningId, ids.lastTurnId, ids.legacyLastTurnId]) {
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Resolves the highest-priority bound account ID from session metadata, or `null` if none is set
 * (indicating a new session that should fall back to the starred/default account).
 */
export function resolveSessionAccountIdFromMetadata(params: {
  kind: SessionAccountKind;
  metadata: MetadataLike;
  optionAccountId?: string | null;
}): string | null {
  return getSessionAccountCandidateIds(params)[0] ?? null;
}

/**
 * Resolves which account should be displayed as active in the composer input bar:
 * - For already-created sessions (`context === "agent"`): explicit per-session selection ->
 *   currently running account -> latest used account -> starred/default account.
 *   Changing the starred/default account never overwrites an already-working session.
 * - For brand-new sessions (`"draft"` / `"new-workspace"`): explicit per-draft selection ->
 *   starred/default account.
 */
export function resolveComposerSelectedAccount(params: {
  kind: SessionAccountKind;
  context: "agent" | "draft" | "new-workspace";
  accounts: readonly AccountSummary[];
  defaultAccountId: string | null;
  activeAgyAccountId: string | null;
  metadata: MetadataLike;
  optionAccountId?: string | null;
}): AccountSummary | undefined {
  const { kind, context, accounts, defaultAccountId, activeAgyAccountId, metadata, optionAccountId } =
    params;

  if (kind === "gemini-web") {
    if (accounts.length === 0) return undefined;
    const findById = (id: string | null | undefined) =>
      id ? accounts.find((acc) => acc.id === id) : undefined;

    if (context === "agent") {
      const candidates = getSessionAccountCandidateIds({
        kind: "gemini-web",
        metadata,
        optionAccountId,
      });
      for (const id of candidates) {
        const match = findById(id);
        if (match) return match;
      }
    } else {
      const ids = readSessionAccountMetadataIds({
        kind: "gemini-web",
        metadata,
        optionAccountId,
      });
      const explicit = findById(ids.explicitId);
      if (explicit) return explicit;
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

  if (context === "agent") {
    const candidates = getSessionAccountCandidateIds({
      kind: "antigravity",
      metadata,
    });
    for (const id of candidates) {
      const connectedMatch = findConnectedAgy(id);
      if (connectedMatch) return connectedMatch;
    }
    for (const id of candidates) {
      const anyMatch = findAnyAgy(id);
      if (anyMatch) return anyMatch;
    }
  } else {
    const ids = readSessionAccountMetadataIds({
      kind: "antigravity",
      metadata,
    });
    const explicit = findConnectedAgy(ids.explicitId) ?? findAnyAgy(ids.explicitId);
    if (explicit) return explicit;
  }

  const activeGlobal = findAnyAgy(activeAgyAccountId);
  const systemLinked = agyAccounts.find((acc) => acc.antigravity?.mode === "system");
  return activeGlobal ?? systemLinked ?? agyAccounts[0];
}
