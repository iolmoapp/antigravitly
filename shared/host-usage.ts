import { canonicalizeGoogleEmail } from "./email";

/**
 * Pure cross-platform helpers for:
 * 1. Labeling Paseo's built-in host Antigravity usage card (`sourceId: "antigravity"`) with its
 *    lowercase email address when Paseo's host report omits `account.label` (or a fallback card
 *    omits `accountLabel`), and normalizing any legacy `"label (email)"` wrappers to email-only.
 * 2. Ordering all Antigravity cards first followed by all Gemini cards in exact Antigravitly
 *    account order across Usage modal, Settings > Usage, Sources menu, and Agent Usage popovers.
 * 3. Keeping Paseo's sidebar `UsageItemButton` in its clean `{ kind: "entry" }` mode (standard
 *    Paseo usage logo + localized "Usage" label) instead of multi-account percentage rows.
 */

export const SIDEBAR_USAGE_ENTRY_STATE = Object.freeze({ kind: "entry" } as const);

/**
 * Matches Paseo's `UsageItemButton` props rendered by `UsageSidebarItem` in the desktop sidebar
 * footer and mobile top sidebar strip.
 */
export function isSidebarUsageItemButtonProps(props: Record<string, unknown>): boolean {
  if (typeof props.label !== "string" || props.label.trim().length === 0) return false;
  if (typeof props.errorLabel !== "string") return false;
  if (typeof props.typographyKey !== "string") return false;
  if (typeof props.onPress !== "function") return false;
  const state = props.state;
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  const kind = (state as { kind?: unknown }).kind;
  return kind === "summary" || kind === "loading" || kind === "entry";
}

/**
 * Forces Paseo's sidebar `UsageItemButton` into `{ kind: "entry" }` so it renders the standard
 * Paseo usage logo + localized "Usage" label instead of pinned quota percentages.
 */
export function patchSidebarUsageItemProps(
  props: Record<string, unknown>,
): Record<string, unknown> {
  if (!isSidebarUsageItemButtonProps(props)) return props;
  const state = props.state as { kind?: unknown };
  if (state.kind === "entry") return props;
  return { ...props, state: SIDEBAR_USAGE_ENTRY_STATE };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isElementLike(
  value: unknown,
): value is { type: unknown; key?: unknown; props: Record<string, unknown> } {
  const rec = asRecord(value);
  return Boolean(rec && "$$typeof" in rec && asRecord(rec.props));
}

function containsElementTestID(node: unknown, targetTestID: string, depth = 0): boolean {
  if (depth > 5 || !node) return false;
  if (Array.isArray(node)) {
    return node.some((child) => containsElementTestID(child, targetTestID, depth));
  }
  if (!isElementLike(node)) return false;
  if (node.props.testID === targetTestID) return true;
  return containsElementTestID(node.props.children, targetTestID, depth + 1);
}

function isBuiltinUsageFooterItem(item: unknown): boolean {
  const rec = asRecord(item);
  return Boolean(rec && rec.kind === "builtin" && rec.id === "usage");
}

/**
 * Detects Paseo's Desktop `SidebarFooter` container (`testID="sidebar-footer"`) when its footer
 * rows child includes Paseo's built-in `usage` item, or Mobile `PhoneListTopView`'s root container
 * (`[logoLine, usageStrip, pluginsGroup, separator]`) when `usageStrip` wraps `UsageSidebarItem`.
 * Returns the child index to re-key so a pre-plugin React Compiler cache in `UsageSidebarItem`
 * remounts cleanly through Antigravitly's `UsageItemButton` entry-mode patch on all platforms.
 */
export function findSidebarUsageRemountChildIndex(
  props: Record<string, unknown>,
): number | null {
  if (!Array.isArray(props.children) || props.children.length < 2) return null;

  // 1. Desktop SidebarFooter: <View testID="sidebar-footer">{[footerRows, bottomCapsule]}</View>
  if (props.testID === "sidebar-footer") {
    const rowsEl = props.children[0];
    if (
      isElementLike(rowsEl) &&
      Array.isArray(rowsEl.props.visibleItems) &&
      (rowsEl.props.visibleItems as readonly unknown[]).some(isBuiltinUsageFooterItem)
    ) {
      return 0;
    }
    return null;
  }

  // 2. Mobile PhoneListTopView: <View>{[leadingLine(sidebar-phone-logo), usageStrip, pluginsGroup, separator]}</View>
  if (
    props.children.length >= 3 &&
    isElementLike(props.children[0]) &&
    isElementLike(props.children[1]) &&
    containsElementTestID(props.children[0], "sidebar-phone-logo")
  ) {
    const stripEl = props.children[1];
    if (
      !("items" in stripEl.props) &&
      !("onBeforeNavigate" in stripEl.props) &&
      !containsElementTestID(stripEl, "sidebar-nav-separator", 1) &&
      isElementLike(stripEl.props.children) &&
      typeof stripEl.props.children.type === "function"
    ) {
      return 1;
    }
  }

  return null;
}

const SINGLE_REPORT_KEYS = [
  "report",
  "entry",
  "usage",
  "usageReport",
  "usageEntry",
  "reportEntry",
  "card",
  "row",
  "record",
] as const;

const ARRAY_REPORT_KEYS = ["reports", "entries", "rows", "cards"] as const;

const REACT_MEMO_TYPE = Symbol.for("react.memo");
const REACT_FORWARD_REF_TYPE = Symbol.for("react.forward_ref");

const UNSAFE_LIST_SCROLL_GESTURE_PROPS = [
  "renderItem",
  "renderScrollComponent",
  "getItem",
  "getItemCount",
  "keyExtractor",
  "CellRendererComponent",
  "onScroll",
  "onContentSizeChange",
  "onLayout",
  "onGestureHandlerEvent",
  "onGestureHandlerStateChange",
  "collapsable",
  "scrollEnabled",
  "showsVerticalScrollIndicator",
  "showsHorizontalScrollIndicator",
  "contentContainerStyle",
  "keyboardShouldPersistTaps",
  "viewabilityConfig",
  "nestedScrollEnabled",
] as const;

function isPlainFunctionComponent(type: unknown): boolean {
  if (typeof type !== "function") return false;
  const proto = (type as { prototype?: { isReactComponent?: unknown } }).prototype;
  return !(proto && proto.isReactComponent);
}

/**
 * Only allow wrapping plain function components (or React.memo of one) that do not carry a ref
 * or React Native ScrollView/FlatList/GestureHandler props. Wrapping native list/scroll primitives
 * (like RN.ScrollView inside RNGH's NativeViewGestureHandler) breaks ref attachment and crashes
 * mobile with "[Gesture Handler] Failed to obtain view for NativeViewGestureHandler".
 */
export function isSafeUsageWrapperTarget(
  type: unknown,
  props: Record<string, unknown>,
): boolean {
  if ("ref" in props && props.ref != null) return false;
  for (const key of UNSAFE_LIST_SCROLL_GESTURE_PROPS) {
    if (key in props) return false;
  }
  if (typeof type === "function") {
    return isPlainFunctionComponent(type);
  }
  if (typeof type === "object" && type !== null) {
    const tagged = type as { $$typeof?: unknown; type?: unknown };
    if (tagged.$$typeof === REACT_FORWARD_REF_TYPE) return false;
    if (tagged.$$typeof === REACT_MEMO_TYPE) {
      return isPlainFunctionComponent(tagged.type);
    }
  }
  return false;
}

const ANTIGRAVITY_SOURCE_IDS = new Set(["antigravity", "antigravitly-agy-accounts"]);
const GEMINI_SOURCE_ID = "antigravitly-gemini-web";

type NativeUsageReportLike = Record<string, unknown> & {
  id?: string;
  sourceId: string;
  account?: { label?: string | null };
  report: Record<string, unknown>;
};

type FlatFallbackUsageReportLike = Record<string, unknown> & {
  id?: string;
  sourceId: string;
  accountLabel?: string | null;
  windows: unknown[];
};

type AnyUsageReportLike = NativeUsageReportLike | FlatFallbackUsageReportLike;

export type HostUsagePropMatch =
  | { kind: "top" }
  | { kind: "flat" }
  | { kind: "nested"; key: string }
  | { kind: "array"; key: string }
  | { kind: "view" };

/**
 * Strips legacy `"label (email@domain)"` wrappers down to strictly `"email@domain"`.
 */
export function extractEmailOnlyLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const wrapped = /\(([^()\s@]+@[^()\s@]+)\)\s*$/.exec(trimmed);
  if (wrapped?.[1]) {
    return wrapped[1].trim().toLowerCase();
  }
  if (/^[^\s@]+@[^\s@]+$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

function isNativeUsageReportObj(value: unknown): value is NativeUsageReportLike {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.sourceId !== "string" || !obj.sourceId) return false;
  if (!obj.report || typeof obj.report !== "object" || Array.isArray(obj.report)) return false;
  return true;
}

function isFlatFallbackUsageReportObj(value: unknown): value is FlatFallbackUsageReportLike {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.sourceId !== "string" || !obj.sourceId) return false;
  if ("report" in obj && obj.report && typeof obj.report === "object") return false;
  return Array.isArray(obj.windows);
}

function isAnyUsageReportObj(value: unknown): value is AnyUsageReportLike {
  return isNativeUsageReportObj(value) || isFlatFallbackUsageReportObj(value);
}

function isManagedSourceId(sourceId: string): boolean {
  return ANTIGRAVITY_SOURCE_IDS.has(sourceId) || sourceId === GEMINI_SOURCE_ID;
}

function isAntigravityOrGeminiReportObj(value: unknown): value is AnyUsageReportLike {
  return isAnyUsageReportObj(value) && isManagedSourceId(value.sourceId);
}

function readReportRawLabel(report: AnyUsageReportLike): string | null {
  if (isNativeUsageReportObj(report)) {
    const label = report.account?.label;
    return typeof label === "string" && label.trim() ? label : null;
  }
  const label = report.accountLabel;
  return typeof label === "string" && label.trim() ? label : null;
}

function withReportLabel(report: AnyUsageReportLike, label: string): AnyUsageReportLike {
  if (isNativeUsageReportObj(report)) {
    const acc =
      report.account && typeof report.account === "object"
        ? (report.account as Record<string, unknown>)
        : {};
    return { ...report, account: { ...acc, label } };
  }
  return { ...report, accountLabel: label };
}

function hasWrappedEmailLabel(value: unknown): boolean {
  if (!isAntigravityOrGeminiReportObj(value)) return false;
  const raw = readReportRawLabel(value);
  if (!raw) return false;
  const normalized = extractEmailOnlyLabel(raw);
  return Boolean(normalized && normalized !== raw);
}

function isHostAntigravityReportObj(value: unknown): value is AnyUsageReportLike {
  if (!isAnyUsageReportObj(value)) return false;
  if (value.sourceId !== "antigravity") return false;
  if (
    value.id !== undefined &&
    (typeof value.id !== "string" ||
      (value.id !== "antigravity" && !value.id.startsWith("antigravity:")))
  ) {
    return false;
  }
  return true;
}

export function isUnlabeledHostAntigravityReportObj(value: unknown): value is AnyUsageReportLike {
  return isHostAntigravityReportObj(value) && readReportRawLabel(value) === null;
}

function clearReportLabel(report: AnyUsageReportLike): AnyUsageReportLike {
  if (isNativeUsageReportObj(report)) {
    const acc =
      report.account && typeof report.account === "object"
        ? { ...(report.account as Record<string, unknown>) }
        : {};
    delete acc.label;
    return { ...report, account: acc };
  }
  const next = { ...report };
  delete next.accountLabel;
  return next;
}

function isFlatUnlabeledHostAgyCardProps(props: Record<string, unknown>): boolean {
  const isHostAgy =
    props.sourceId === "antigravity" ||
    (typeof props.reportId === "string" &&
      (props.reportId === "antigravity" || props.reportId.startsWith("antigravity:")));
  if (!isHostAgy) return false;
  if ("accountLabel" in props) {
    return !(typeof props.accountLabel === "string" && props.accountLabel.trim().length > 0);
  }
  if ("account" in props && props.account && typeof props.account === "object") {
    const acc = props.account as { label?: unknown };
    return !(typeof acc.label === "string" && acc.label.trim().length > 0);
  }
  return false;
}

function arrayNeedsUsagePatchOrOrder(val: unknown[]): boolean {
  let managedCount = 0;
  for (const item of val) {
    if (isHostAntigravityReportObj(item) || hasWrappedEmailLabel(item)) {
      return true;
    }
    if (isAntigravityOrGeminiReportObj(item)) {
      managedCount += 1;
    }
  }
  return managedCount >= 2;
}

function isReadyViewWithUsageReports(value: unknown): value is Record<string, unknown> & {
  reports: unknown[];
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.reports)) return false;
  return arrayNeedsUsagePatchOrOrder(obj.reports);
}

export function findHostAgyUsagePropMatch(
  props: Record<string, unknown>,
): HostUsagePropMatch | null {
  if (isHostAntigravityReportObj(props) || hasWrappedEmailLabel(props)) {
    return { kind: "top" };
  }
  if ("view" in props && isReadyViewWithUsageReports(props.view)) {
    return { kind: "view" };
  }
  for (const key of SINGLE_REPORT_KEYS) {
    if (
      key in props &&
      (isHostAntigravityReportObj(props[key]) || hasWrappedEmailLabel(props[key]))
    ) {
      return { kind: "nested", key };
    }
  }
  for (const key of ARRAY_REPORT_KEYS) {
    if (!(key in props)) continue;
    const val = props[key];
    if (Array.isArray(val) && arrayNeedsUsagePatchOrOrder(val)) {
      return { kind: "array", key };
    }
  }
  if (isFlatUnlabeledHostAgyCardProps(props)) {
    return { kind: "flat" };
  }
  return null;
}

/**
 * Returns true when `props` contains an unlabeled host `antigravity` report so the client wrapper
 * can trigger an immediate on-demand metadata fetch if the host email is not loaded yet.
 */
export function propsHaveUnlabeledHostAgy(props: Record<string, unknown>): boolean {
  if (isUnlabeledHostAntigravityReportObj(props)) return true;
  if ("view" in props && props.view && typeof props.view === "object" && !Array.isArray(props.view)) {
    const reports = (props.view as { reports?: unknown }).reports;
    if (Array.isArray(reports) && reports.some(isUnlabeledHostAntigravityReportObj)) return true;
  }
  for (const key of SINGLE_REPORT_KEYS) {
    if (key in props && isUnlabeledHostAntigravityReportObj(props[key])) return true;
  }
  for (const key of ARRAY_REPORT_KEYS) {
    const val = props[key];
    if (Array.isArray(val) && val.some(isUnlabeledHostAntigravityReportObj)) return true;
  }
  return isFlatUnlabeledHostAgyCardProps(props);
}

/**
 * Resolves a non-colliding email for the built-in host `antigravity` card when paired with
 * isolated `antigravitly-agy-accounts` cards on the same host. Prevents stale or cross-host
 * metadata (or an older bundle on another host) from ever stamping a duplicate email.
 */
function resolveSafeHostLabelForArray(
  list: unknown[],
  preferredHostLabel: string | null,
  accountOrder: readonly string[],
): { resolvedLabel: string | null; isolatedEmails: Set<string> } {
  const isolatedEmails = new Set<string>();
  const geminiEmails: string[] = [];

  for (const item of list) {
    if (!isAnyUsageReportObj(item)) continue;
    const raw = readReportRawLabel(item);
    if (!raw) continue;
    const clean = extractEmailOnlyLabel(raw);
    if (!clean) continue;
    if (item.sourceId === "antigravitly-agy-accounts") {
      isolatedEmails.add(canonicalizeGoogleEmail(clean));
    } else if (item.sourceId === GEMINI_SOURCE_ID) {
      geminiEmails.push(clean);
    }
  }

  const normalizedPreferred = preferredHostLabel ? extractEmailOnlyLabel(preferredHostLabel) : "";
  if (normalizedPreferred && !isolatedEmails.has(canonicalizeGoogleEmail(normalizedPreferred))) {
    return { resolvedLabel: normalizedPreferred, isolatedEmails };
  }

  // Fallback inference: if accountOrder or Gemini cards list a unique email not already owned
  // by an isolated Antigravity card, that email is unambiguously the host Antigravity account.
  const remaining: string[] = [];
  const seenRemaining = new Set<string>();
  for (const candidate of [...accountOrder, ...geminiEmails]) {
    const clean = extractEmailOnlyLabel(candidate);
    if (!clean || !clean.includes("@")) continue;
    const canonical = canonicalizeGoogleEmail(clean);
    if (isolatedEmails.has(canonical) || seenRemaining.has(canonical)) continue;
    seenRemaining.add(canonical);
    remaining.push(clean);
  }
  if (remaining.length === 1) {
    return { resolvedLabel: remaining[0]!, isolatedEmails };
  }

  return { resolvedLabel: null, isolatedEmails };
}

function normalizeSingleReport(
  item: unknown,
  hostLabel: string | null,
  isolatedEmails?: ReadonlySet<string>,
): unknown {
  if (!isAnyUsageReportObj(item)) return item;
  if (isHostAntigravityReportObj(item)) {
    const raw = readReportRawLabel(item);
    const currentClean = raw ? extractEmailOnlyLabel(raw) : "";
    const currentCollides = Boolean(
      currentClean && isolatedEmails?.has(canonicalizeGoogleEmail(currentClean)),
    );
    const normalizedHost = hostLabel ? extractEmailOnlyLabel(hostLabel) : "";
    const hostAllowed = Boolean(
      normalizedHost && !isolatedEmails?.has(canonicalizeGoogleEmail(normalizedHost)),
    );

    if (!currentClean || currentCollides || (hostAllowed && currentClean !== normalizedHost)) {
      if (hostAllowed) {
        return raw === normalizedHost ? item : withReportLabel(item, normalizedHost);
      }
      if (currentCollides) {
        return clearReportLabel(item);
      }
      return item;
    }
    if (raw && currentClean !== raw) {
      return withReportLabel(item, currentClean);
    }
    return item;
  }
  if (hasWrappedEmailLabel(item)) {
    const raw = readReportRawLabel(item) ?? "";
    const normalizedLabel = extractEmailOnlyLabel(raw);
    if (!normalizedLabel || normalizedLabel === raw) return item;
    return withReportLabel(item, normalizedLabel);
  }
  return item;
}

function orderAndPatchReportArray(
  list: unknown[],
  hostLabel: string | null,
  accountOrder: readonly string[],
): unknown[] {
  const { resolvedLabel, isolatedEmails } = resolveSafeHostLabelForArray(
    list,
    hostLabel,
    accountOrder,
  );
  let changed = false;
  const normalized = list.map((item) => {
    const next = normalizeSingleReport(item, resolvedLabel, isolatedEmails);
    if (next !== item) changed = true;
    return next;
  });

  const managedIndices: number[] = [];
  const agyCards: AnyUsageReportLike[] = [];
  const geminiCards: AnyUsageReportLike[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const item = normalized[i];
    if (!isAntigravityOrGeminiReportObj(item)) continue;
    managedIndices.push(i);
    if (ANTIGRAVITY_SOURCE_IDS.has(item.sourceId)) {
      agyCards.push(item);
    } else {
      geminiCards.push(item);
    }
  }

  if (managedIndices.length < 2) {
    return changed ? normalized : list;
  }

  const orderRank = new Map<string, number>();
  for (let i = 0; i < accountOrder.length; i += 1) {
    const canonical = canonicalizeGoogleEmail(accountOrder[i]!);
    if (canonical && !orderRank.has(canonical)) {
      orderRank.set(canonical, i);
    }
  }

  const compareAccount = (a: AnyUsageReportLike, b: AnyUsageReportLike): number => {
    const rawA = readReportRawLabel(a);
    const rawB = readReportRawLabel(b);
    const labelA = rawA ? extractEmailOnlyLabel(rawA) : "";
    const labelB = rawB ? extractEmailOnlyLabel(rawB) : "";
    const rankA = labelA ? orderRank.get(canonicalizeGoogleEmail(labelA)) : undefined;
    const rankB = labelB ? orderRank.get(canonicalizeGoogleEmail(labelB)) : undefined;
    if (rankA !== undefined && rankB !== undefined && rankA !== rankB) return rankA - rankB;
    if (rankA !== undefined && rankB === undefined) return -1;
    if (rankA === undefined && rankB !== undefined) return 1;
    if (labelA !== labelB) {
      if (!labelA) return 1;
      if (!labelB) return -1;
      return labelA.localeCompare(labelB);
    }
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  };

  agyCards.sort(compareAccount);
  geminiCards.sort(compareAccount);
  const groupedManaged: unknown[] = [...agyCards, ...geminiCards];

  const firstSlot = managedIndices[0]!;
  const managedSet = new Set<number>(managedIndices);
  const reordered: unknown[] = [];
  let inserted = false;
  for (let i = 0; i < normalized.length; i += 1) {
    if (i === firstSlot && !inserted) {
      reordered.push(...groupedManaged);
      inserted = true;
    }
    if (!managedSet.has(i)) {
      reordered.push(normalized[i]);
    }
  }
  if (!inserted) {
    reordered.push(...groupedManaged);
  }

  if (
    !changed &&
    reordered.length === list.length &&
    reordered.every((item, idx) => item === list[idx])
  ) {
    return list;
  }
  return reordered;
}

export function patchHostAgyUsageProps(
  props: Record<string, unknown>,
  hostEmail: string | null,
  accountOrder: readonly string[] = [],
): Record<string, unknown> {
  const normalizedHostLabel = hostEmail ? extractEmailOnlyLabel(hostEmail) || null : null;
  const match = findHostAgyUsagePropMatch(props);
  if (!match) return props;

  if (match.kind === "top") {
    const next = normalizeSingleReport(props, normalizedHostLabel);
    return next === props ? props : (next as Record<string, unknown>);
  }
  if (match.kind === "flat") {
    if (!normalizedHostLabel) return props;
    const next: Record<string, unknown> = { ...props };
    if ("accountLabel" in next) {
      next.accountLabel = normalizedHostLabel;
    }
    if ("account" in next) {
      const acc =
        next.account && typeof next.account === "object"
          ? (next.account as Record<string, unknown>)
          : {};
      next.account = { ...acc, label: normalizedHostLabel };
    }
    return next;
  }
  if (match.kind === "nested") {
    const target = props[match.key];
    const next = normalizeSingleReport(target, normalizedHostLabel);
    return next === target ? props : { ...props, [match.key]: next };
  }
  if (match.kind === "view") {
    const view = props.view as Record<string, unknown> & { reports: unknown[] };
    const nextReports = orderAndPatchReportArray(view.reports, normalizedHostLabel, accountOrder);
    return nextReports === view.reports
      ? props
      : { ...props, view: { ...view, reports: nextReports } };
  }
  const list = props[match.key] as unknown[];
  const nextList = orderAndPatchReportArray(list, normalizedHostLabel, accountOrder);
  return nextList === list ? props : { ...props, [match.key]: nextList };
}
