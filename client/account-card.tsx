import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, TextInput, View } from "react-native";
import {
  agyCancelLoginRpc,
  agyCompleteLoginRpc,
  agyDisconnectRpc,
  agySetActiveAccountRpc,
  agyStartLoginRpc,
  agyUsageRpc,
  disconnectAccountRpc,
  geminiCancelLoginRpc,
  geminiCompleteLoginRpc,
  geminiLoginStatusRpc,
  geminiStartLoginRpc,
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
  persistentLoginSupported?: boolean;
  persistentBrowserName?: string | null;
  onRequestInstallAgy: () => void;
  onChanged: () => void;
}

function alertBadgePresentation(account: AccountSummary): { label: string; tone: BadgeTone } | null {
  if (account.activity?.status === "running") {
    return { label: "Working...", tone: "accent" };
  }
  switch (account.health) {
    case "expired":
      return { label: "Gemini Expired", tone: "warning" };
    case "error":
      return { label: "Attention Needed", tone: "danger" };
    default:
      return null;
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
  quotaDisplayMode,
  agyAvailable,
  agyChecking = false,
  persistentLoginSupported = false,
  persistentBrowserName = null,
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
  const [geminiLoginSession, setGeminiLoginSession] = useState<{
    sessionId: string;
    browserName: string;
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

  const startGeminiLogin = useRpc(geminiStartLoginRpc);
  const getGeminiLoginStatus = useRpc(geminiLoginStatusRpc);
  const completeGeminiLogin = useRpc(geminiCompleteLoginRpc);
  const cancelGeminiLogin = useRpc(geminiCancelLoginRpc);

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
      if (account.connected) {
        await refreshAccount({ id: account.id });
      }
      const [freshWeb, freshAgy] = await Promise.all([
        account.connected ? getUsage({ id: account.id, force: true }).catch(() => null) : Promise.resolve(null),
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
      } else if (account.connected) {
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
    mutationFn: () => reconnectAccount({ id: account.id }),
    onSuccess: (res) => {
      if (res.reconnected) {
        setShowCurlReconnect(false);
        setCardError("");
        void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
        toast.show(`Reconnected Gemini for ${account.label}.`, { variant: "success" });
        onChanged();
        return;
      }
      if (persistentLoginSupported) {
        geminiStartMut.mutate();
        return;
      }
      setShowCurlReconnect(true);
      setCardError(res.reason || "Sign-in expired. Paste fresh Copy as cURL cookies or sync from a connected host.");
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const geminiStartMut = useMutation({
    mutationFn: () => startGeminiLogin({ accountId: account.id }),
    onSuccess: (res) => {
      setCardError("");
      setShowCurlReconnect(false);
      if (res.status === "connected") {
        setGeminiLoginSession(null);
        void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
        toast.show(`Connected persistent Gemini session for ${account.label}.`, {
          variant: "success",
        });
        onChanged();
        return;
      }
      setGeminiLoginSession({
        sessionId: res.sessionId,
        browserName: res.browserName,
      });
      toast.show(
        `Opened ${res.browserName} to sign in once as ${account.email}.`,
        { variant: "info" },
      );
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const geminiCompleteMut = useMutation({
    mutationFn: () => {
      if (!geminiLoginSession) throw new Error("No active Gemini sign-in window.");
      return completeGeminiLogin({ sessionId: geminiLoginSession.sessionId });
    },
    onSuccess: () => {
      setCardError("");
      setGeminiLoginSession(null);
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
      toast.show(`Connected persistent Gemini session for ${account.label}.`, {
        variant: "success",
      });
      onChanged();
    },
    onError: (err) => setCardError(cleanRpcError(err)),
  });

  const geminiCancelMut = useMutation({
    mutationFn: () => {
      if (!geminiLoginSession) return Promise.resolve({ accepted: true as const });
      return cancelGeminiLogin({ sessionId: geminiLoginSession.sessionId });
    },
    onSuccess: () => {
      setGeminiLoginSession(null);
    },
  });

  useEffect(() => {
    if (!geminiLoginSession) return;
    let cancelled = false;
    let inFlight = false;
    const { sessionId } = geminiLoginSession;

    const timer = setInterval(() => {
      if (cancelled || inFlight) return;
      inFlight = true;
      void getGeminiLoginStatus({ sessionId })
        .then((res) => {
          if (cancelled) return;
          if (res.status === "connected") {
            setGeminiLoginSession(null);
            setCardError("");
            void queryClient.invalidateQueries({ queryKey: ["antigravitly", "usage", account.id] });
            toast.show(`Connected persistent Gemini session for ${account.label}.`, {
              variant: "success",
            });
            onChanged();
          } else if (res.status === "error") {
            setGeminiLoginSession(null);
            setCardError(res.error || "Gemini sign-in did not complete.");
            onChanged();
          } else if (res.status === "canceled") {
            setGeminiLoginSession(null);
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    }, 1500);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [geminiLoginSession, account.id, account.label, getGeminiLoginStatus, onChanged, queryClient, toast]);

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
      toast.show(`Connected Gemini for ${account.label} via cURL.`, { variant: "success" });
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
      toast.show(`${account.label} is now the active Gemini account.`, {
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
    mutationFn: (patch: { label?: string }) => updateAccount({ id: account.id, ...patch }),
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
      setGeminiLoginSession(null);
      queryClient.removeQueries({ queryKey: ["antigravitly", "usage", account.id] });
      toast.show(`Signed out Gemini for ${account.label}.`, { variant: "info" });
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
      toast.show(`${account.label} is now the active Antigravity account.`, {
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
    geminiStartMut.isPending ||
    geminiCompleteMut.isPending ||
    curlReconnectMutation.isPending ||
    disconnectMutation.isPending ||
    removeMutation.isPending;

  const alertBadge = alertBadgePresentation(account);
  const isHighlighted = (account.isDefault && account.connected) || Boolean(agyLink?.isActiveForAgy);

  const geminiModeLabel = !account.connected
    ? ""
    : usageQuery.data?.planLabel
      ? ` · ${usageQuery.data.planLabel}`
      : account.source.kind === "persistent"
        ? " · Persistent"
        : account.source.kind === "browser"
          ? " · Browser"
          : " · cURL";

  const sourceSummary =
    account.source.kind === "persistent"
      ? `Persistent Gemini (${account.source.browserName})`
      : account.source.kind === "browser"
        ? `${account.source.browserName} · ${
            account.source.profileName !== account.source.profileDir
              ? `${account.source.profileName} (${account.source.profileDir})`
              : account.source.profileDir
          } · Slot u/${account.source.slot}`
        : account.connected
          ? `Session cookies · Slot u/${account.source.slot}`
          : "Google Account";

  return (
    <View
      style={{
        padding: compact ? 14 : 16,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: isHighlighted ? colors.accent : colors.border,
        backgroundColor: colors.surface1,
        gap: 12,
      }}
    >
      {/* Header: Name, Email, Symmetric Active Badges */}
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
          {account.isDefault && account.connected ? (
            <StatusBadge label="Active Gemini" tone="accent" theme={theme} />
          ) : null}
          {agyLink?.isActiveForAgy ? (
            <StatusBadge label="Active Antigravity" tone="accent" theme={theme} />
          ) : null}
          {alertBadge ? (
            <StatusBadge label={alertBadge.label} tone={alertBadge.tone} theme={theme} />
          ) : null}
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

      {/* Symmetric Dual Quota Panels: Gemini + Antigravity */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          gap: 10,
        }}
      >
        {/* Gemini Quota Box (1:1 mirror of Antigravity Quota Box) */}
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
              Gemini Quota{geminiModeLabel}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
              {geminiLoginSession
                ? "Signing in..."
                : account.connected
                  ? usageQuery.isFetching
                    ? "Checking..."
                    : usageQuery.data
                      ? `Checked ${formatRelativeTime(usageQuery.data.checkedAt)}`
                      : ""
                  : account.health === "expired"
                    ? "Session expired"
                    : "Not connected"}
            </Text>
          </View>

          {geminiLoginSession ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 18 }}>
                Sign in once as {account.email} in the {geminiLoginSession.browserName} window.
                Antigravitly saves an isolated persistent profile and closes the window
                automatically once Gemini loads.
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <ActionButton
                  label={geminiCompleteMut.isPending ? "Completing..." : "Complete Sign-In"}
                  icon="Check"
                  variant="primary"
                  disabled={geminiCompleteMut.isPending}
                  onPress={() => geminiCompleteMut.mutate()}
                  theme={theme}
                />
                <ActionButton
                  label="Cancel"
                  disabled={geminiCancelMut.isPending}
                  onPress={() => geminiCancelMut.mutate()}
                  theme={theme}
                />
              </View>
            </View>
          ) : account.connected ? (
            <>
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
                  Loading Gemini quota...
                </Text>
              ) : null}

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                {!account.isDefault ? (
                  <ActionButton
                    label={setDefaultMutation.isPending ? "Switching..." : "Use for Gemini"}
                    icon="ArrowLeftRight"
                    disabled={isBusy || setDefaultMutation.isPending}
                    onPress={() => setDefaultMutation.mutate()}
                    theme={theme}
                  />
                ) : null}
                {account.source.kind !== "persistent" && persistentLoginSupported ? (
                  <ActionButton
                    label={geminiStartMut.isPending ? "Opening..." : "Make Persistent"}
                    icon="KeyRound"
                    disabled={isBusy}
                    onPress={() => geminiStartMut.mutate()}
                    theme={theme}
                  />
                ) : null}
                <ActionButton
                  label="Sign Out Gemini"
                  icon="LogOut"
                  disabled={isBusy}
                  onPress={() => disconnectMutation.mutate()}
                  theme={theme}
                />
              </View>
            </>
          ) : (
            <View style={{ gap: 8 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 18 }}>
                {persistentLoginSupported
                  ? `Sign in once for ${account.email} using an isolated ${persistentBrowserName ?? "Chromium"} profile so Gemini stays permanently signed in across restarts and sleep.`
                  : `Connect Gemini for ${account.email} via One-Click Sync from a desktop host above or Copy as cURL below.`}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {persistentLoginSupported ? (
                  <ActionButton
                    label={geminiStartMut.isPending ? "Opening..." : "Connect Gemini"}
                    icon="KeyRound"
                    variant="primary"
                    disabled={isBusy}
                    onPress={() => geminiStartMut.mutate()}
                    theme={theme}
                  />
                ) : (
                  <ActionButton
                    label="Connect via cURL"
                    icon="KeyRound"
                    variant="primary"
                    disabled={isBusy}
                    onPress={() => {
                      setShowCurlReconnect((prev) => !prev);
                      setCardError("");
                    }}
                    theme={theme}
                  />
                )}
                {account.health === "expired" && account.source.kind === "persistent" ? (
                  <ActionButton
                    label={reconnectMutation.isPending ? "Refreshing..." : "Refresh Session"}
                    icon="RotateCcw"
                    disabled={isBusy}
                    onPress={() => reconnectMutation.mutate()}
                    theme={theme}
                  />
                ) : null}
                {persistentLoginSupported ? (
                  <ActionButton
                    label="Copy as cURL"
                    icon="Terminal"
                    disabled={isBusy}
                    onPress={() => {
                      setShowCurlReconnect((prev) => !prev);
                      setCardError("");
                    }}
                    theme={theme}
                  />
                ) : null}
              </View>
            </View>
          )}
        </View>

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
                quotas alongside Gemini and switch Antigravity sessions to this account.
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

      {/* Shared Card Actions Row */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {account.connected || agyConnected ? (
          <ActionButton
            label={refreshMutation.isPending ? "Refreshing..." : "Refresh"}
            icon="RefreshCw"
            disabled={isBusy}
            onPress={() => refreshMutation.mutate()}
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

        <ActionButton
          label="Remove"
          icon="Trash2"
          variant="danger"
          disabled={isBusy}
          onPress={() => setConfirmRemove(true)}
          theme={theme}
        />
      </View>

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
            Connect Gemini for {account.email} via Copy as cURL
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
          message="This deletes the saved Gemini persistent profile/cookies and any isolated Antigravity token stored for this account in Paseo."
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
