import type { PluginClientContext } from "@getpaseo/plugin/client";
import { cloneElement, isValidElement, useEffect, useSyncExternalStore } from "react";
import * as jsxRuntimeNs from "react/jsx-runtime";
import { agyHostUsageMetaRpc } from "../shared/contracts";
import {
  findHostAgyUsagePropMatch,
  findSidebarUsageRemountChildIndex,
  isSafeUsageWrapperTarget,
  isSidebarUsageItemButtonProps,
  patchHostAgyUsageProps,
  patchSidebarUsageItemProps,
  propsHaveUnlabeledHostAgy,
} from "../shared/host-usage";

export interface HostUsageMeta {
  hostAgyEmail: string | null;
  accountOrder: readonly string[];
}

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  [key: symbol]: unknown;
}

interface HostUsageHandler {
  getServerId: () => string | null;
  requestRefresh: () => void;
}

interface PatchedRuntimeState {
  origJsx: JsxFn;
  origJsxs: JsxFn;
  wrappedJsx: JsxFn;
  wrappedJsxs: JsxFn;
  mountKey: string;
  handlers: Set<HostUsageHandler>;
}

const PATCH_STATE_KEY = Symbol.for("antigravitly.hostUsagePatch.v4");
const PREV_PATCH_STATE_KEYS = [Symbol.for("antigravitly.hostUsagePatch.v3")] as const;
const MOUNT_SEQ_KEY = Symbol.for("antigravitly.hostUsagePatch.mountSeq");
const EMPTY_META: HostUsageMeta = { hostAgyEmail: null, accountOrder: [] };
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;
const ON_DEMAND_REFRESH_COOLDOWN_MS = 5_000;

const metaByServerId = new Map<string, HostUsageMeta>();
let fallbackMeta: HostUsageMeta = EMPTY_META;
const metaListeners = new Set<() => void>();

function notifyMetaListeners(): void {
  for (const listener of metaListeners) listener();
}

function subscribeHostUsageMeta(listener: () => void): () => void {
  metaListeners.add(listener);
  return () => metaListeners.delete(listener);
}

function sameMeta(a: HostUsageMeta, b: HostUsageMeta): boolean {
  return (
    a.hostAgyEmail === b.hostAgyEmail &&
    a.accountOrder.length === b.accountOrder.length &&
    a.accountOrder.every((item, idx) => item === b.accountOrder[idx])
  );
}

export function setHostUsageMeta(serverId: string | null, nextRaw: HostUsageMeta): void {
  const cleanEmail = nextRaw.hostAgyEmail?.trim().toLowerCase() || null;
  const cleanOrder = nextRaw.accountOrder
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const next: HostUsageMeta = {
    hostAgyEmail: cleanEmail,
    accountOrder: cleanOrder,
  };

  let changed = false;
  if (serverId) {
    const prev = metaByServerId.get(serverId);
    if (!prev || !sameMeta(prev, next)) {
      metaByServerId.set(serverId, next);
      changed = true;
    }
    // Only maintain single-host fallback when at most one host has registered metadata.
    if (metaByServerId.size <= 1) {
      if (!sameMeta(fallbackMeta, next) && (cleanEmail !== null || fallbackMeta.hostAgyEmail === null)) {
        fallbackMeta = next;
        changed = true;
      }
    } else if (fallbackMeta.hostAgyEmail !== null || fallbackMeta.accountOrder.length > 0) {
      fallbackMeta = EMPTY_META;
      changed = true;
    }
  } else if (metaByServerId.size === 0) {
    if (!sameMeta(fallbackMeta, next) && (cleanEmail !== null || fallbackMeta.hostAgyEmail === null)) {
      fallbackMeta = next;
      changed = true;
    }
  }
  if (changed) notifyMetaListeners();
}

export function clearHostUsageMetaForTest(): void {
  metaByServerId.clear();
  fallbackMeta = EMPTY_META;
  notifyMetaListeners();
}

export function getHostUsageMetaSnapshot(serverId?: string): HostUsageMeta {
  if (serverId) {
    // Strictly isolate per-host metadata so another connected host's email never leaks here.
    return metaByServerId.get(serverId) ?? EMPTY_META;
  }
  if (metaByServerId.size === 1) {
    const only = metaByServerId.values().next().value;
    if (only) return only;
  }
  if (metaByServerId.size > 1) {
    // Multiple hosts are connected and caller omitted serverId: avoid guessing a wrong host email,
    // while still sharing accountOrder so array-level inference/ordering works safely.
    for (const entry of metaByServerId.values()) {
      if (entry.accountOrder.length > 0) {
        return { hostAgyEmail: null, accountOrder: entry.accountOrder };
      }
    }
    return EMPTY_META;
  }
  return fallbackMeta;
}

export function resolveMutableJsxRuntime(
  runtimeRoot: unknown = jsxRuntimeNs,
): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = runtimeRoot;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  // Check deepest first so we patch the real module.exports (not an ESM interop namespace wrapper).
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

function triggerHandlersRefresh(
  handlers: ReadonlySet<HostUsageHandler>,
  serverId?: string,
): void {
  let matched = false;
  if (serverId) {
    for (const handler of handlers) {
      if (handler.getServerId() === serverId) {
        handler.requestRefresh();
        matched = true;
      }
    }
  }
  if (!matched) {
    for (const handler of handlers) {
      handler.requestRefresh();
    }
  }
}

export function installHostUsageJsxPatch(
  handler: HostUsageHandler,
  runtimeRoot: unknown = jsxRuntimeNs,
): (() => void) | null {
  const runtime = resolveMutableJsxRuntime(runtimeRoot);
  if (!runtime) return null;

  let state = runtime[PATCH_STATE_KEY] as PatchedRuntimeState | undefined;
  if (!state) {
    const origJsx = runtime.jsx;
    const origJsxs = runtime.jsxs;
    const handlers = new Set<HostUsageHandler>();
    // Deactivate older hostUsagePatch wrappers (e.g. v1.0.19 on a second host) without rewinding
    // origJsx so intervening plugins stay intact while preventing cross-host email stamping.
    for (const prevKey of PREV_PATCH_STATE_KEYS) {
      const prev = runtime[prevKey] as PatchedRuntimeState | undefined;
      if (prev?.handlers && typeof prev.handlers.clear === "function") {
        for (const prevHandler of prev.handlers) {
          handlers.add(prevHandler);
        }
        prev.handlers.clear();
      }
    }
    const nextSeq =
      (typeof runtime[MOUNT_SEQ_KEY] === "number" ? (runtime[MOUNT_SEQ_KEY] as number) : 0) + 1;
    runtime[MOUNT_SEQ_KEY] = nextSeq;
    const mountKey = `antigravitly-usage-entry-${nextSeq}`;

    function AntigravitlyHostUsageWrapper(rawProps: Record<string, unknown>) {
      const {
        __antigravitlyOrigType: OrigType,
        __antigravitlyProps: storedProps,
        ...clonedProps
      } = rawProps;
      const baseProps = storedProps as Record<string, unknown>;
      // Preserve props injected later via React.cloneElement (ref, style, testID, children, etc.).
      const innerProps =
        Object.keys(clonedProps).length > 0 ? { ...baseProps, ...clonedProps } : baseProps;
      const serverId =
        typeof innerProps.serverId === "string" && innerProps.serverId.trim()
          ? innerProps.serverId.trim()
          : undefined;
      const meta = useSyncExternalStore(
        subscribeHostUsageMeta,
        () => getHostUsageMetaSnapshot(serverId),
        () => getHostUsageMetaSnapshot(serverId),
      );
      const needsEmail = !meta.hostAgyEmail && propsHaveUnlabeledHostAgy(innerProps);
      useEffect(() => {
        if (needsEmail) {
          triggerHandlersRefresh(handlers, serverId);
        }
      }, [needsEmail, serverId]);

      const patched = patchHostAgyUsageProps(innerProps, meta.hostAgyEmail, meta.accountOrder);
      return Array.isArray(patched.children)
        ? origJsxs(OrigType, patched)
        : origJsx(OrigType, patched);
    }

    const wrapCall = (orig: JsxFn): JsxFn =>
      function antigravitlyHostUsageJsx(
        type: unknown,
        props: Record<string, unknown>,
        key?: unknown,
      ): unknown {
        if (handlers.size > 0 && props && typeof props === "object") {
          // Keep Paseo's sidebar Usage row as standard logo + "Usage" label (entry mode).
          if (isSidebarUsageItemButtonProps(props)) {
            return orig(type, patchSidebarUsageItemProps(props), key);
          }
          // Remount UsageSidebarItem once per plugin load on Desktop SidebarFooter and Mobile
          // PhoneListTopView so pre-plugin React Compiler caches never keep stale percentage rows.
          const remountIdx = findSidebarUsageRemountChildIndex(props);
          if (remountIdx !== null && Array.isArray(props.children)) {
            const target = props.children[remountIdx];
            if (isValidElement(target) && target.key !== mountKey) {
              const nextChildren = [...props.children];
              nextChildren[remountIdx] = cloneElement(target, { key: mountKey });
              return orig(type, { ...props, children: nextChildren }, key);
            }
          }
          if (
            type !== AntigravitlyHostUsageWrapper &&
            isSafeUsageWrapperTarget(type, props) &&
            findHostAgyUsagePropMatch(props) !== null
          ) {
            const resolvedKey = key !== undefined ? key : props.key;
            // Nest original props under a private key so sibling jsx-runtime patches never double-wrap our wrapper.
            return origJsx(
              AntigravitlyHostUsageWrapper,
              { __antigravitlyOrigType: type, __antigravitlyProps: props },
              resolvedKey,
            );
          }
        }
        return orig(type, props, key);
      };

    const wrappedJsx = wrapCall(origJsx);
    const wrappedJsxs = wrapCall(origJsxs);
    state = {
      origJsx,
      origJsxs,
      wrappedJsx,
      wrappedJsxs,
      mountKey,
      handlers,
    };

    try {
      runtime.jsx = wrappedJsx;
      runtime.jsxs = wrappedJsxs;
      runtime[PATCH_STATE_KEY] = state;
    } catch {
      runtime.jsx = origJsx;
      runtime.jsxs = origJsxs;
      return null;
    }
  }

  state.handlers.add(handler);
  return () => {
    state!.handlers.delete(handler);
    if (state!.handlers.size === 0 && runtime[PATCH_STATE_KEY] === state) {
      // Only unwrap if no newer plugin patched on top; otherwise keep pass-through chain intact.
      if (runtime.jsx === state!.wrappedJsx) {
        runtime.jsx = state!.origJsx;
      }
      if (runtime.jsxs === state!.wrappedJsxs) {
        runtime.jsxs = state!.origJsxs;
      }
      delete runtime[PATCH_STATE_KEY];
    }
  };
}

/**
 * Installs Antigravitly's lightweight host Antigravity Usage card labeler & orderer across
 * Desktop, Web, iOS, and Android, with bounded boot retries and on-demand refresh whenever
 * an unlabeled host Antigravity card mounts before metadata arrives.
 */
export function installHostUsagePatch(client: PluginClientContext): () => void {
  let disposed = false;
  let ownServerId: string | null = null;
  let ownLastMeta: HostUsageMeta | null = null;
  let retryIndex = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let lastFetchAt = 0;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleRetry = () => {
    if (disposed || retryTimer !== null || retryIndex >= RETRY_DELAYS_MS.length) return;
    const delay = RETRY_DELAYS_MS[retryIndex]!;
    retryIndex += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void fetchMeta(true);
    }, delay);
  };

  const fetchMeta = async (bypassCooldown = false): Promise<void> => {
    if (disposed || inFlight) return;
    const now = Date.now();
    if (!bypassCooldown && now - lastFetchAt < ON_DEMAND_REFRESH_COOLDOWN_MS) return;
    inFlight = true;
    lastFetchAt = now;
    try {
      const res = await client.rpc(agyHostUsageMetaRpc, {});
      if (disposed) return;
      const resolvedServerId =
        (typeof res.serverId === "string" && res.serverId.trim()) || ownServerId;
      if (resolvedServerId && !ownServerId) {
        ownServerId = resolvedServerId;
      }
      ownLastMeta = {
        hostAgyEmail: res.hostAgyEmail ?? null,
        accountOrder: res.accountOrder ?? [],
      };
      setHostUsageMeta(resolvedServerId, ownLastMeta);
      if (res.hostAgyEmail) {
        retryIndex = 0;
        clearRetryTimer();
      } else {
        scheduleRetry();
      }
    } catch {
      if (!disposed) scheduleRetry();
    } finally {
      inFlight = false;
    }
  };

  const stopJsxPatch = installHostUsageJsxPatch({
    getServerId: () => ownServerId,
    requestRefresh: () => {
      void fetchMeta(false);
    },
  });

  void client.paseo.hosts
    .list()
    .then((directory) => {
      if (disposed) return;
      ownServerId = directory.self.serverId;
      // Only bind metadata fetched by THIS host's own RPC (never copy global fallbackMeta!).
      if (ownLastMeta) {
        setHostUsageMeta(ownServerId, ownLastMeta);
      } else {
        void fetchMeta(true);
      }
    })
    .catch(() => undefined);

  void fetchMeta(true);

  return () => {
    disposed = true;
    clearRetryTimer();
    stopJsxPatch?.();
  };
}
