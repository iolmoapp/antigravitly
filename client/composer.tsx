import {
  openExternalUrl,
  type PluginComposerItemProps,
  useComposer,
  useRpc,
} from "@getpaseo/plugin/client";
import { Action, Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Dimensions,
  Modal as RNModal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  agyRefreshLoginRpc,
  agySetActiveAccountRpc,
  agySyncAccountSwitchRpc,
  gatewaySelectAccountRpc,
  listAccountsRpc,
  PROVIDER_ID,
  reconnectAccountRpc,
  refreshAccountRpc,
  setDefaultAccountRpc,
  type AccountSummary,
} from "../shared/contracts";
import { isGeminiWebHarnessModel } from "../shared/models";
import {
  AGY_ACCOUNT_META_KEY,
  AGY_ACCOUNT_SELECTED_AT_META_KEY,
  LAST_TURN_ACCOUNT_META_KEY,
  LAST_TURN_AGY_ACCOUNT_META_KEY,
  LAST_TURN_WEB_ACCOUNT_META_KEY,
  resolveComposerSelectedAccount,
  WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_SELECTED_AT_META_KEY,
} from "../shared/session-account";
import { cleanRpcError } from "./ui-helpers";

const VIEWPORT_PAD = 8;
const POPOVER_MAX_WIDTH = 388;

interface SwitcherRow {
  account: AccountSummary;
  label: string;
  subtitle: string;
  isSelected: boolean;
  isDefault: boolean;
  connected: boolean;
}

interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WebWindowLike {
  innerWidth?: number;
  innerHeight?: number;
  __antigravitlySelectedAccount?: Record<string, string>;
  addEventListener?: (type: string, listener: (ev: { key?: string; preventDefault?: () => void }) => void) => void;
  removeEventListener?: (type: string, listener: (ev: { key?: string; preventDefault?: () => void }) => void) => void;
  dispatchEvent?: (ev: unknown) => boolean;
}

function getWebWindow(): WebWindowLike | null {
  const g = globalThis as unknown as { window?: WebWindowLike };
  return g.window ?? null;
}

interface CrossPluginAccountBus {
  selectedByKind: Record<string, string>;
  listeners: Set<(detail: {
    kind: "antigravity" | "gemini-web";
    provider: string;
    accountId: string | null;
    context: "agent" | "draft" | "new-workspace" | "default";
    preserveDraftOverride?: boolean;
  }) => void>;
}

const ACCOUNT_BUS_KEY = Symbol.for("antigravitly.accountEvents.v1");

function getCrossPluginAccountBus(): CrossPluginAccountBus {
  const host = globalThis as Record<symbol, CrossPluginAccountBus | undefined>;
  let bus = host[ACCOUNT_BUS_KEY];
  if (!bus) {
    bus = { selectedByKind: {}, listeners: new Set() };
    host[ACCOUNT_BUS_KEY] = bus;
  }
  return bus;
}

export function broadcastAccountSelection(detail: {
  kind: "antigravity" | "gemini-web";
  provider: string;
  accountId: string | null;
  context: "agent" | "draft" | "new-workspace" | "default";
  preserveDraftOverride?: boolean;
}): void {
  const bus = getCrossPluginAccountBus();
  if (detail.context === "draft" || detail.context === "new-workspace") {
    if (detail.accountId) {
      bus.selectedByKind[detail.kind] = detail.accountId;
    } else {
      delete bus.selectedByKind[detail.kind];
    }
  } else if (detail.context === "default" && !detail.preserveDraftOverride) {
    delete bus.selectedByKind[detail.kind];
  }
  for (const listener of [...bus.listeners]) {
    try {
      listener(detail);
    } catch {
      // Ignore observer errors across plugins.
    }
  }

  const win = getWebWindow();
  if (!win) return;
  try {
    if (detail.context === "draft" || detail.context === "new-workspace") {
      const next = { ...(win.__antigravitlySelectedAccount ?? {}) };
      if (detail.accountId) {
        next[detail.kind] = detail.accountId;
      } else {
        delete next[detail.kind];
      }
      win.__antigravitlySelectedAccount = next;
    } else if (detail.context === "default" && !detail.preserveDraftOverride) {
      if (win.__antigravitlySelectedAccount) {
        const next = { ...win.__antigravitlySelectedAccount };
        delete next[detail.kind];
        win.__antigravitlySelectedAccount = next;
      }
    }
    const CustomEventCtor = (globalThis as unknown as { CustomEvent?: new (type: string, init: { detail: unknown }) => unknown }).CustomEvent;
    if (typeof CustomEventCtor === "function" && typeof win.dispatchEvent === "function") {
      win.dispatchEvent(new CustomEventCtor("antigravitly:account-selected", { detail }));
    }
  } catch {
    // Ignore non-DOM environments.
  }
}

function getViewportSize(): { width: number; height: number } {
  const win = Platform.OS === "web" ? getWebWindow() : null;
  if (win) {
    return {
      width: win.innerWidth || Dimensions.get("window").width,
      height: win.innerHeight || Dimensions.get("window").height,
    };
  }
  const dims = Dimensions.get("window");
  return { width: dims.width, height: dims.height };
}

/**
 * Inline composer account switcher placed beside Access mode for:
 * - Antigravity (`antigravity`)
 * - Gemini (`antigravitly`)
 * - Pi, OpenCode, and Codex when a Gemini Web quota model is selected
 *
 * Renders a native-styled pill + unclipped portal popover with search and
 * per-account default star + login refresh buttons.
 */
export function AccountSwitcherComposerItem({ theme, layout }: PluginComposerItemProps) {
  const composer = useComposer();
  const toast = useToast();
  const queryClient = useQueryClient();
  const provider = composer.agent.provider ?? "";
  const model = composer.agent.model ?? null;
  const isAntigravity = provider === "antigravity";
  const isGeminiHarness = provider === PROVIDER_ID;
  const isGatewayGemini = !isGeminiHarness && isGeminiWebHarnessModel(provider, model);
  const isGeminiWeb = isGeminiHarness || isGatewayGemini;
  const visible = isAntigravity || isGeminiWeb;

  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [anchor, setAnchor] = useState<AnchorRect | null>(null);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [defaultingId, setDefaultingId] = useState<string | null>(null);
  const triggerRef = useRef<View | null>(null);
  const browserPollCleanupRef = useRef<(() => void) | null>(null);

  const fetchAccounts = useRpc(listAccountsRpc);
  const setDefaultWeb = useRpc(setDefaultAccountRpc);
  const setActiveAgy = useRpc(agySetActiveAccountRpc);
  const syncAgyAccountSwitch = useRpc(agySyncAccountSwitchRpc);
  const selectGatewayAccount = useRpc(gatewaySelectAccountRpc);
  const reconnectWeb = useRpc(reconnectAccountRpc);
  const refreshWeb = useRpc(refreshAccountRpc);
  const refreshAgyLogin = useRpc(agyRefreshLoginRpc);

  useEffect(() => {
    return () => {
      browserPollCleanupRef.current?.();
      browserPollCleanupRef.current = null;
    };
  }, []);

  const accountsQuery = useQuery({
    queryKey: ["antigravitly", "accounts"],
    queryFn: () => fetchAccounts({}),
    enabled: visible,
    staleTime: 15_000,
    retry: false,
  });

  const closePopover = useCallback(() => {
    setOpen(false);
    setSearch("");
  }, []);

  useEffect(() => {
    closePopover();
  }, [provider, model, closePopover]);

  useEffect(() => {
    const win = Platform.OS === "web" ? getWebWindow() : null;
    if (!open || !win?.addEventListener || !win?.removeEventListener) return;
    const onKeyDown = (e: { key?: string; preventDefault?: () => void }) => {
      if (e.key === "Escape") {
        e.preventDefault?.();
        closePopover();
      }
    };
    win.addEventListener("keydown", onKeyDown);
    return () => win.removeEventListener?.("keydown", onKeyDown);
  }, [open, closePopover]);

  useEffect(() => {
    const bus = getCrossPluginAccountBus();
    const onBusEvent = () => {
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
    };
    bus.listeners.add(onBusEvent);

    const win = Platform.OS === "web" ? getWebWindow() : null;
    if (win?.addEventListener && win?.removeEventListener) {
      win.addEventListener("antigravitly:account-selected", onBusEvent);
    }
    return () => {
      bus.listeners.delete(onBusEvent);
      if (win?.removeEventListener) {
        win.removeEventListener("antigravitly:account-selected", onBusEvent);
      }
    };
  }, [queryClient]);

  type AccountsQueryData = {
    accounts: AccountSummary[];
    defaultAccountId: string | null;
    defaultAccountUpdatedAt?: number;
    activeAgyAccountId: string | null;
    activeAgyAccountUpdatedAt?: number;
  };

  const applyDefaultToAccountsCache = useCallback(
    (
      prev: AccountsQueryData | undefined,
      account: AccountSummary,
      updatedAt: number,
      activeAgyAccountId?: string | null,
    ): AccountsQueryData | undefined => {
      if (!prev) return prev;
      if (isGeminiWeb) {
        return {
          ...prev,
          defaultAccountId: account.id,
          defaultAccountUpdatedAt: Math.max(updatedAt, (prev.defaultAccountUpdatedAt ?? 0) + 1),
          accounts: prev.accounts.map((acc) => ({
            ...acc,
            isDefault: acc.id === account.id,
          })),
        };
      }
      const nextActiveAgyId =
        activeAgyAccountId !== undefined
          ? activeAgyAccountId
          : account.antigravity?.mode === "system"
            ? null
            : account.id;
      return {
        ...prev,
        activeAgyAccountId: nextActiveAgyId,
        activeAgyAccountUpdatedAt: Math.max(
          updatedAt,
          (prev.activeAgyAccountUpdatedAt ?? 0) + 1,
        ),
        accounts: prev.accounts.map((acc) =>
          acc.antigravity
            ? {
                ...acc,
                antigravity: {
                  ...acc.antigravity,
                  isActiveForAgy: acc.id === account.id,
                },
              }
            : acc,
        ),
      };
    },
    [isGeminiWeb],
  );

  const setDefaultMutation = useMutation({
    onMutate: async (account: AccountSummary) => {
      setDefaultingId(account.id);
      await queryClient.cancelQueries({ queryKey: ["antigravitly", "accounts"] });
      const previousAccounts = queryClient.getQueryData<AccountsQueryData>([
        "antigravitly",
        "accounts",
      ]);
      const prevSelectedAt = Number(
        composer.agent.metadata[
          isGeminiWeb ? WEB_ACCOUNT_SELECTED_AT_META_KEY : AGY_ACCOUNT_SELECTED_AT_META_KEY
        ] ?? 0,
      );
      const optimisticEpoch = Math.max(Date.now(), Number.isFinite(prevSelectedAt) ? prevSelectedAt + 1 : 1);
      // Flip star, checkmark, and input-bar pill immediately on frame 0 with rollback on RPC error.
      queryClient.setQueryData<AccountsQueryData>(["antigravitly", "accounts"], (prev) =>
        applyDefaultToAccountsCache(prev, account, optimisticEpoch),
      );
      return { previousAccounts, previousSelectedId: selectedAccount?.id ?? null };
    },
    mutationFn: async (account: AccountSummary) => {
      if (isGeminiWeb) {
        const res = await setDefaultWeb({ id: account.id });
        return {
          account,
          updatedAt: res.defaultAccountUpdatedAt ?? Date.now(),
          activeAgyAccountId: undefined as string | null | undefined,
        };
      }
      const res = await setActiveAgy({ accountId: account.id });
      return {
        account,
        updatedAt: res.activeAgyAccountUpdatedAt ?? Date.now(),
        activeAgyAccountId: res.activeAgyAccountId,
      };
    },
    onSuccess: ({ account, updatedAt, activeAgyAccountId }, _vars, context) => {
      queryClient.setQueryData<AccountsQueryData>(["antigravitly", "accounts"], (prev) =>
        applyDefaultToAccountsCache(prev, account, updatedAt, activeAgyAccountId),
      );

      // Broadcast right after server persistence so Forkly fetches fresh quota immediately.
      broadcastAccountSelection({
        kind: isAntigravity ? "antigravity" : "gemini-web",
        provider,
        accountId: account.id,
        context: "default",
      });

      // Clear local composer override metadata in background (updatedAt already supersedes it).
      const prevSelectedId = context?.previousSelectedId ?? null;
      const switchingToDifferent = Boolean(prevSelectedId && account.id !== prevSelectedId);
      const hasLastTurnMeta =
        typeof composer.agent.metadata[LAST_TURN_ACCOUNT_META_KEY] === "string" &&
        composer.agent.metadata[LAST_TURN_ACCOUNT_META_KEY].trim().length > 0;
      const metaPatch: Record<string, string | null> = isGeminiWeb
        ? {
            [WEB_ACCOUNT_META_KEY]: null,
            [WEB_ACCOUNT_SELECTED_AT_META_KEY]: null,
          }
        : {
            [AGY_ACCOUNT_META_KEY]: null,
            [AGY_ACCOUNT_SELECTED_AT_META_KEY]: null,
          };
      if (composer.context === "agent" && switchingToDifferent && prevSelectedId && !hasLastTurnMeta) {
        metaPatch[LAST_TURN_ACCOUNT_META_KEY] = prevSelectedId;
        metaPatch[isGeminiWeb ? LAST_TURN_WEB_ACCOUNT_META_KEY : LAST_TURN_AGY_ACCOUNT_META_KEY] =
          prevSelectedId;
      }

      void Promise.allSettled([
        isGeminiHarness ? composer.setOptions({ accountId: account.id }) : Promise.resolve(),
        composer.setMetadata(metaPatch),
      ]);

      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      toast.show(
        isGeminiWeb
          ? `${account.label} is now the default Gemini account.`
          : `${account.label} is now the default Antigravity account.`,
        { variant: "success" },
      );
    },
    onError: (err, _account, context) => {
      if (context?.previousAccounts) {
        queryClient.setQueryData(["antigravitly", "accounts"], context.previousAccounts);
      }
      toast.error(cleanRpcError(err));
    },
    onSettled: () => setDefaultingId(null),
  });

  const startBrowserReconnectPoll = useCallback(
    (accountId: string, accountLabel: string) => {
      browserPollCleanupRef.current?.();
      let cancelled = false;
      let inFlight = false;
      const startedAt = Date.now();
      const timer = setInterval(() => {
        if (cancelled || inFlight) return;
        if (Date.now() - startedAt > 120_000) {
          clearInterval(timer);
          return;
        }
        inFlight = true;
        void reconnectWeb({ id: accountId, checkOnly: true })
          .then((polled) => {
            if (cancelled || !polled.reconnected) return;
            cancelled = true;
            clearInterval(timer);
            void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
            void queryClient.invalidateQueries({
              queryKey: ["antigravitly", "usage", accountId],
            });
            toast.show(`Reconnected Gemini login for ${accountLabel}.`, {
              variant: "success",
            });
          })
          .catch(() => {})
          .finally(() => {
            inFlight = false;
          });
      }, 3000);
      browserPollCleanupRef.current = () => {
        cancelled = true;
        clearInterval(timer);
      };
    },
    [queryClient, reconnectWeb, toast],
  );

  const refreshLoginMutation = useMutation({
    mutationFn: async (account: AccountSummary) => {
      setRefreshingId(account.id);
      if (isGeminiWeb) {
        if (account.source.kind === "browser" || account.source.kind === "persistent") {
          const res = await reconnectWeb({ id: account.id });
          return { kind: "gemini" as const, res };
        }
        try {
          const res = await refreshWeb({ id: account.id });
          return {
            kind: "gemini" as const,
            res: {
              account: res.account,
              reconnected: true,
              needsBrowserLogin: false,
              loginUrl: null,
              launchedBrowser: false,
              reason: null,
            },
          };
        } catch {
          const res = await reconnectWeb({ id: account.id });
          return { kind: "gemini" as const, res };
        }
      }
      const res = await refreshAgyLogin({ accountId: account.id });
      return { kind: "antigravity" as const, account, res };
    },
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      if (result.kind === "gemini") {
        const { res } = result;
        if (res.reconnected) {
          void queryClient.invalidateQueries({
            queryKey: ["antigravitly", "usage", res.account.id],
          });
          toast.show(`Refreshed Gemini login for ${res.account.label}.`, {
            variant: "success",
          });
          return;
        }
        if (res.needsBrowserLogin && res.loginUrl) {
          if (res.account.source.kind === "persistent") {
            toast.show(
              `Gemini sign-in expired for ${res.account.label}. Click Connect Gemini in Antigravitly Settings.`,
              { variant: "warning" },
            );
            return;
          }
          if (!res.launchedBrowser) {
            void openExternalUrl(res.loginUrl);
          }
          if (res.account.source.kind === "browser") {
            startBrowserReconnectPoll(res.account.id, res.account.label);
            toast.show(
              `Opened browser sign-in for ${res.account.email}. Waiting for sign-in to complete...`,
              { variant: "info" },
            );
          } else {
            toast.show(
              `Opened browser sign-in for ${res.account.email}. Paste fresh cookies in Antigravitly Settings.`,
              { variant: "info" },
            );
          }
          return;
        }
        toast.error(res.reason || `Could not refresh login for ${res.account.label}.`);
      } else {
        void queryClient.invalidateQueries({
          queryKey: ["antigravitly", "agy-usage", result.account.id],
        });
        if (result.res.connected) {
          toast.show(
            `Refreshed Antigravity login for ${result.account.label} (${result.res.signedInEmail ?? result.account.email}).`,
            { variant: "success" },
          );
        } else {
          toast.show(
            `Antigravity session expired for ${result.account.label}. Reconnect in Antigravitly Settings.`,
            { variant: "warning" },
          );
        }
      }
    },
    onError: (err) => toast.error(cleanRpcError(err)),
    onSettled: () => setRefreshingId(null),
  });

  const data = accountsQuery.data;

  const { rows, selectedAccount } = useMemo(() => {
    if (!visible || !data) {
      return { rows: [] as SwitcherRow[], selectedAccount: undefined as AccountSummary | undefined };
    }

    if (isGeminiWeb) {
      if (data.accounts.length === 0) {
        return { rows: [] as SwitcherRow[], selectedAccount: undefined };
      }

      const optionAccountId =
        isGeminiHarness && typeof composer.agent.options.accountId === "string"
          ? composer.agent.options.accountId
          : null;

      const chosen = resolveComposerSelectedAccount({
        kind: "gemini-web",
        context: composer.context,
        accounts: data.accounts,
        defaultAccountId: data.defaultAccountId,
        activeAgyAccountId: data.activeAgyAccountId,
        defaultAccountUpdatedAt: data.defaultAccountUpdatedAt ?? 0,
        activeAgyAccountUpdatedAt: data.activeAgyAccountUpdatedAt ?? 0,
        metadata: composer.agent.metadata,
        optionAccountId,
      });

      const list: SwitcherRow[] = data.accounts.map((acc) => ({
        account: acc,
        label: acc.label,
        subtitle: acc.connected ? acc.email : `${acc.email} · Session expired`,
        isSelected: acc.id === chosen?.id,
        isDefault: acc.isDefault,
        connected: acc.connected,
      }));
      return { rows: list, selectedAccount: chosen };
    }

    const agyAccounts = data.accounts.filter((acc) =>
      Boolean(acc.antigravity && (acc.antigravity.connected || acc.antigravity.mode !== "unlinked")),
    );
    if (agyAccounts.length === 0) {
      return { rows: [] as SwitcherRow[], selectedAccount: undefined };
    }

    const chosen = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: composer.context,
      accounts: data.accounts,
      defaultAccountId: data.defaultAccountId,
      activeAgyAccountId: data.activeAgyAccountId,
      defaultAccountUpdatedAt: data.defaultAccountUpdatedAt ?? 0,
      activeAgyAccountUpdatedAt: data.activeAgyAccountUpdatedAt ?? 0,
      metadata: composer.agent.metadata,
    });

    const list: SwitcherRow[] = agyAccounts.map((acc) => {
      const email = acc.antigravity?.signedInEmail ?? acc.email;
      const isSystem = acc.antigravity?.mode === "system";
      return {
        account: acc,
        label: acc.label,
        subtitle: isSystem ? `${email} · Host` : email,
        isSelected: acc.id === chosen?.id,
        isDefault: Boolean(acc.antigravity?.isActiveForAgy),
        connected: Boolean(acc.antigravity?.connected),
      };
    });
    return { rows: list, selectedAccount: chosen };
  }, [
    visible,
    data,
    isGeminiWeb,
    isGeminiHarness,
    composer.context,
    composer.agent.options.accountId,
    composer.agent.metadata,
  ]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (row) =>
        row.label.toLowerCase().includes(q) ||
        row.subtitle.toLowerCase().includes(q) ||
        row.account.email.toLowerCase().includes(q),
    );
  }, [rows, search]);

  if (!visible || !selectedAccount || rows.length === 0) {
    return null;
  }

  const currentSelected = selectedAccount;
  const colors = theme.colors;
  const heading = isAntigravity ? "Antigravity accounts" : "Gemini accounts";
  const selectedExpired = isGeminiWeb && !currentSelected.connected;

  function openPopoverFromTrigger() {
    void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
    if (Platform.OS === "web" && !layout.compact && triggerRef.current) {
      triggerRef.current.measureInWindow((x, y, width, height) => {
        setAnchor({ x, y, width, height });
        setOpen(true);
      });
      return;
    }
    setOpen(true);
  }

  async function handleSelectAccount(row: SwitcherRow) {
    if (!row.connected) {
      toast.show(
        `${row.label} needs a fresh login — click the refresh icon beside this account.`,
        { variant: "warning" },
      );
      return;
    }

    const switchingToDifferent = row.account.id !== currentSelected.id;
    const hasLastTurnMeta =
      typeof composer.agent.metadata[LAST_TURN_ACCOUNT_META_KEY] === "string" &&
      composer.agent.metadata[LAST_TURN_ACCOUNT_META_KEY].trim().length > 0;
    const serverEpoch = isGeminiWeb
      ? (data?.defaultAccountUpdatedAt ?? 0)
      : (data?.activeAgyAccountUpdatedAt ?? 0);
    const selectedAt = Math.max(Date.now(), serverEpoch + 1);
    // Seed lastTurnAccountId before the first account switch on an existing chat so Forkly invalidates warm cache immediately.
    const metaPatch: Record<string, string | number> = {
      [isGeminiWeb ? WEB_ACCOUNT_META_KEY : AGY_ACCOUNT_META_KEY]: row.account.id,
      [isGeminiWeb ? WEB_ACCOUNT_SELECTED_AT_META_KEY : AGY_ACCOUNT_SELECTED_AT_META_KEY]:
        selectedAt,
    };
    if (composer.context === "agent" && switchingToDifferent && !hasLastTurnMeta) {
      metaPatch[LAST_TURN_ACCOUNT_META_KEY] = currentSelected.id;
      metaPatch[isGeminiWeb ? LAST_TURN_WEB_ACCOUNT_META_KEY : LAST_TURN_AGY_ACCOUNT_META_KEY] =
        currentSelected.id;
    }

    closePopover();
    try {
      if (isGeminiHarness) {
        await Promise.all([
          composer.setOptions({ accountId: row.account.id }),
          composer.setMetadata(metaPatch),
        ]);
      } else if (isGatewayGemini) {
        await composer.setMetadata(metaPatch);
        void selectGatewayAccount({ accountId: row.account.id }).catch(() => {});
      } else {
        await composer.setMetadata(metaPatch);
        if (composer.context === "agent" && switchingToDifferent) {
          // Reload idle agy process in background so pill & quota popover update without waiting.
          void syncAgyAccountSwitch({}).catch(() => {});
        }
      }
      broadcastAccountSelection({
        kind: isAntigravity ? "antigravity" : "gemini-web",
        provider,
        accountId: row.account.id,
        context: composer.context,
      });
    } catch (err) {
      toast.error(cleanRpcError(err));
    }
  }

  const listContent = (
    <View style={styles.menuInner}>
      <View style={[styles.searchRow, { borderBottomColor: colors.border }]}>
        <Icon name="Search" size={14} color={colors.foregroundMuted} />
        <TextInput
          value={search}
          onChangeText={setSearch}
          placeholder="Search..."
          placeholderTextColor={colors.foregroundMuted}
          autoFocus={Platform.OS === "web" && !layout.compact}
          style={[styles.searchInput, { color: colors.foreground }]}
        />
        {search.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            hitSlop={6}
            onPress={() => setSearch("")}
            style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
          >
            <Icon name="X" size={13} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>

      <ScrollView
        style={styles.listScroll}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {filteredRows.length === 0 ? (
          <Text style={[styles.emptyText, { color: colors.foregroundMuted }]}>
            No matching accounts
          </Text>
        ) : (
          filteredRows.map((row) => {
            const isRefreshing = refreshingId === row.account.id;
            const isDefaulting = defaultingId === row.account.id;
            const isRowHovered = hoveredRowId === row.account.id;
            return (
              <View
                key={row.account.id}
                style={[
                  styles.row,
                  {
                    backgroundColor: row.isSelected
                      ? colors.surface2
                      : isRowHovered
                        ? colors.surface2
                        : "transparent",
                  },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Use ${row.label}`}
                  onHoverIn={() => setHoveredRowId(row.account.id)}
                  onHoverOut={() =>
                    setHoveredRowId((prev) => (prev === row.account.id ? null : prev))
                  }
                  onPress={() => void handleSelectAccount(row)}
                  style={({ pressed }) => [
                    styles.rowMain,
                    { opacity: pressed ? 0.78 : 1 },
                  ]}
                >
                  <View style={styles.rowTextWrap}>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.rowLabel,
                        {
                          color: row.connected ? colors.foreground : colors.statusWarning,
                          fontWeight: row.isSelected ? "600" : "500",
                        },
                      ]}
                    >
                      {row.label}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.rowSubtitle,
                        {
                          color: row.connected
                            ? colors.foregroundMuted
                            : colors.statusWarning,
                        },
                      ]}
                    >
                      {row.subtitle}
                    </Text>
                  </View>
                  {row.isSelected ? (
                    <Icon name="Check" size={14} color={colors.foreground} />
                  ) : null}
                </Pressable>

                <View style={styles.rowActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      row.isDefault
                        ? `${row.label} is the default account`
                        : `Set ${row.label} as default`
                    }
                    disabled={(row.isDefault && row.isSelected) || !row.connected || isDefaulting}
                    hitSlop={4}
                    onPress={(e) => {
                      e.stopPropagation();
                      if ((!row.isDefault || !row.isSelected) && row.connected) {
                        setDefaultMutation.mutate(row.account);
                      }
                    }}
                    style={({ pressed }) => [
                      styles.actionBtn,
                      {
                        backgroundColor: row.isDefault ? colors.surface0 : "transparent",
                        borderColor: row.isDefault ? colors.accent : "transparent",
                        opacity: !row.connected ? 0.35 : pressed ? 0.65 : 1,
                      },
                    ]}
                  >
                    <Icon
                      name="Star"
                      size={13.5}
                      color={row.isDefault ? colors.accent : colors.foregroundMuted}
                    />
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Refresh login for ${row.label}`}
                    disabled={isRefreshing}
                    hitSlop={4}
                    onPress={(e) => {
                      e.stopPropagation();
                      refreshLoginMutation.mutate(row.account);
                    }}
                    style={({ pressed }) => [
                      styles.actionBtn,
                      {
                        borderColor: !row.connected ? colors.statusWarning : "transparent",
                        opacity: pressed ? 0.65 : 1,
                      },
                    ]}
                  >
                    {isRefreshing ? (
                      <ActivityIndicator size="small" color={colors.foregroundMuted} />
                    ) : (
                      <Icon
                        name="RefreshCw"
                        size={13}
                        color={!row.connected ? colors.statusWarning : colors.foregroundMuted}
                      />
                    )}
                  </Pressable>
                </View>
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );

  if (Platform.OS !== "web" || layout.compact) {
    return (
      <>
        <Action title={currentSelected.label} icon="User" onPress={openPopoverFromTrigger} />
        {open ? (
          <Modal title={heading} open={open} onOpenChange={(next) => !next && closePopover()}>
            <Modal.Content>{listContent}</Modal.Content>
          </Modal>
        ) : null}
      </>
    );
  }

  const viewport = getViewportSize();
  const popoverWidth = Math.min(POPOVER_MAX_WIDTH, Math.max(260, viewport.width - VIEWPORT_PAD * 2));
  const left = anchor
    ? Math.max(VIEWPORT_PAD, Math.min(anchor.x, viewport.width - popoverWidth - VIEWPORT_PAD))
    : VIEWPORT_PAD;
  const bottom = anchor
    ? Math.max(VIEWPORT_PAD, viewport.height - anchor.y + 8)
    : 56;
  const maxHeight = Math.max(160, Math.min(340, viewport.height - bottom - VIEWPORT_PAD * 2));

  return (
    <View ref={triggerRef} collapsable={false} style={styles.slot}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${heading}: ${currentSelected.label}`}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onPress={() => (open ? closePopover() : openPopoverFromTrigger())}
        style={({ pressed }) => [
          styles.trigger,
          {
            backgroundColor: open || hovered ? colors.surface2 : "transparent",
            borderColor: selectedExpired
              ? colors.statusWarning
              : open || hovered
                ? colors.border
                : "transparent",
            opacity: pressed ? 0.78 : 1,
          },
        ]}
      >
        <Icon
          name="User"
          size={14}
          color={selectedExpired ? colors.statusWarning : colors.foregroundMuted}
        />
        <Text
          numberOfLines={1}
          style={[
            styles.triggerLabel,
            {
              color: selectedExpired
                ? colors.statusWarning
                : open || hovered
                  ? colors.foreground
                  : colors.foregroundMuted,
            },
          ]}
        >
          {currentSelected.label}
        </Text>
        <Icon name="ChevronDown" size={12} color={colors.foregroundMuted} />
      </Pressable>

      {open ? (
        <RNModal transparent visible animationType="none" onRequestClose={closePopover}>
          <Pressable
            accessibilityLabel="Close account menu"
            onPress={closePopover}
            style={styles.backdrop}
          >
            <Pressable
              onPress={(e) => e.stopPropagation()}
              testID="antigravitly-account-popover"
              style={[
                styles.popover,
                {
                  left,
                  bottom,
                  width: popoverWidth,
                  maxHeight,
                  backgroundColor: colors.surface1,
                  borderColor: colors.border,
                },
              ]}
            >
              {listContent}
            </Pressable>
          </Pressable>
        </RNModal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  slot: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  trigger: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: 190,
  },
  triggerLabel: {
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 16,
  },
  backdrop: {
    flex: 1,
  },
  popover: {
    position: "absolute",
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
    shadowColor: "#000000",
    shadowOpacity: 0.45,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 12,
  },
  menuInner: {
    flexShrink: 1,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderBottomWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    paddingVertical: 0,
    outlineStyle: "none" as unknown as undefined,
  },
  listScroll: {
    maxHeight: 270,
  },
  list: {
    padding: 5,
    gap: 2,
  },
  emptyText: {
    fontSize: 12.5,
    textAlign: "center",
    paddingVertical: 14,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 8,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 6,
    gap: 6,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  rowTextWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "baseline",
    gap: 7,
  },
  rowLabel: {
    fontSize: 13.5,
    flexShrink: 0,
  },
  rowSubtitle: {
    fontSize: 12,
    flexShrink: 1,
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    flexShrink: 0,
  },
  actionBtn: {
    width: 26,
    height: 26,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
