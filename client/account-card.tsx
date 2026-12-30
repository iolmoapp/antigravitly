import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  agyCancelLoginRpc,
  agyCompleteLoginRpc,
  agyDisconnectRpc,
  agySetActiveAccountRpc,
  agyStartLoginRpc,
  agyUsageRpc,
  disconnectAccountRpc,
  getAccountUsageRpc,
  importCurlAccountRpc,
  reconnectAccountRpc,
  refreshAccountRpc,
  removeAccountRpc,
  setDefaultAccountRpc,
  updateAccountRpc,
  type AccountSummary,
  type HostPlatform,
  type QuotaDisplayMode,
} from "../shared/contracts";
import { broadcastAccountSelection } from "./composer";
import {
  ActionButton,
  CalloutBanner,
  StatusBadge,
  cleanRpcError,
  fontSizes,
  formatRelativeTime,
  type BadgeTone,
} from "./ui-helpers";

interface AccountCardProps {
  account: AccountSummary;
  theme: PluginTheme;
  compact: boolean;
  hostPlatform: HostPlatform;
  quotaDisplayMode: QuotaDisplayMode;
  agyAvailable: boolean;
  agyChecking?: boolean;
  onRequestInstallAgy: () => void;
  onChanged: () => void;
}

function healthPresentation(account: AccountSummary): { label: string; tone: BadgeTone } {
  if (account.activity?.status === "running") {
    return { label: "Working...", tone: "accent" };
  }
  switch (account.health) {
    case "connected":
      return { label: "Connected", tone: "success" };
    case "expired":
      return { label: "Session Expired", tone: "warning" };
    case "error":
      return { label: "Attention Needed", tone: "danger" };
    case "disconnected":
    default:
      return { label: "Disconnected", tone: "neutral" };
  }
}

export function QuotaBar({
  label,
  fractionUsed,
  resetsAt,
  displayMode,
  theme,
}: {
  label: string;
  fractionUsed: number | null;
  resetsAt: string | null;
  displayMode: QuotaDisplayMode;
  theme: PluginTheme;
}) {
  const colors = theme.colors;
  const sizes = fontSizes(theme);
  const usedPct =
    fractionUsed !== null ? Math.max(0, Math.min(100, fractionUsed * 100)) : null;
  const remainingPct = usedPct !== null ? Math.max(0, Math.min(100, 100 - usedPct)) : null;

  const displayPct = displayMode === "remaining" ? remainingPct : usedPct;
  const metricText =
    displayPct === null
      ? "Quota unavailable"
      : displayMode === "remaining"
        ? `${displayPct.toFixed(1)}% left`
        : `${displayPct.toFixed(1)}% used`;

  const barColor =
    usedPct === null
      ? colors.foregroundMuted
      : usedPct >= 90
        ? colors.statusDanger
        : usedPct >= 70
          ? colors.statusWarning
          : colors.statusSuccess;

  return (
    <View style={{ gap: 4 }}>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "600" }}>
          {label}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
          {metricText}
          {resetsAt ? ` · Resets ${formatRelativeTime(resetsAt)}` : ""}
        </Text>
      </View>
      <View
        style={{
          height: 6,
          borderRadius: 999,
          backgroundColor: colors.surface2,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            height: 6,
            borderRadius: 999,
            backgroundColor: barColor,
            width: `${displayPct ?? 0}%`,
          }}
        />
      </View>
    </View>
  );
}

export function AccountCard({
  account,
  theme,
  compact,
  hostPlatform,
  quotaDisplayMode,
  agyAvailable,
  agyChecking = false,
  onRequestInstallAgy,
  onChanged,
}: AccountCardProps) {
  const colors = theme.colors;
  const sizes = fontSizes(theme);
  const toast = useToast();
  const queryClient = useQueryClient();

  const [editingLabel, setEditingLabel] = useState(false);
  const [labelDraft, setLabelDraft] = useState(account.label);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showCurlReconnect, setShowCurlReconnect] = useState(false);
  const [curlReconnectText, setCurlReconnectText] = useState("");
  const [browserLoginState, setBrowserLoginState] = useState<{
    loginUrl: string;
    launchedBrowser: boolean;
    reason: string | null;
    startedAt: number;
  } | null>(null);
  const [agyAuthUrl, setAgyAuthUrl] = useState<string | null>(
    account.antigravity?.pendingLoginUrl ?? null,
  );
  const [agyCodeDraft, setAgyCodeDraft] = useState("");
  const [cardError, setCardError] = useState("");

  const getUsage = useRpc(getAccountUsageRpc);
  const refreshAccount = useRpc(refreshAccountRpc);
  const reconnectAccount = useRpc(reconnectAccountRpc);
  const importCurl = useRpc(importCurlAccountRpc);
  const setDefault = useRpc(setDefaultAccountRpc);
  const updateAccount = useRpc(updateAccountRpc);
  const disconnectAccount = useRpc(disconnectAccountRpc);
  const removeAccount = useRpc(removeAccountRpc);

  const getAgyUsage = useRpc(agyUsageRpc);
  const startAgyLogin = useRpc(agyStartLoginRpc);
  const completeAgyLogin = useRpc(agyCompleteLoginRpc);
  const cancelAgyLogin = useRpc(agyCancelLoginRpc);
  const disconnectAgy = useRpc(agyDisconnectRpc);
  const setActiveAgy = useRpc(agySetActiveAccountRpc);

  const agyLink = account.antigravity;
  const agyConnected = Boolean(agyLink?.connected);

  const usageQuery = useQuery({
    queryKey: ["antigravitly", "usage", account.id],
    queryFn: () => getUsage({ id: account.id }),
    enabled: account.connected && account.activity?.status !== "running",
    staleTime: 60_000,
    refetchInterval: 300_000,
    retry: false,
  });

  const agyUsageQuery = useQuery({
    queryKey: ["antigravitly", "agy-usage", account.id],
    queryFn: () => getAgyUsage({ accountId: account.id }),
    enabled: agyAvailable && agyConnected,
    staleTime: 60_000,
    refetchInterval: 300_000,
    retry: false,
  });

  const refreshMutation = useMutation({
    mutationFn: async () => {
      await refreshAccount({ id: account.id });
      const [freshWeb, freshAgy] = await Promise.all([
        getUsage({ id: account.id, force: true }).catch(() => null),
        agyAvailable && agyConnected
          ? getAgyUsage({ accountId: account.id, force: true }).catch(() => null)
          : Promise.resolve(null),
      ]);
      return { freshWeb, freshAgy };
    },
    onSuccess: ({ freshWeb, freshAgy }) => {
      setCardError("");
      if (freshWeb) {
        queryClient.setQueryData(["antigravitly", "usage", account.id], freshWeb);
      } else {
        void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
      }
      if (freshAgy) {
        queryClient.setQueryData(["antigravitly", "agy-usage", account.id], freshAgy);
      } else if (agyConnected) {
        void queryClient.invalidateQueries({ queryKey: ["antigravitly", "agy-usage", account.id] });
      }
      toast.show(`Refreshed ${account.label}.`, { variant: "success" });
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const reconnectMutation = useMutation({
    mutationFn: (opts?: { checkOnly?: boolean }) =>
      reconnectAccount({ id: account.id, checkOnly: opts?.checkOnly }),
    onSuccess: (res) => {
      if (res.reconnected) {
        setBrowserLoginState(null);
        setShowCurlReconnect(false);
        setCardError("");
        void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
        toast.show(`Reconnected ${account.label}.`, { variant: "success" });
        onChanged();
        return;
      }
      if (res.needsBrowserLogin && res.loginUrl) {
        setCardError("");
        const canPollLocalBrowser =
          account.source.kind === "browser" &&
          res.browserAutoExtractSupported !== false &&
          (hostPlatform === "darwin" || hostPlatform === "linux");
        if (!canPollLocalBrowser) {
          setBrowserLoginState(null);
          setShowCurlReconnect(true);
          toast.show(
            res.reason ||
              "Paste fresh Copy as cURL cookies below or use One-Click Sync from a connected host above.",
            { variant: "info" },
          );
          onChanged();
          return;
        }
        if (!res.launchedBrowser) {
          void openExternalUrl(res.loginUrl);
        }
        setBrowserLoginState({
          loginUrl: res.loginUrl,
          launchedBrowser: res.launchedBrowser,
          reason: res.reason,
          startedAt: Date.now(),
        });
        toast.show(
          res.launchedBrowser
            ? `Opened ${
                account.source.kind === "browser" ? account.source.browserName : "your browser"
              } to sign in as ${account.email}. Waiting for sign-in...`
            : `Opened browser sign-in for ${account.email}. Return here once signed in.`,
          { variant: "info" },
        );
        onChanged();
        return;
      }
      setCardError(res.reason || "Could not reconnect this account.");
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  useEffect(() => {
    if (account.connected && browserLoginState) {
      setBrowserLoginState(null);
    }
  }, [account.connected, browserLoginState]);

  useEffect(() => {
    if (!browserLoginState || account.connected) return;
    let cancelled = false;
    let inFlight = false;
    const startedAt = browserLoginState.startedAt;
    const poll = () => {
      if (cancelled || inFlight) return;
      if (Date.now() - startedAt > 180_000) {
        clearInterval(timer);
        return;
      }
      inFlight = true;
      void reconnectAccount({ id: account.id, checkOnly: true })
        .then((res) => {
          if (cancelled || !res.reconnected) return;
          setBrowserLoginState(null);
          setCardError("");
          void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
          toast.show(`Reconnected ${account.label}.`, { variant: "success" });
          onChanged();
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    const timer = setInterval(poll, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [browserLoginState, account.connected, account.id, account.label, onChanged, queryClient, reconnectAccount, toast]);

  const curlReconnectMutation = useMutation({
    mutationFn: () =>
      importCurl({
        rawInput: curlReconnectText.trim(),
        slot: account.source.slot,
        email: account.email,
        label: account.label,
        replaceAccountId: account.id,
      }),
    onSuccess: () => {
      setCardError("");
      setCurlReconnectText("");
      setShowCurlReconnect(false);
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
      toast.show(`Reconnected ${account.label} via cURL.`, { variant: "success" });
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  type AccountsCachePayload = {
    accounts: AccountSummary[];
    defaultAccountId: string | null;
    defaultAccountUpdatedAt?: number;
    activeAgyAccountId: string | null;
    activeAgyAccountUpdatedAt?: number;
  };

  const setDefaultMutation = useMutation({
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: ["antigravitly", "accounts"] });
      const prev = queryClient.getQueryData<AccountsCachePayload>(["antigravitly", "accounts"]);
      queryClient.setQueryData<AccountsCachePayload>(["antigravitly", "accounts"], (cur) =>
        cur
          ? {
              ...cur,
              defaultAccountId: account.id,
              defaultAccountUpdatedAt: Math.max(Date.now(), (cur.defaultAccountUpdatedAt ?? 0) + 1),
              accounts: cur.accounts.map((a) => ({ ...a, isDefault: a.id === account.id })),
            }
          : cur,
      );
      return { prev };
    },
    mutationFn: () => setDefault({ id: account.id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      broadcastAccountSelection({
        kind: "gemini-web",
        provider: "antigravitly",
        accountId: account.id,
        context: "default",
      });
      toast.show(`${account.label} is now the default Gemini account.`, {
        variant: "success",
      });
      onChanged();
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["antigravitly", "accounts"], ctx.prev);
      setCardError(cleanRpcError(err));
    },
  });

  const updateMutation = useMutation({
    mutationFn: (patch: { label?: string; defaultModelId?: string }) =>
      updateAccount({ id: account.id, ...patch }),
    onSuccess: () => {
      setCardError("");
      setEditingLabel(false);
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const disconnectMutation = useMutation({
    mutationFn: () => disconnectAccount({ id: account.id }),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: ["antigravitly", "usage", account.id] });
      toast.show(`Cleared Gemini Web sign-in for ${account.label}.`, { variant: "info" });
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const removeMutation = useMutation({
    mutationFn: () => removeAccount({ id: account.id }),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: ["antigravitly", "usage", account.id] });
      queryClient.removeQueries({ queryKey: ["antigravitly", "agy-usage", account.id] });
      toast.show(`Removed ${account.label}.`, { variant: "info" });
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const agyStartMut = useMutation({
    mutationFn: () => startAgyLogin({ accountId: account.id }),
    onSuccess: (res) => {
      setCardError("");
      if (res.alreadySignedInEmail) {
        setAgyAuthUrl(null);
        toast.show(`Antigravity is already linked to ${res.alreadySignedInEmail}.`, {
          variant: "success",
        });
        onChanged();
      } else {
        setAgyAuthUrl(res.authUrl);
        setAgyCodeDraft("");
      }
    },
    onError: (err) => {
      const msg = cleanRpcError(err);
      if (/not installed/i.test(msg)) {
        onRequestInstallAgy();
        return;
      }
      setCardError(msg);
    },
  });

  const agyCompleteMut = useMutation({
    mutationFn: () =>
      completeAgyLogin({ accountId: account.id, codeOrUrl: agyCodeDraft.trim() }),
    onSuccess: (res) => {
      setCardError("");
      setAgyAuthUrl(null);
      setAgyCodeDraft("");
      if (res.usage) {
        queryClient.setQueryData(["antigravitly", "agy-usage", account.id], res.usage);
      } else {
        void queryClient.invalidateQueries({ queryKey: ["antigravitly", "agy-usage", account.id] });
      }
      toast.show(`Connected Antigravity for ${res.signedInEmail}.`, { variant: "success" });
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const agyCancelMut = useMutation({
    mutationFn: () => cancelAgyLogin({ accountId: account.id }),
    onSuccess: () => {
      setAgyAuthUrl(null);
      setAgyCodeDraft("");
    },
  });

  const agyDisconnectMut = useMutation({
    mutationFn: () => disconnectAgy({ accountId: account.id }),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: ["antigravitly", "agy-usage", account.id] });
      toast.show(`Signed out isolated Antigravity account for ${account.label}.`, {
        variant: "info",
      });
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const agySetActiveMut = useMutation({
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: ["antigravitly", "accounts"] });
      const prev = queryClient.getQueryData<AccountsCachePayload>(["antigravitly", "accounts"]);
      const nextActiveAgyId = account.antigravity?.mode === "system" ? null : account.id;
      queryClient.setQueryData<AccountsCachePayload>(["antigravitly", "accounts"], (cur) =>
        cur
          ? {
              ...cur,
              activeAgyAccountId: nextActiveAgyId,
              activeAgyAccountUpdatedAt: Math.max(
                Date.now(),
                (cur.activeAgyAccountUpdatedAt ?? 0) + 1,
              ),
              accounts: cur.accounts.map((a) =>
                a.antigravity
                  ? { ...a, antigravity: { ...a.antigravity, isActiveForAgy: a.id === account.id } }
                  : a,
              ),
            }
          : cur,
      );
      return { prev };
    },
    mutationFn: () => setActiveAgy({ accountId: account.id }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      broadcastAccountSelection({
        kind: "antigravity",
        provider: "antigravity",
        accountId: account.id,
        context: "default",
      });
      toast.show(`${account.label} is now the default Antigravity account.`, {
        variant: "success",
      });
      onChanged();
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["antigravitly", "accounts"], ctx.prev);
      setCardError(cleanRpcError(err));
    },
  });

  const isBusy =
    account.activity?.status === "running" ||
    refreshMutation.isPending ||
    reconnectMutation.isPending ||
    curlReconnectMutation.isPending ||
    disconnectMutation.isPending ||
    removeMutation.isPending;

  const badge = healthPresentation(account);
  const sourceSummary =
    account.source.kind === "browser"
      ? `${account.source.browserName} · ${
          account.source.profileName !== account.source.profileDir
            ? `${account.source.profileName} (${account.source.profileDir})`
            : account.source.profileDir
        } · Slot u/${account.source.slot}`
      : `Imported via Copy as cURL · Slot u/${account.source.slot}`;

  return (
    <View
      style={{
        padding: compact ? 14 : 16,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: account.isDefault ? colors.accent : colors.border,
        backgroundColor: colors.surface1,
        gap: 12,
      }}
    >
      {/* Header: Name, Email, Health & Active Badges */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: compact ? "flex-start" : "center",
          gap: 8,
        }}
      >
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={{ color: colors.foreground, fontSize: sizes.lg, fontWeight: "700" }}>
            {account.label}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
            {account.email}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
            {sourceSummary}
            {account.lastSyncedAt ? ` · Synced ${formatRelativeTime(account.lastSyncedAt)}` : ""}
          </Text>
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {account.isDefault ? (
            <StatusBadge label="Default Gemini" tone="accent" theme={theme} />
          ) : null}
          {agyLink?.isActiveForAgy ? (
            <StatusBadge label="Active Antigravity" tone="accent" theme={theme} />
          ) : null}
          <StatusBadge label={badge.label} tone={badge.tone} theme={theme} />
        </View>
      </View>

      {/* Inline Rename Editor */}
      {editingLabel ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <TextInput
            accessibilityLabel="Account display name"
            value={labelDraft}
            onChangeText={setLabelDraft}
            placeholder="Display name"
            placeholderTextColor={colors.foregroundMuted}
            style={{
              flex: 1,
              minWidth: 160,
              color: colors.foreground,
              backgroundColor: colors.surface0,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 8,
              paddingHorizontal: 10,
              paddingVertical: 7,
              fontSize: sizes.sm,
            }}
          />
          <ActionButton
            label="Save"
            icon="Check"
            variant="primary"
            disabled={!labelDraft.trim() || updateMutation.isPending}
            onPress={() => updateMutation.mutate({ label: labelDraft.trim() })}
            theme={theme}
          />
          <ActionButton
            label="Cancel"
            onPress={() => {
              setLabelDraft(account.label);
              setEditingLabel(false);
            }}
            theme={theme}
          />
        </View>
      ) : null}

      {/* Account Error / Activity Diagnostic */}
      {cardError ? <CalloutBanner message={cardError} tone="danger" theme={theme} /> : null}
      {!cardError && account.lastError ? (
        <CalloutBanner
          message={account.lastError.message}
          tone={account.health === "expired" ? "warning" : "danger"}
          theme={theme}
        />
      ) : null}

      {/* Dual Quota Panels: Antigravity (`agy`) + Gemini Web */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          gap: 10,
        }}
      >
        {/* Gemini Web Quota Box */}
        {account.connected ? (
          <View
            style={{
              flex: 1,
              padding: 12,
              borderRadius: 10,
              backgroundColor: colors.surface0,
              borderWidth: 1,
              borderColor: colors.border,
              gap: 10,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
                Gemini Quota
                {usageQuery.data?.planLabel ? ` · ${usageQuery.data.planLabel}` : ""}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                {usageQuery.isFetching
                  ? "Checking..."
                  : usageQuery.data
                    ? `Checked ${formatRelativeTime(usageQuery.data.checkedAt)}`
                    : ""}
              </Text>
            </View>

            {usageQuery.data?.windows.map((win) => (
              <QuotaBar
                key={win.kind}
                label={win.label}
                fractionUsed={win.fractionUsed}
                resetsAt={win.resetsAt}
                displayMode={quotaDisplayMode}
                theme={theme}
              />
            ))}

            {usageQuery.isError ? (
              <Text style={{ color: colors.statusWarning, fontSize: sizes.sm, lineHeight: 19 }}>
                {cleanRpcError(usageQuery.error)}
              </Text>
            ) : null}

            {usageQuery.isPending && !usageQuery.data ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                Loading Gemini Web usage windows...
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Antigravity (`agy`) Quota Box */}
        <View
          style={{
            flex: 1,
            padding: 12,
            borderRadius: 10,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
            gap: 10,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
              Antigravity Quota
              {agyLink?.mode === "system"
                ? " · System Login"
                : agyLink?.mode === "isolated"
                  ? " · Multi-Account"
                  : ""}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
              {agyChecking
                ? "Checking agy CLI..."
                : !agyAvailable
                  ? "agy CLI not installed"
                  : agyConnected
                    ? agyUsageQuery.isFetching
                      ? "Checking..."
                      : agyUsageQuery.data
                        ? `Checked ${formatRelativeTime(agyUsageQuery.data.checkedAt)}`
                        : ""
                    : "Not connected"}
            </Text>
          </View>

          {agyChecking ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
              Checking Antigravity CLI availability on host...
            </Text>
          ) : !agyAvailable ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 18 }}>
                Antigravity CLI (agy) is required to sign in and track Antigravity quotas for{" "}
                {account.email}. Review and approve installing agy before starting login.
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <ActionButton
                  label="Connect Antigravity"
                  icon="KeyRound"
                  variant="primary"
                  onPress={onRequestInstallAgy}
                  theme={theme}
                />
              </View>
            </View>
          ) : agyConnected ? (
              <>
                {agyUsageQuery.data?.windows.map((win) => (
                  <QuotaBar
                    key={win.id}
                    label={win.label}
                    fractionUsed={win.fractionUsed}
                    resetsAt={win.resetsAt}
                    displayMode={quotaDisplayMode}
                    theme={theme}
                  />
                ))}

                {agyUsageQuery.isError ? (
                  <Text style={{ color: colors.statusWarning, fontSize: sizes.sm, lineHeight: 19 }}>
                    {cleanRpcError(agyUsageQuery.error)}
                  </Text>
                ) : null}

                {agyUsageQuery.isPending && !agyUsageQuery.data ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    Loading Antigravity quota...
                  </Text>
                ) : null}

                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                  {!agyLink?.isActiveForAgy ? (
                    <ActionButton
                      label={agySetActiveMut.isPending ? "Switching..." : "Use for Antigravity"}
                      icon="ArrowLeftRight"
                      disabled={agySetActiveMut.isPending}
                      onPress={() => agySetActiveMut.mutate()}
                      theme={theme}
                    />
                  ) : null}
                  {agyLink?.mode === "isolated" ? (
                    <ActionButton
                      label="Sign Out Antigravity"
                      icon="LogOut"
                      disabled={agyDisconnectMut.isPending}
                      onPress={() => agyDisconnectMut.mutate()}
                      theme={theme}
                    />
                  ) : null}
                </View>
              </>
            ) : agyAuthUrl ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 18 }}>
                  1. Open Google Sign-In and choose {account.email}.{"\n"}
                  2. After redirecting to antigravity.google/oauth-callback, copy the authorization
                  code or full URL and paste it below.
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <ActionButton
                    label="Open Google Sign-In"
                    icon="ExternalLink"
                    variant="primary"
                    onPress={() => {
                      void openExternalUrl(agyAuthUrl);
                    }}
                    theme={theme}
                  />
                  <ActionButton
                    label="Copy URL"
                    icon="Copy"
                    onPress={() => {
                      void copyText(agyAuthUrl)
                        .then(() => toast.show("Copied sign-in URL.", { variant: "success" }))
                        .catch(() => toast.error("Clipboard unavailable."));
                    }}
                    theme={theme}
                  />
                </View>
                <TextInput
                  accessibilityLabel="Antigravity authorization code or callback URL"
                  value={agyCodeDraft}
                  onChangeText={setAgyCodeDraft}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="Paste authorization code or full callback URL"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.surface1,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    fontSize: sizes.code,
                  }}
                />
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <ActionButton
                    label={agyCompleteMut.isPending ? "Signing In..." : "Complete Sign-In"}
                    icon="Check"
                    variant="primary"
                    disabled={!agyCodeDraft.trim() || agyCompleteMut.isPending}
                    onPress={() => agyCompleteMut.mutate()}
                    theme={theme}
                  />
                  <ActionButton
                    label="Cancel"
                    onPress={() => agyCancelMut.mutate()}
                    theme={theme}
                  />
                </View>
              </View>
            ) : (
              <View style={{ gap: 8 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 18 }}>
                  Authorize Antigravity CLI (agy) for {account.email} to track its Gemini & Claude
                  quotas alongside Gemini Web and switch Antigravity sessions to this account.
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <ActionButton
                    label={agyStartMut.isPending ? "Preparing Sign-In..." : "Connect Antigravity"}
                    icon="KeyRound"
                    variant="primary"
                    disabled={agyStartMut.isPending}
                    onPress={() => agyStartMut.mutate()}
                    theme={theme}
                  />
                </View>
              </View>
            )}
          </View>
      </View>

      {/* Hydrated Available Models */}
      {account.availableModels.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, fontWeight: "600" }}>
            Gemini Web Models (click to set account default)
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {account.availableModels.map((model) => {
              const isSelected = model.id === account.defaultModelId;
              return (
                <Pressable
                  key={model.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isSelected }}
                  disabled={updateMutation.isPending}
                  onPress={() => {
                    if (!isSelected) updateMutation.mutate({ defaultModelId: model.id });
                  }}
                  style={{
                    paddingVertical: 5,
                    paddingHorizontal: 10,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: isSelected ? colors.accent : colors.border,
                    backgroundColor: isSelected ? colors.accent : colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: isSelected ? colors.accentForeground : colors.foreground,
                      fontSize: sizes.sm,
                      fontWeight: isSelected ? "600" : "400",
                    }}
                  >
                    {model.title}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Quick Actions Row */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {account.connected ? (
          <ActionButton
            label={refreshMutation.isPending ? "Refreshing..." : "Refresh"}
            icon="RefreshCw"
            disabled={isBusy}
            onPress={() => refreshMutation.mutate()}
            theme={theme}
          />
        ) : null}

        <ActionButton
          label={reconnectMutation.isPending ? "Reconnecting..." : "Reconnect"}
          icon="RotateCcw"
          variant={!account.connected ? "primary" : "secondary"}
          disabled={isBusy}
          onPress={() => {
            if (account.source.kind === "curl") {
              setShowCurlReconnect((prev) => !prev);
              setCardError("");
            } else {
              reconnectMutation.mutate({});
            }
          }}
          theme={theme}
        />

        {account.connected && !account.isDefault ? (
          <ActionButton
            label="Switch Account (Set Default)"
            icon="ArrowLeftRight"
            disabled={isBusy || setDefaultMutation.isPending}
            onPress={() => setDefaultMutation.mutate()}
            theme={theme}
          />
        ) : null}

        <ActionButton
          label="Rename"
          icon="Pencil"
          disabled={isBusy}
          onPress={() => {
            setLabelDraft(account.label);
            setEditingLabel((prev) => !prev);
          }}
          theme={theme}
        />

        {account.connected ? (
          <ActionButton
            label="Disconnect"
            icon="Unplug"
            disabled={isBusy}
            onPress={() => disconnectMutation.mutate()}
            theme={theme}
          />
        ) : null}

        <ActionButton
          label="Remove"
          icon="Trash2"
          variant="danger"
          disabled={isBusy}
          onPress={() => setConfirmRemove(true)}
          theme={theme}
        />
      </View>

      {/* Inline Browser Login Fallback Panel */}
      {browserLoginState && !account.connected ? (
        <View
          style={{
            padding: 12,
            borderRadius: 10,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.accent,
            gap: 8,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
            Complete Browser Sign-In for {account.email}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 19 }}>
            {account.source.kind === "browser"
              ? `Automatic cookie sync could not refresh this session (${browserLoginState.reason ?? "Google redirected to sign-in"}). Sign in to Gemini Web as ${account.email} in ${account.source.browserName} (${account.source.profileName}) — Antigravitly is checking automatically every few seconds and will reconnect as soon as sign-in completes.`
              : `Sign in to Gemini Web as ${account.email} in your browser, then paste fresh Copy as cURL cookies below.`}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {account.source.kind === "browser" ? (
              <ActionButton
                label={reconnectMutation.isPending ? "Checking..." : "Complete Reconnect"}
                icon="Check"
                variant="primary"
                disabled={reconnectMutation.isPending}
                onPress={() => reconnectMutation.mutate({ checkOnly: true })}
                theme={theme}
              />
            ) : null}
            <ActionButton
              label="Open Google Sign-In"
              icon="ExternalLink"
              variant={account.source.kind === "curl" ? "primary" : "secondary"}
              onPress={() => {
                void openExternalUrl(browserLoginState.loginUrl);
              }}
              theme={theme}
            />
            <ActionButton
              label="Copy URL"
              icon="Copy"
              onPress={() => {
                void copyText(browserLoginState.loginUrl)
                  .then(() => toast.show("Copied Google Sign-In URL.", { variant: "success" }))
                  .catch(() => toast.error("Clipboard unavailable."));
              }}
              theme={theme}
            />
            <ActionButton
              label="Use Copy as cURL"
              icon="KeyRound"
              onPress={() => {
                setBrowserLoginState(null);
                setShowCurlReconnect(true);
              }}
              theme={theme}
            />
            <ActionButton
              label="Cancel"
              onPress={() => setBrowserLoginState(null)}
              theme={theme}
            />
          </View>
        </View>
      ) : null}

      {/* Inline Reconnect via cURL panel */}
      {showCurlReconnect ? (
        <View
          style={{
            padding: 12,
            borderRadius: 10,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
            gap: 8,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
            Reconnect {account.email} (Slot u/{account.source.slot}) via Copy as cURL
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
            Sign in at gemini.google.com as {account.email}, then paste a fresh Copy as cURL
            command or Cookie header below.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label="Open Gemini in Browser"
              icon="ExternalLink"
              onPress={() => {
                void openExternalUrl(
                  `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(account.email)}&continue=${encodeURIComponent("https://gemini.google.com/app")}`,
                );
              }}
              theme={theme}
            />
          </View>
          <TextInput
            accessibilityLabel="Fresh Copy as cURL command"
            value={curlReconnectText}
            onChangeText={setCurlReconnectText}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="curl 'https://gemini.google.com/...' -H 'cookie: ...'"
            placeholderTextColor={colors.foregroundMuted}
            style={{
              color: colors.foreground,
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
              minHeight: 84,
              fontSize: sizes.code,
              textAlignVertical: "top",
            }}
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label={curlReconnectMutation.isPending ? "Saving..." : "Update Session"}
              icon="Check"
              variant="primary"
              disabled={!curlReconnectText.trim() || curlReconnectMutation.isPending}
              onPress={() => curlReconnectMutation.mutate()}
              theme={theme}
            />
            <ActionButton
              label="Cancel"
              onPress={() => {
                setShowCurlReconnect(false);
                setCurlReconnectText("");
              }}
              theme={theme}
            />
          </View>
        </View>
      ) : null}

      {/* Remove Confirmation */}
      {confirmRemove ? (
        <CalloutBanner
          title={`Remove ${account.label}?`}
          message="This deletes the saved Gemini Web cookies and any isolated Antigravity token stored for this account in Paseo."
          tone="danger"
          theme={theme}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
            <ActionButton
              label={removeMutation.isPending ? "Removing..." : "Confirm Remove"}
              icon="Trash2"
              variant="danger"
              disabled={removeMutation.isPending}
              onPress={() => removeMutation.mutate()}
              theme={theme}
            />
            <ActionButton label="Cancel" onPress={() => setConfirmRemove(false)} theme={theme} />
          </View>
        </CalloutBanner>
      ) : null}
    </View>
  );
}
