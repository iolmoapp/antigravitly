import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { SettingsSelect, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  agyCancelLoginRpc,
  agyCancelStandaloneLoginRpc,
  agyCompleteLoginRpc,
  agyCompleteStandaloneLoginRpc,
  agyStartLoginRpc,
  agyStartStandaloneLoginRpc,
  connectBrowserAccountsRpc,
  geminiCancelLoginRpc,
  geminiCompleteLoginRpc,
  geminiLoginStatusRpc,
  geminiStartLoginRpc,
  getProfileScanRpc,
  importCurlAccountRpc,
  inspectCurlRpc,
  listBrowsersRpc,
  scanBrowserProfileRpc,
  type AccountSummary,
  type BrowserId,
  type CurlInspectResult,
  type HostPlatform,
} from "../shared/contracts";
import { defaultAccountLabel } from "../shared/email";
import type { RegisteredAntigravitlyHost } from "./host-registry";
import { ActionButton, CalloutBanner, StatusBadge, cleanRpcError, fontSizes } from "./ui-helpers";

type WizardMode = "persistent" | "host_sync" | "agy_oauth" | "browser" | "curl";

interface ConnectionWizardProps {
  theme: PluginTheme;
  compact: boolean;
  platform: HostPlatform;
  agyAvailable: boolean;
  persistentLoginSupported?: boolean;
  persistentBrowserName?: string | null;
  peerHosts?: readonly RegisteredAntigravitlyHost[];
  onImportFromPeer?: (sourceServerId: string) => Promise<unknown>;
  onRequestInstallAgy: () => void;
  onConnected: () => void;
  onClose: () => void;
}

export function ConnectionWizard({
  theme,
  compact,
  platform,
  agyAvailable,
  persistentLoginSupported = false,
  persistentBrowserName = null,
  peerHosts = [],
  onImportFromPeer,
  onRequestInstallAgy,
  onConnected,
  onClose,
}: ConnectionWizardProps) {
  const colors = theme.colors;
  const sizes = fontSizes(theme);
  const toast = useToast();
  const queryClient = useQueryClient();

  const isDesktopAutoExtractHost = platform === "darwin" || platform === "linux";
  const initialMode: WizardMode = persistentLoginSupported
    ? "persistent"
    : peerHosts.length > 0
      ? "host_sync"
      : platform === "other"
        ? "agy_oauth"
        : isDesktopAutoExtractHost
          ? "browser"
          : "curl";

  const [mode, setMode] = useState<WizardMode>(initialMode);
  const [modeUserPicked, setModeUserPicked] = useState(false);
  const [persistentSession, setPersistentSession] = useState<{
    sessionId: string;
    browserName: string;
  } | null>(null);
  const [persistentLabel, setPersistentLabel] = useState("");
  const [selectedBrowserId, setSelectedBrowserId] = useState<BrowserId | "">("");
  const [selectedProfileDir, setSelectedProfileDir] = useState("");
  const [selectedSlots, setSelectedSlots] = useState<Record<string, { selected: boolean; label: string }>>({});

  const [curlInput, setCurlInput] = useState("");
  const [curlInspect, setCurlInspect] = useState<CurlInspectResult | null>(null);
  const [curlChosenSlot, setCurlChosenSlot] = useState("");
  const [curlLabel, setCurlLabel] = useState("");
  const [standaloneSessionId, setStandaloneSessionId] = useState<string | null>(null);
  const [standaloneAuthUrl, setStandaloneAuthUrl] = useState<string | null>(null);
  const [standaloneCode, setStandaloneCode] = useState("");
  const [standaloneLabel, setStandaloneLabel] = useState("");
  const [importingPeerId, setImportingPeerId] = useState<string | null>(null);
  const [pendingAgyAccounts, setPendingAgyAccounts] = useState<AccountSummary[]>([]);
  const [agyUrls, setAgyUrls] = useState<Record<string, string>>({});
  const [agyCodes, setAgyCodes] = useState<Record<string, string>>({});
  const [agyLinkedIds, setAgyLinkedIds] = useState<Record<string, boolean>>({});
  const [errorText, setErrorText] = useState("");

  const listBrowsers = useRpc(listBrowsersRpc);
  const startProfileScan = useRpc(scanBrowserProfileRpc);
  const getProfileScan = useRpc(getProfileScanRpc);
  const connectBrowser = useRpc(connectBrowserAccountsRpc);
  const inspectCurl = useRpc(inspectCurlRpc);
  const importCurl = useRpc(importCurlAccountRpc);
  const startAgyLogin = useRpc(agyStartLoginRpc);
  const completeAgyLogin = useRpc(agyCompleteLoginRpc);
  const cancelAgyLogin = useRpc(agyCancelLoginRpc);
  const startStandaloneAgy = useRpc(agyStartStandaloneLoginRpc);
  const completeStandaloneAgy = useRpc(agyCompleteStandaloneLoginRpc);
  const cancelStandaloneAgy = useRpc(agyCancelStandaloneLoginRpc);
  const startPersistentGemini = useRpc(geminiStartLoginRpc);
  const getPersistentGeminiStatus = useRpc(geminiLoginStatusRpc);
  const completePersistentGemini = useRpc(geminiCompleteLoginRpc);
  const cancelPersistentGemini = useRpc(geminiCancelLoginRpc);

  useEffect(() => {
    if (modeUserPicked) return;
    if (persistentLoginSupported) {
      setMode("persistent");
    } else if (!isDesktopAutoExtractHost) {
      if (peerHosts.length > 0) setMode("host_sync");
      else if (platform === "other") setMode("agy_oauth");
      else setMode("curl");
    }
  }, [isDesktopAutoExtractHost, modeUserPicked, peerHosts.length, persistentLoginSupported, platform]);

  const browsersQuery = useQuery({
    queryKey: ["antigravitly", "browsers"],
    queryFn: () => listBrowsers({}),
    enabled: isDesktopAutoExtractHost,
    retry: false,
  });

  const browsers = browsersQuery.data?.browsers ?? [];
  const activeBrowser = browsers.find((b) => b.id === selectedBrowserId) ?? null;
  const activeProfile =
    activeBrowser?.profiles.find((p) => p.profileDir === selectedProfileDir) ?? null;

  useEffect(() => {
    if (!selectedBrowserId && browsers.length > 0) {
      const preferred = browsers.find((b) => b.autoExtractSupported) ?? browsers[0];
      setSelectedBrowserId(preferred.id);
      if (preferred.profiles.length === 1) {
        setSelectedProfileDir(preferred.profiles[0].profileDir);
      }
    }
  }, [browsers, selectedBrowserId]);

  const scanQuery = useQuery({
    queryKey: ["antigravitly", "profile-scan", activeBrowser?.id, activeProfile?.profileDir],
    queryFn: () =>
      getProfileScan({
        browser: activeBrowser!.id,
        profileDir: activeProfile!.profileDir,
      }),
    enabled: mode === "browser" && Boolean(activeBrowser && activeProfile),
    refetchInterval: (query) => (query.state.data?.status === "running" ? 1000 : false),
    retry: false,
  });

  const scanMutation = useMutation({
    mutationFn: (input: { browser: BrowserId; profileDir: string }) => startProfileScan(input),
    onSuccess: (_data, variables) => {
      setErrorText("");
      setSelectedSlots({});
      void queryClient.invalidateQueries({
        queryKey: ["antigravitly", "profile-scan", variables.browser, variables.profileDir],
      });
    },
    onError: (err) => setErrorText(err instanceof Error ? err.message : "Scan failed."),
  });

  const connectMutation = useMutation({
    mutationFn: async () => {
      if (!activeBrowser || !activeProfile || scanQuery.data?.status !== "ready") {
        throw new Error("Scan a browser profile and choose at least one Google account first.");
      }
      const chosen = scanQuery.data.accounts.filter((acc) => selectedSlots[acc.slot]?.selected);
      if (chosen.length === 0) {
        throw new Error("Select at least one signed-in Google account to connect.");
      }
      return connectBrowser({
        browser: activeBrowser.id,
        browserName: activeBrowser.name,
        profileDir: activeProfile.profileDir,
        profileName: activeProfile.profileName,
        selections: chosen.map((acc) => ({
          email: acc.email,
          slot: acc.slot,
          label: selectedSlots[acc.slot]?.label.trim() || defaultAccountLabel(acc.email),
        })),
      });
    },
    onSuccess: (res) => {
      toast.show(
        `Connected ${res.accounts.length} Google ${res.accounts.length === 1 ? "account" : "accounts"} to Gemini Web.`,
        { variant: "success" },
      );
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      const needAgy = res.accounts.filter((acc) => !acc.antigravity?.connected);
      if (needAgy.length > 0) {
        setPendingAgyAccounts(needAgy);
        setErrorText("");
      } else {
        onConnected();
      }
    },
    onError: (err) => setErrorText(err instanceof Error ? err.message : "Connection failed."),
  });

  const inspectCurlMutation = useMutation({
    mutationFn: () => inspectCurl({ rawInput: curlInput.trim() }),
    onSuccess: (res) => {
      setErrorText("");
      setCurlInspect(res);
      const preferred =
        (res.detectedSlot && res.accounts.find((a) => a.slot === res.detectedSlot)) ||
        (res.accounts.length === 1 ? res.accounts[0] : null);
      if (preferred) {
        setCurlChosenSlot(preferred.slot);
        setCurlLabel(defaultAccountLabel(preferred.email));
      } else {
        setCurlChosenSlot("");
        setCurlLabel("");
      }
    },
    onError: (err) => {
      setCurlInspect(null);
      setErrorText(err instanceof Error ? err.message : "Could not inspect cookies.");
    },
  });

  const importCurlMutation = useMutation({
    mutationFn: async () => {
      const target = curlInspect?.accounts.find((a) => a.slot === curlChosenSlot);
      if (!target) {
        throw new Error("Pick which signed-in Google account to connect.");
      }
      return importCurl({
        rawInput: curlInput.trim(),
        slot: target.slot,
        email: target.email,
        label: curlLabel.trim() || defaultAccountLabel(target.email),
      });
    },
    onSuccess: (res) => {
      toast.show(`Connected ${res.account.email} (slot u/${res.account.source.slot}).`, {
        variant: "success",
      });
      setCurlInput("");
      setCurlInspect(null);
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      if (!res.account.antigravity?.connected) {
        setPendingAgyAccounts([res.account]);
        setErrorText("");
      } else {
        onConnected();
      }
    },
    onError: (err) => setErrorText(err instanceof Error ? err.message : "Import failed."),
  });

  const agyStartMut = useMutation({
    mutationFn: (accountId: string) => startAgyLogin({ accountId }),
    onSuccess: (res, accountId) => {
      setErrorText("");
      if (res.alreadySignedInEmail) {
        setAgyLinkedIds((prev) => ({ ...prev, [accountId]: true }));
        void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      } else {
        setAgyUrls((prev) => ({ ...prev, [accountId]: res.authUrl }));
      }
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : "Antigravity login failed.";
      if (/not installed/i.test(msg)) {
        onRequestInstallAgy();
        return;
      }
      setErrorText(msg);
    },
  });

  const agyCompleteMut = useMutation({
    mutationFn: ({ accountId, codeOrUrl }: { accountId: string; codeOrUrl: string }) =>
      completeAgyLogin({ accountId, codeOrUrl }),
    onSuccess: (res, vars) => {
      setErrorText("");
      setAgyLinkedIds((prev) => ({ ...prev, [vars.accountId]: true }));
      setAgyUrls((prev) => {
        const next = { ...prev };
        delete next[vars.accountId];
        return next;
      });
      toast.show(`Connected Antigravity for ${res.signedInEmail}.`, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
    },
    onError: (err) => setErrorText(cleanRpcError(err)),
  });

  const standaloneStartMut = useMutation({
    mutationFn: () => startStandaloneAgy({}),
    onSuccess: (res) => {
      setErrorText("");
      setStandaloneSessionId(res.sessionId);
      setStandaloneAuthUrl(res.authUrl);
      setStandaloneCode("");
    },
    onError: (err) => {
      const msg = cleanRpcError(err);
      if (/not installed/i.test(msg)) {
        onRequestInstallAgy();
        return;
      }
      setErrorText(msg);
    },
  });

  const standaloneCompleteMut = useMutation({
    mutationFn: () => {
      if (!standaloneSessionId) {
        throw new Error("Start Google Sign-In first.");
      }
      return completeStandaloneAgy({
        sessionId: standaloneSessionId,
        codeOrUrl: standaloneCode.trim(),
        label: standaloneLabel.trim() || undefined,
      });
    },
    onSuccess: (res) => {
      setErrorText("");
      setStandaloneSessionId(null);
      setStandaloneAuthUrl(null);
      setStandaloneCode("");
      setStandaloneLabel("");
      toast.show(`Signed into Antigravity as ${res.signedInEmail}.`, { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "env"] });
      onConnected();
    },
    onError: (err) => setErrorText(cleanRpcError(err)),
  });

  const handlePersistentGeminiConnected = (acc: AccountSummary) => {
    setErrorText("");
    setPersistentSession(null);
    setPersistentLabel("");
    toast.show(`Signed into Gemini permanently as ${acc.email}.`, { variant: "success" });
    void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
    if (!acc.antigravity?.connected) {
      setPendingAgyAccounts([acc]);
    } else {
      onConnected();
    }
  };

  const persistentStartMut = useMutation({
    mutationFn: () =>
      startPersistentGemini({
        ...(persistentLabel.trim() ? { label: persistentLabel.trim() } : {}),
      }),
    onSuccess: (res) => {
      setErrorText("");
      if (res.status === "connected" && res.account) {
        handlePersistentGeminiConnected(res.account);
        return;
      }
      setPersistentSession({
        sessionId: res.sessionId,
        browserName: res.browserName,
      });
    },
    onError: (err) => setErrorText(cleanRpcError(err)),
  });

  const persistentCompleteMut = useMutation({
    mutationFn: () => {
      if (!persistentSession) throw new Error("Start Gemini Sign-In first.");
      return completePersistentGemini({
        sessionId: persistentSession.sessionId,
        label: persistentLabel.trim() || undefined,
      });
    },
    onSuccess: (res) => {
      handlePersistentGeminiConnected(res.account);
    },
    onError: (err) => setErrorText(cleanRpcError(err)),
  });

  const persistentCancelMut = useMutation({
    mutationFn: () => {
      if (!persistentSession) return Promise.resolve({ accepted: true as const });
      return cancelPersistentGemini({ sessionId: persistentSession.sessionId });
    },
    onSuccess: () => {
      setPersistentSession(null);
    },
  });

  useEffect(() => {
    if (!persistentSession) return;
    let cancelled = false;
    let inFlight = false;
    const { sessionId } = persistentSession;

    const timer = setInterval(() => {
      if (cancelled || inFlight) return;
      inFlight = true;
      void getPersistentGeminiStatus({ sessionId })
        .then((res) => {
          if (cancelled) return;
          if (res.status === "connected" && res.account) {
            handlePersistentGeminiConnected(res.account);
          } else if (res.status === "error") {
            setPersistentSession(null);
            setErrorText(res.error || "Gemini sign-in failed.");
          } else if (res.status === "canceled") {
            setPersistentSession(null);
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
  }, [persistentSession, getPersistentGeminiStatus]);

  const discoveredAccounts =
    scanQuery.data?.status === "ready" ? scanQuery.data.accounts : [];
  const isScanning = scanMutation.isPending || scanQuery.data?.status === "running";
  const selectedCount = discoveredAccounts.filter((acc) => selectedSlots[acc.slot]?.selected).length;

  function toggleSlot(slot: string, email: string) {
    setSelectedSlots((prev) => {
      const current = prev[slot];
      const nextSelected = !current?.selected;
      return {
        ...prev,
        [slot]: {
          selected: nextSelected,
          label: current?.label ?? defaultAccountLabel(email),
        },
      };
    });
  }

  function updateSlotLabel(slot: string, label: string) {
    setSelectedSlots((prev) => ({
      ...prev,
      [slot]: {
        selected: prev[slot]?.selected ?? true,
        label,
      },
    }));
  }

  return (
    <View
      style={{
        padding: compact ? 14 : 16,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 14,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={{ color: colors.foreground, fontSize: sizes.lg, fontWeight: "700" }}>
            Connect a Google Account (Antigravity + Gemini Web)
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
            Add a Google account once to connect Gemini Web and pair its isolated Antigravity CLI
            account.
          </Text>
        </View>
        <ActionButton label="Close" icon="X" onPress={onClose} theme={theme} />
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {persistentLoginSupported ? (
          <ActionButton
            label="Gemini (Persistent Sign-In)"
            icon="KeyRound"
            variant={mode === "persistent" ? "primary" : "secondary"}
            onPress={() => {
              setModeUserPicked(true);
              setMode("persistent");
              setErrorText("");
            }}
            theme={theme}
          />
        ) : null}
        <ActionButton
          label="Antigravity (Google OAuth)"
          icon="Sparkles"
          variant={mode === "agy_oauth" ? "primary" : "secondary"}
          onPress={() => {
            setModeUserPicked(true);
            setMode("agy_oauth");
            setErrorText("");
          }}
          theme={theme}
        />
        {peerHosts.length > 0 && onImportFromPeer ? (
          <ActionButton
            label="Sync from Host"
            icon="Download"
            variant={mode === "host_sync" ? "primary" : "secondary"}
            onPress={() => {
              setModeUserPicked(true);
              setMode("host_sync");
              setErrorText("");
            }}
            theme={theme}
          />
        ) : null}
        {isDesktopAutoExtractHost ? (
          <ActionButton
            label="Browser Discovery"
            icon="Globe"
            variant={mode === "browser" ? "primary" : "secondary"}
            onPress={() => {
              setModeUserPicked(true);
              setMode("browser");
              setErrorText("");
            }}
            theme={theme}
          />
        ) : null}
        <ActionButton
          label="Import via Copy as cURL"
          icon="Terminal"
          variant={mode === "curl" ? "primary" : "secondary"}
          onPress={() => {
            setModeUserPicked(true);
            setMode("curl");
            setErrorText("");
          }}
          theme={theme}
        />
      </View>

      {errorText ? <CalloutBanner message={errorText} tone="danger" theme={theme} /> : null}

      {pendingAgyAccounts.length > 0 ? (
        <View style={{ gap: 12 }}>
          <CalloutBanner
            title="Pair Antigravity (agy) for Your Added Account(s)"
            message="Gemini Web is connected. Authorize Antigravity CLI for the same Google account(s) below so both Antigravity and Gemini Web quotas appear together, or click Finish to pair later."
            tone="accent"
            theme={theme}
          />
          {pendingAgyAccounts.map((acc) => {
            const linked = Boolean(agyLinkedIds[acc.id]);
            const authUrl = agyUrls[acc.id];
            const code = agyCodes[acc.id] ?? "";
            return (
              <View
                key={acc.id}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: linked ? colors.statusSuccess : colors.border,
                  backgroundColor: colors.surface0,
                  gap: 8,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 8,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: sizes.base, fontWeight: "600" }}>
                    {acc.label} ({acc.email})
                  </Text>
                  <StatusBadge
                    label={linked ? "Antigravity Connected" : "Ready to Authorize"}
                    tone={linked ? "success" : "accent"}
                    theme={theme}
                  />
                </View>

                {!linked && !authUrl ? (
                  <View style={{ gap: 6 }}>
                    {!agyAvailable ? (
                      <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                        Antigravity CLI (agy) is not installed yet. Click below to review and
                        approve installing agy first (or decline to skip Antigravity pairing).
                      </Text>
                    ) : null}
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      <ActionButton
                        label={
                          !agyAvailable
                            ? "Approve & Install agy to Authorize..."
                            : agyStartMut.isPending
                              ? "Preparing..."
                              : "Authorize Antigravity"
                        }
                        icon="KeyRound"
                        variant="primary"
                        disabled={agyStartMut.isPending}
                        onPress={() => {
                          if (!agyAvailable) {
                            onRequestInstallAgy();
                            return;
                          }
                          agyStartMut.mutate(acc.id);
                        }}
                        theme={theme}
                      />
                    </View>
                  </View>
                ) : null}

                {!linked && authUrl ? (
                  <View style={{ gap: 8 }}>
                    <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                      Open Google Sign-In, pick {acc.email}, then paste the callback URL or code:
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      <ActionButton
                        label="Open Google Sign-In"
                        icon="ExternalLink"
                        variant="primary"
                        onPress={() => {
                          void openExternalUrl(authUrl);
                        }}
                        theme={theme}
                      />
                      <ActionButton
                        label="Copy URL"
                        icon="Copy"
                        onPress={() => {
                          void copyText(authUrl);
                        }}
                        theme={theme}
                      />
                    </View>
                    <TextInput
                      accessibilityLabel={`Antigravity code for ${acc.email}`}
                      value={code}
                      onChangeText={(text) => setAgyCodes((prev) => ({ ...prev, [acc.id]: text }))}
                      autoCapitalize="none"
                      autoCorrect={false}
                      placeholder="Paste authorization code or callback URL"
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
                        label={agyCompleteMut.isPending ? "Completing..." : "Complete Sign-In"}
                        icon="Check"
                        variant="primary"
                        disabled={!code.trim() || agyCompleteMut.isPending}
                        onPress={() =>
                          agyCompleteMut.mutate({ accountId: acc.id, codeOrUrl: code.trim() })
                        }
                        theme={theme}
                      />
                      <ActionButton
                        label="Cancel"
                        onPress={() => {
                          void cancelAgyLogin({ accountId: acc.id });
                          setAgyUrls((prev) => {
                            const next = { ...prev };
                            delete next[acc.id];
                            return next;
                          });
                        }}
                        theme={theme}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label="Finish"
              icon="Check"
              variant="primary"
              onPress={() => {
                setPendingAgyAccounts([]);
                onConnected();
              }}
              theme={theme}
            />
          </View>
        </View>
      ) : mode === "persistent" && persistentLoginSupported ? (
        <View style={{ gap: 12 }}>
          <CalloutBanner
            title="Sign In Once for Permanent Gemini Access"
            message={
              `Opens a dedicated ${persistentBrowserName ?? "Chromium"} sign-in window isolated from your everyday browser.\n` +
              "1. Sign in to Google once (passkeys & 2FA work normally).\n" +
              "2. Antigravitly detects completion, closes the window, and silently refreshes expired cookies in the background (~2s headless, 0 MB idle RAM) — mirroring Antigravity's permanent login."
            }
            tone="neutral"
            theme={theme}
          />

          {!persistentSession ? (
            <View style={{ gap: 10 }}>
              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                  Display Name (optional)
                </Text>
                <TextInput
                  accessibilityLabel="Account display name"
                  value={persistentLabel}
                  onChangeText={setPersistentLabel}
                  placeholder="e.g. Personal or Work"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.surface0,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    fontSize: sizes.sm,
                  }}
                />
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  label={
                    persistentStartMut.isPending
                      ? "Opening Sign-In Window..."
                      : "Sign In with Google (Persistent)"
                  }
                  icon="KeyRound"
                  variant="primary"
                  disabled={persistentStartMut.isPending}
                  onPress={() => persistentStartMut.mutate()}
                  theme={theme}
                />
              </View>
            </View>
          ) : (
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: colors.accent,
                backgroundColor: colors.surface0,
                gap: 8,
              }}
            >
              <Text style={{ color: colors.foreground, fontSize: sizes.base, fontWeight: "600" }}>
                Waiting for Google Sign-In in {persistentSession.browserName}...
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 19 }}>
                Finish signing in to Gemini in the opened window. On macOS &amp; Linux, Antigravitly
                finishes automatically and closes the window; on Windows (or if you prefer), click
                Complete Sign-In once Gemini finishes loading.
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  label={persistentCompleteMut.isPending ? "Completing..." : "Complete Sign-In"}
                  icon="Check"
                  variant="primary"
                  disabled={persistentCompleteMut.isPending}
                  onPress={() => persistentCompleteMut.mutate()}
                  theme={theme}
                />
                <ActionButton
                  label="Cancel"
                  disabled={persistentCancelMut.isPending}
                  onPress={() => persistentCancelMut.mutate()}
                  theme={theme}
                />
              </View>
            </View>
          )}
        </View>
      ) : mode === "host_sync" && peerHosts.length > 0 && onImportFromPeer ? (
        <View style={{ gap: 12 }}>
          <CalloutBanner
            title="Sync Accounts from Another Connected Host"
            message="Copies fresh Gemini Web sessions and Antigravity OAuth tokens directly from a connected Paseo desktop/host over your encrypted Paseo connection — works from both desktop and mobile without DevTools."
            tone="accent"
            theme={theme}
          />
          <View style={{ gap: 8 }}>
            {peerHosts.map((peer) => (
              <View
                key={peer.serverId}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                  gap: 8,
                }}
              >
                <View style={{ gap: 2 }}>
                  <Text style={{ color: colors.foreground, fontSize: sizes.base, fontWeight: "600" }}>
                    {peer.hostname}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    {peer.connectedWebCount} Gemini Web · {peer.connectedAgyCount} Antigravity ({peer.platform})
                  </Text>
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <ActionButton
                    label={
                      importingPeerId === peer.serverId
                        ? `Importing from ${peer.hostname}...`
                        : `Import Accounts from ${peer.hostname}`
                    }
                    icon="Download"
                    variant="primary"
                    disabled={importingPeerId !== null}
                    onPress={() => {
                      setErrorText("");
                      setImportingPeerId(peer.serverId);
                      void onImportFromPeer(peer.serverId)
                        .then(() => onConnected())
                        .catch((err) => setErrorText(cleanRpcError(err)))
                        .finally(() => setImportingPeerId(null));
                    }}
                    theme={theme}
                  />
                </View>
              </View>
            ))}
          </View>
        </View>
      ) : mode === "agy_oauth" ? (
        <View style={{ gap: 12 }}>
          <CalloutBanner
            title="Direct Google OAuth Sign-In for Antigravity (agy)"
            message={
              "Works directly on Android, mobile, and remote hosts without desktop browser cookies.\n" +
              "1. Tap Start Google Sign-In, then open the Google Sign-In page in your browser.\n" +
              "2. Pick your Google account; when redirected to antigravity.google/oauth-callback, copy the authorization code (or full URL) and paste it below."
            }
            tone="neutral"
            theme={theme}
          />

          {!agyAvailable ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ActionButton
                label="Approve & Install agy CLI..."
                icon="Download"
                variant="primary"
                onPress={onRequestInstallAgy}
                theme={theme}
              />
            </View>
          ) : !standaloneAuthUrl ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ActionButton
                label={standaloneStartMut.isPending ? "Generating Sign-In URL..." : "Start Google Sign-In"}
                icon="KeyRound"
                variant="primary"
                disabled={standaloneStartMut.isPending}
                onPress={() => standaloneStartMut.mutate()}
                theme={theme}
              />
            </View>
          ) : (
            <View style={{ gap: 10 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  label="Open Google Sign-In"
                  icon="ExternalLink"
                  variant="primary"
                  onPress={() => {
                    void openExternalUrl(standaloneAuthUrl);
                  }}
                  theme={theme}
                />
                <ActionButton
                  label="Copy Sign-In URL"
                  icon="Copy"
                  onPress={() => {
                    void copyText(standaloneAuthUrl)
                      .then(() => toast.show("Copied Google Sign-In URL.", { variant: "success" }))
                      .catch(() => toast.error("Clipboard unavailable."));
                  }}
                  theme={theme}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "600" }}>
                  Authorization Code or Callback URL
                </Text>
                <TextInput
                  accessibilityLabel="Antigravity authorization code or callback URL"
                  value={standaloneCode}
                  onChangeText={setStandaloneCode}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="Paste code or https://antigravity.google/oauth-callback?code=..."
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.surface0,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    fontSize: sizes.code,
                  }}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                  Display Name (optional)
                </Text>
                <TextInput
                  accessibilityLabel="Account display name"
                  value={standaloneLabel}
                  onChangeText={setStandaloneLabel}
                  placeholder="e.g. Personal or Work"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    color: colors.foreground,
                    backgroundColor: colors.surface0,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    fontSize: sizes.sm,
                  }}
                />
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  label={standaloneCompleteMut.isPending ? "Completing Sign-In..." : "Complete Sign-In"}
                  icon="Check"
                  variant="primary"
                  disabled={!standaloneCode.trim() || standaloneCompleteMut.isPending}
                  onPress={() => standaloneCompleteMut.mutate()}
                  theme={theme}
                />
                <ActionButton
                  label="Cancel"
                  onPress={() => {
                    if (standaloneSessionId) {
                      void cancelStandaloneAgy({ sessionId: standaloneSessionId });
                    }
                    setStandaloneSessionId(null);
                    setStandaloneAuthUrl(null);
                    setStandaloneCode("");
                  }}
                  theme={theme}
                />
              </View>
            </View>
          )}
        </View>
      ) : mode === "browser" ? (
        <View style={{ gap: 12 }}>
          {platform === "win32" ? (
            <CalloutBanner
              title="Windows App-Bound Encryption Detected"
              message="Chromium v127+ on Windows blocks direct cookie database decryption. You can view your profiles below, or switch to Import via Copy as cURL for a reliable connection."
              tone="warning"
              theme={theme}
            >
              <View style={{ flexDirection: "row", marginTop: 4 }}>
                <ActionButton
                  label="Switch to Copy as cURL"
                  icon="KeyRound"
                  variant="primary"
                  onPress={() => setMode("curl")}
                  theme={theme}
                />
              </View>
            </CalloutBanner>
          ) : null}

          {browsersQuery.isPending ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
              Scanning Chromium browsers and Local State profiles on the Paseo daemon host...
            </Text>
          ) : null}

          {browsersQuery.isError ? (
            <CalloutBanner
              message="Could not enumerate local browsers on the Paseo host. Use Import via Copy as cURL instead."
              tone="warning"
              theme={theme}
            />
          ) : null}

          {browsersQuery.isSuccess && browsers.length === 0 ? (
            <CalloutBanner
              title="No Chromium Profiles Found"
              message="No Chrome, Brave, Arc, Edge, Chromium, or Vivaldi profiles were detected on the Paseo daemon host. Use Import via Copy as cURL instead."
              tone="warning"
              theme={theme}
            />
          ) : null}

          {browsers.length > 0 ? (
            <>
              <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
                Step 1 — Select Browser and Profile
              </Text>

              <SettingsSelect
                label="Browser"
                hint="Installed Chromium browsers detected on the daemon host."
                value={selectedBrowserId}
                options={browsers.map((b) => ({
                  value: b.id,
                  label: b.autoExtractSupported
                    ? `${b.name} (${b.profiles.length} ${b.profiles.length === 1 ? "profile" : "profiles"})`
                    : `${b.name} (cURL import required)`,
                }))}
                onValueChange={(nextId) => {
                  const id = nextId as BrowserId;
                  setSelectedBrowserId(id);
                  const found = browsers.find((b) => b.id === id);
                  setSelectedProfileDir(found?.profiles.length === 1 ? found.profiles[0].profileDir : "");
                  setSelectedSlots({});
                  setErrorText("");
                }}
              />

              {activeBrowser ? (
                <SettingsSelect
                  label="Profile"
                  hint="Friendly names are read directly from Chromium's Local State file."
                  value={selectedProfileDir}
                  options={[
                    { value: "", label: "Choose a browser profile..." },
                    ...activeBrowser.profiles.map((p) => ({
                      value: p.profileDir,
                      label: p.hintEmail ? `${p.displayLabel} · ${p.hintEmail}` : p.displayLabel,
                    })),
                  ]}
                  onValueChange={(profileDir) => {
                    setSelectedProfileDir(profileDir);
                    setSelectedSlots({});
                    setErrorText("");
                  }}
                />
              ) : null}

              {activeProfile && !activeProfile.autoExtractSupported ? (
                <CalloutBanner
                  title="Automatic Extraction Unavailable"
                  message={
                    activeProfile.autoExtractReason ??
                    "This browser cannot be decrypted automatically. Use Import via Copy as cURL."
                  }
                  tone="warning"
                  theme={theme}
                >
                  <View style={{ flexDirection: "row", marginTop: 4 }}>
                    <ActionButton
                      label="Use Import via Copy as cURL"
                      icon="KeyRound"
                      variant="primary"
                      onPress={() => setMode("curl")}
                      theme={theme}
                    />
                  </View>
                </CalloutBanner>
              ) : null}

              {activeProfile && activeProfile.autoExtractSupported ? (
                <View style={{ gap: 10 }}>
                  <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
                    Step 2 — Probe Signed-In Google Accounts
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 19 }}>
                    Probes active Google authuser slots (u/0, u/1, u/2, ...) inside{" "}
                    {activeProfile.displayLabel}. On macOS, Keychain may prompt once for browser
                    Safe Storage access.
                  </Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <ActionButton
                      label={isScanning ? "Scanning Profile..." : "Scan Signed-In Accounts"}
                      icon="Search"
                      variant="primary"
                      disabled={isScanning}
                      onPress={() =>
                        scanMutation.mutate({
                          browser: activeBrowser!.id,
                          profileDir: activeProfile.profileDir,
                        })
                      }
                      theme={theme}
                    />
                  </View>

                  {scanQuery.data?.status === "error" ? (
                    <CalloutBanner
                      title="Could Not Scan Profile"
                      message={scanQuery.data.message}
                      tone="danger"
                      theme={theme}
                    >
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                        <ActionButton
                          label="Open Gemini in Browser"
                          icon="ExternalLink"
                          onPress={() => {
                            void openExternalUrl("https://gemini.google.com/app");
                          }}
                          theme={theme}
                        />
                        <ActionButton
                          label="Retry Scan"
                          icon="RefreshCw"
                          onPress={() =>
                            scanMutation.mutate({
                              browser: activeBrowser!.id,
                              profileDir: activeProfile.profileDir,
                            })
                          }
                          theme={theme}
                        />
                        <ActionButton
                          label="Import via Copy as cURL Instead"
                          icon="KeyRound"
                          onPress={() => setMode("curl")}
                          theme={theme}
                        />
                      </View>
                    </CalloutBanner>
                  ) : null}

                  {discoveredAccounts.length > 0 ? (
                    <View style={{ gap: 10 }}>
                      <Text
                        style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}
                      >
                        Step 3 — Pick Account(s) to Connect ({discoveredAccounts.length} found)
                      </Text>
                      {discoveredAccounts.map((acc) => {
                        const row = selectedSlots[acc.slot];
                        const isChecked = Boolean(row?.selected);
                        return (
                          <View
                            key={`${acc.slot}:${acc.canonicalEmail}`}
                            style={{
                              padding: 12,
                              borderRadius: 10,
                              borderWidth: 1,
                              borderColor: isChecked ? colors.accent : colors.border,
                              backgroundColor: colors.surface0,
                              gap: 8,
                            }}
                          >
                            <Pressable
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: isChecked }}
                              onPress={() => toggleSlot(acc.slot, acc.email)}
                              style={{
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                flexWrap: "wrap",
                                gap: 8,
                              }}
                            >
                              <View style={{ gap: 2, flexShrink: 1 }}>
                                <Text
                                  style={{
                                    color: colors.foreground,
                                    fontSize: sizes.base,
                                    fontWeight: "600",
                                  }}
                                >
                                  {isChecked ? "[x] " : "[ ] "}
                                  {acc.email}
                                </Text>
                                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                                  Google authuser slot u/{acc.slot}
                                </Text>
                              </View>
                              {acc.alreadyConnectedAccountId ? (
                                <StatusBadge
                                  label="Already connected (will refresh)"
                                  tone="accent"
                                  theme={theme}
                                />
                              ) : null}
                            </Pressable>

                            {isChecked ? (
                              <View style={{ gap: 4 }}>
                                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                                  Display Name
                                </Text>
                                <TextInput
                                  accessibilityLabel={`Display name for ${acc.email}`}
                                  value={row?.label ?? defaultAccountLabel(acc.email)}
                                  onChangeText={(text) => updateSlotLabel(acc.slot, text)}
                                  placeholder="e.g. Personal or Work"
                                  placeholderTextColor={colors.foregroundMuted}
                                  style={{
                                    color: colors.foreground,
                                    backgroundColor: colors.surface1,
                                    borderColor: colors.border,
                                    borderWidth: 1,
                                    borderRadius: 8,
                                    paddingHorizontal: 10,
                                    paddingVertical: 8,
                                    fontSize: sizes.sm,
                                  }}
                                />
                              </View>
                            ) : null}
                          </View>
                        );
                      })}

                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        <ActionButton
                          label={
                            connectMutation.isPending
                              ? "Connecting..."
                              : `Connect ${selectedCount} Selected ${selectedCount === 1 ? "Account" : "Accounts"}`
                          }
                          icon="Check"
                          variant="primary"
                          disabled={selectedCount === 0 || connectMutation.isPending}
                          onPress={() => connectMutation.mutate()}
                          theme={theme}
                        />
                      </View>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </>
          ) : null}
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <CalloutBanner
            title="3-Step Import via Copy as cURL"
            message={
              "1. Open https://gemini.google.com in any browser and switch to your desired Google account.\n" +
              "2. Open DevTools (F12 or Cmd+Opt+I) -> Network tab -> reload -> right-click the 'app' document request -> Copy as cURL (bash, cmd, PowerShell, or raw Cookie header).\n" +
              "3. Paste the text below and click Inspect Cookies to choose the exact Google account slot."
            }
            tone="neutral"
            theme={theme}
          />

          <View style={{ gap: 6 }}>
            <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "600" }}>
              Paste Copy as cURL or Cookie Header
            </Text>
            <TextInput
              accessibilityLabel="Paste Copy as cURL or Cookie header"
              value={curlInput}
              onChangeText={(text) => {
                setCurlInput(text);
                setCurlInspect(null);
              }}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="curl 'https://gemini.google.com/u/1/app' -H 'cookie: __Secure-1PSID=...; SAPISID=...'"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                color: colors.foreground,
                backgroundColor: colors.surface0,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
                minHeight: 110,
                fontSize: sizes.code,
                textAlignVertical: "top",
              }}
            />
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label={inspectCurlMutation.isPending ? "Inspecting Cookies..." : "Inspect Cookies"}
              icon="Search"
              variant="primary"
              disabled={!curlInput.trim() || inspectCurlMutation.isPending}
              onPress={() => inspectCurlMutation.mutate()}
              theme={theme}
            />
          </View>

          {curlInspect ? (
            <View style={{ gap: 10 }}>
              <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
                Choose the Signed-In Account to Connect
                {curlInspect.detectedSlot !== null
                  ? ` (cURL referenced slot u/${curlInspect.detectedSlot})`
                  : ""}
              </Text>

              {curlInspect.accounts.map((acc) => {
                const selected = curlChosenSlot === acc.slot;
                return (
                  <Pressable
                    key={acc.slot}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setCurlChosenSlot(acc.slot);
                      setCurlLabel(defaultAccountLabel(acc.email));
                    }}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: selected ? colors.accent : colors.border,
                      backgroundColor: colors.surface0,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 8,
                    }}
                  >
                    <View style={{ gap: 2 }}>
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: sizes.base,
                          fontWeight: "600",
                        }}
                      >
                        {selected ? "(*) " : "( ) "}
                        {acc.email}
                      </Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                        Slot u/{acc.slot}
                        {curlInspect.detectedSlot === acc.slot ? " · Matched from cURL URL" : ""}
                      </Text>
                    </View>
                    {acc.alreadyConnectedAccountId ? (
                      <StatusBadge label="Updates existing" tone="accent" theme={theme} />
                    ) : null}
                  </Pressable>
                );
              })}

              {curlChosenSlot ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    Display Name
                  </Text>
                  <TextInput
                    accessibilityLabel="Account display name"
                    value={curlLabel}
                    onChangeText={setCurlLabel}
                    placeholder="e.g. Work or Personal"
                    placeholderTextColor={colors.foregroundMuted}
                    style={{
                      color: colors.foreground,
                      backgroundColor: colors.surface0,
                      borderColor: colors.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      fontSize: sizes.sm,
                    }}
                  />
                </View>
              ) : null}

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  label={importCurlMutation.isPending ? "Connecting..." : "Connect Selected Account"}
                  icon="Check"
                  variant="primary"
                  disabled={!curlChosenSlot || importCurlMutation.isPending}
                  onPress={() => importCurlMutation.mutate()}
                  theme={theme}
                />
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
