import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  exportPortableAccountsRpc,
  hostIdentityRpc,
  type HostPlatform,
  type PortableAccount,
} from "../shared/contracts";

export interface RegisteredAntigravitlyHost {
  readonly instanceId: string;
  readonly serverId: string;
  readonly hostname: string;
  readonly platform: HostPlatform;
  readonly connectedWebCount: number;
  readonly connectedAgyCount: number;
  readonly totalAccountCount: number;
}

interface InternalHostEntry {
  readonly instanceId: string;
  readonly client: PluginClientContext;
  readonly registeredAt: number;
  serverId: string;
  hostname: string;
  platform: HostPlatform;
  connectedWebCount: number;
  connectedAgyCount: number;
  totalAccountCount: number;
}

interface GlobalHostRegistryState {
  readonly entries: Map<string, InternalHostEntry>;
  readonly listeners: Set<() => void>;
  snapshot: RegisteredAntigravitlyHost[];
}

const HOST_REGISTRY_KEY = Symbol.for("antigravitly.hostRegistry.v1");

function getState(): GlobalHostRegistryState {
  const g = globalThis as Record<symbol, unknown>;
  let state = g[HOST_REGISTRY_KEY] as GlobalHostRegistryState | undefined;
  if (!state) {
    state = {
      entries: new Map(),
      listeners: new Set(),
      snapshot: [],
    };
    g[HOST_REGISTRY_KEY] = state;
  }
  return state;
}

function rebuildSnapshot(state: GlobalHostRegistryState): void {
  const byKey = new Map<string, InternalHostEntry>();
  for (const entry of state.entries.values()) {
    const key = entry.serverId || entry.instanceId;
    const prev = byKey.get(key);
    if (!prev || entry.registeredAt >= prev.registeredAt) {
      byKey.set(key, entry);
    }
  }
  state.snapshot = Array.from(byKey.values())
    .filter((e) => Boolean(e.serverId))
    .map((e) => ({
      instanceId: e.instanceId,
      serverId: e.serverId,
      hostname: e.hostname || e.serverId,
      platform: e.platform,
      connectedWebCount: e.connectedWebCount,
      connectedAgyCount: e.connectedAgyCount,
      totalAccountCount: e.totalAccountCount,
    }))
    .sort((a, b) => a.hostname.localeCompare(b.hostname));
}

function notify(state: GlobalHostRegistryState): void {
  rebuildSnapshot(state);
  for (const listener of state.listeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors.
    }
  }
}

export function registerAntigravitlyHost(client: PluginClientContext): () => void {
  const state = getState();
  const instanceId = `aghost_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const entry: InternalHostEntry = {
    instanceId,
    client,
    registeredAt: Date.now(),
    serverId: "",
    hostname: "",
    platform: "other",
    connectedWebCount: 0,
    connectedAgyCount: 0,
    totalAccountCount: 0,
  };
  state.entries.set(instanceId, entry);

  let disposed = false;
  const refreshSelf = async () => {
    try {
      const id = await client.rpc(hostIdentityRpc, {});
      if (disposed) return;
      entry.serverId = id.serverId;
      entry.hostname = id.hostname;
      entry.platform = id.platform;
      entry.connectedWebCount = id.connectedWebCount;
      entry.connectedAgyCount = id.connectedAgyCount;
      entry.totalAccountCount = id.totalAccountCount;
      notify(state);
    } catch {
      // Host may still be booting or running an older antigravitly build.
    }
  };

  void refreshSelf();

  return () => {
    disposed = true;
    if (state.entries.delete(instanceId)) {
      notify(state);
    }
  };
}

export function subscribeAntigravitlyHosts(listener: () => void): () => void {
  const state = getState();
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function getAntigravitlyHostsSnapshot(): readonly RegisteredAntigravitlyHost[] {
  return getState().snapshot;
}

export async function refreshAllAntigravitlyHosts(): Promise<readonly RegisteredAntigravitlyHost[]> {
  const state = getState();
  await Promise.all(
    Array.from(state.entries.values()).map(async (entry) => {
      try {
        const id = await entry.client.rpc(hostIdentityRpc, {});
        entry.serverId = id.serverId;
        entry.hostname = id.hostname;
        entry.platform = id.platform;
        entry.connectedWebCount = id.connectedWebCount;
        entry.connectedAgyCount = id.connectedAgyCount;
        entry.totalAccountCount = id.totalAccountCount;
      } catch {
        // Keep last known state for offline/older peers.
      }
    }),
  );
  notify(state);
  return state.snapshot;
}

export async function importAccountsFromPeerHost(
  sourceServerId: string,
  targetImportRpc: (input: {
    sourceHostname?: string;
    accounts: PortableAccount[];
  }) => Promise<{
    importedCount: number;
    webConnectedCount: number;
    agyConnectedCount: number;
  }>,
): Promise<{
  sourceHostname: string;
  importedCount: number;
  webConnectedCount: number;
  agyConnectedCount: number;
}> {
  const state = getState();
  let sourceEntry: InternalHostEntry | null = null;
  for (const entry of state.entries.values()) {
    if (entry.serverId !== sourceServerId) continue;
    if (!sourceEntry || entry.registeredAt >= sourceEntry.registeredAt) {
      sourceEntry = entry;
    }
  }
  if (!sourceEntry) {
    throw new Error("Selected source host is no longer connected.");
  }

  const exported = await sourceEntry.client.rpc(exportPortableAccountsRpc, {
    refreshBeforeExport: true,
  });
  if (exported.accounts.length === 0) {
    throw new Error(`No Google accounts found on ${exported.sourceHostname}.`);
  }

  const imported = await targetImportRpc({
    sourceHostname: exported.sourceHostname,
    accounts: exported.accounts,
  });
  void refreshAllAntigravitlyHosts().catch(() => {});
  return {
    sourceHostname: exported.sourceHostname,
    ...imported,
  };
}
