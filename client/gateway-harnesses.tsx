import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  ProviderIcon,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  gatewayRestartRpc,
  gatewayRevealKeyRpc,
  gatewayStartRpc,
  gatewayStatusRpc,
  gatewayStopRpc,
  listHarnessesRpc,
  setDefaultHarnessRpc,
  syncHarnessesRpc,
  testHarnessEndpointRpc,
  unsyncHarnessRpc,
  updateSettingsRpc,
  type GatewayTestResult,
  type HarnessId,
  type HarnessState,
  type PiWireApi,
  type PluginSettings,
} from "../shared/contracts";
import {
  ActionButton,
  CalloutBanner,
  StatusBadge,
  cleanRpcError,
  fontSizes,
  type BadgeTone,
} from "./ui-helpers";

interface GatewayHarnessesSectionProps {
  theme: PluginTheme;
  compact: boolean;
  gemAvailable: boolean;
  hasConnectedAccount: boolean;
  settings: PluginSettings | undefined;
}

function HarnessLogo({
  harnessId,
  size = 18,
  color,
}: {
  harnessId: HarnessId;
  size?: number;
  color: string;
}) {
  if (typeof ProviderIcon === "function") {
    return <ProviderIcon provider={harnessId} size={size} color={color} />;
  }
  return <Icon name="Terminal" size={size} color={color} />;
}

function harnessBadgeInfo(status: HarnessState["status"]): { label: string; tone: BadgeTone } {
  switch (status) {
    case "synced":
      return { label: "Synced", tone: "success" };
    case "out_of_sync":
      return { label: "Out of Sync (Port/Key Changed)", tone: "warning" };
    case "ready":
      return { label: "Ready to Sync", tone: "accent" };
    case "not_installed":
    default:
      return { label: "Not Installed", tone: "neutral" };
  }
}

export function GatewayHarnessesSection({
  theme,
  compact,
  gemAvailable,
  hasConnectedAccount,
  settings,
}: GatewayHarnessesSectionProps) {
  const colors = theme.colors;
  const sizes = fontSizes(theme);
  const toast = useToast();
  const queryClient = useQueryClient();

  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [confirmDefaultId, setConfirmDefaultId] = useState<HarnessId | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<HarnessId, GatewayTestResult>>>({});
  const [sectionError, setSectionError] = useState("");

  const fetchGateway = useRpc(gatewayStatusRpc);
  const startGateway = useRpc(gatewayStartRpc);
  const stopGateway = useRpc(gatewayStopRpc);
  const restartGateway = useRpc(gatewayRestartRpc);
  const revealKey = useRpc(gatewayRevealKeyRpc);
  const fetchHarnesses = useRpc(listHarnessesRpc);
  const syncHarnesses = useRpc(syncHarnessesRpc);
  const unsyncHarness = useRpc(unsyncHarnessRpc);
  const setDefaultHarness = useRpc(setDefaultHarnessRpc);
  const testHarness = useRpc(testHarnessEndpointRpc);
  const saveSettings = useRpc(updateSettingsRpc);

  const gatewayQuery = useQuery({
    queryKey: ["antigravitly", "gateway"],
    queryFn: () => fetchGateway({}),
    refetchInterval: 15_000,
    retry: false,
  });

  const harnessesQuery = useQuery({
    queryKey: ["antigravitly", "harnesses"],
    queryFn: () => fetchHarnesses({}),
    refetchInterval: 20_000,
    retry: false,
  });

  function refreshAll() {
    void queryClient.invalidateQueries({ queryKey: ["antigravitly", "gateway"] });
    void queryClient.invalidateQueries({ queryKey: ["antigravitly", "harnesses"] });
    void queryClient.invalidateQueries({ queryKey: ["antigravitly", "env"] });
  }

  const gatewayStartMut = useMutation({
    mutationFn: () => startGateway({}),
    onSuccess: (status) => {
      setSectionError("");
      queryClient.setQueryData(["antigravitly", "gateway"], status);
      toast.show(`Local gateway running at ${status.openaiBaseUrl}.`, { variant: "success" });
      refreshAll();
    },
    onError: (err) => setSectionError(cleanRpcError(err)),
  });

  const gatewayStopMut = useMutation({
    mutationFn: () => stopGateway({}),
    onSuccess: (status) => {
      setSectionError("");
      setRevealedKey(null);
      queryClient.setQueryData(["antigravitly", "gateway"], status);
      toast.show("Local gateway stopped.", { variant: "info" });
      refreshAll();
    },
    onError: (err) => setSectionError(cleanRpcError(err)),
  });

  const gatewayRestartMut = useMutation({
    mutationFn: () => restartGateway({}),
    onSuccess: (status) => {
      setSectionError("");
      setRevealedKey(null);
      queryClient.setQueryData(["antigravitly", "gateway"], status);
      toast.show(`Local gateway restarted on port ${status.port}.`, { variant: "success" });
      refreshAll();
    },
    onError: (err) => setSectionError(cleanRpcError(err)),
  });

  const revealKeyMut = useMutation({
    mutationFn: () => revealKey({}),
    onSuccess: (res) => {
      setRevealedKey(res.apiKey);
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const settingsMut = useMutation({
    mutationFn: (patch: {
      gatewayAutoStart?: boolean;
      autoResyncHarnesses?: boolean;
      enabledHarnesses?: Partial<Record<HarnessId, boolean>>;
      piWireApi?: PiWireApi;
    }) => saveSettings(patch),
    onSuccess: (res) => {
      queryClient.setQueryData(["antigravitly", "env"], res);
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "harnesses"] });
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const syncMut = useMutation({
    mutationFn: (ids: HarnessId[]) => syncHarnesses({ ids }),
    onSuccess: (res) => {
      setSectionError("");
      const summary = res.results.map((r) => r.harness.name).join(", ");
      toast.show(`Synced ${summary} with Gemini gateway.`, { variant: "success" });
      refreshAll();
    },
    onError: (err) => setSectionError(cleanRpcError(err)),
  });

  const unsyncMut = useMutation({
    mutationFn: (id: HarnessId) => unsyncHarness({ id }),
    onSuccess: (res) => {
      setSectionError("");
      toast.show(res.message, { variant: "info" });
      refreshAll();
    },
    onError: (err) => setSectionError(cleanRpcError(err)),
  });

  const setDefaultMut = useMutation({
    mutationFn: (id: HarnessId) => setDefaultHarness({ id }),
    onSuccess: (res) => {
      setConfirmDefaultId(null);
      setSectionError("");
      queryClient.setQueryData(
        ["antigravitly", "harnesses"],
        (prev: { harnesses: HarnessState[]; gatewayRunning: boolean } | undefined) => {
          if (!prev) return prev;
          return {
            ...prev,
            harnesses: prev.harnesses.map((item) =>
              item.id === res.harness.id ? res.harness : item,
            ),
          };
        },
      );
      toast.show(res.message, { variant: "success" });
      refreshAll();
    },
    onError: (err) => {
      setConfirmDefaultId(null);
      setSectionError(cleanRpcError(err));
    },
  });

  const testMut = useMutation({
    mutationFn: (id: HarnessId) => testHarness({ id }),
    onSuccess: (result, id) => {
      setTestResults((prev) => ({ ...prev, [id]: result }));
      toast.show(result.ok ? `${id}: endpoint verified.` : `${id}: probe failed.`, {
        variant: result.ok ? "success" : "warning",
      });
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const gw = gatewayQuery.data;
  const harnesses = harnessesQuery.data?.harnesses ?? [];
  const enabledInstalledIds = harnesses
    .filter((h) => h.enabled && h.installed)
    .map((h) => h.id);
  const gatewayBusy =
    gatewayStartMut.isPending || gatewayStopMut.isPending || gatewayRestartMut.isPending;

  const gatewayBadge = gw ? (
    <StatusBadge
      label={
        gw.running
          ? gw.managedByPlugin
            ? `Running · :${gw.port}`
            : `External · :${gw.port}`
          : "Stopped"
      }
      tone={gw.running ? "success" : "neutral"}
      theme={theme}
    />
  ) : null;

  const syncSelectedButton = (
    <ActionButton
      label={
        syncMut.isPending
          ? "Syncing..."
          : `Sync Selected (${enabledInstalledIds.length})`
      }
      icon="RefreshCw"
      variant="primary"
      disabled={
        enabledInstalledIds.length === 0 ||
        !hasConnectedAccount ||
        !gemAvailable ||
        syncMut.isPending
      }
      onPress={() => syncMut.mutate(enabledInstalledIds)}
      theme={theme}
    />
  );

  return (
    <View style={{ gap: compact ? 18 : 24 }}>
      {/* Local Gem Gateway Lifecycle */}
      <SettingsSection title="Local Gem Gateway (OpenAI-Compatible)">
        <SettingsCard>
          <View style={{ padding: compact ? 12 : 16, gap: 12 }}>
            {sectionError ? (
              <CalloutBanner message={sectionError} tone="danger" theme={theme} />
            ) : null}

            <View style={{ gap: 6 }}>
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                <Text
                  style={{
                    color: colors.foreground,
                    fontSize: sizes.base,
                    fontWeight: "600",
                    flexShrink: 1,
                  }}
                >
                  OpenAI Base URL: {gw?.openaiBaseUrl ?? "http://127.0.0.1:18080/v1"}
                </Text>
                {gatewayBadge}
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                {gw?.running
                  ? `Active account: ${gw.boundAccountEmail ?? "Synced"} · ${gw.models.length} models · PID ${gw.pid ?? "n/a"}`
                  : hasConnectedAccount
                    ? "Start the local gateway to expose your Gemini Web quota to Codex, Pi, and OpenCode."
                    : "Connect a Google account above before starting the gateway."}
              </Text>
              {gw?.statelessNotice ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 18 }}>
                  {gw.statelessNotice}
                </Text>
              ) : null}
            </View>

            {/* Gateway Controls */}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {!gw?.running ? (
                <ActionButton
                  label={gatewayStartMut.isPending ? "Starting..." : "Start Gateway"}
                  icon="Play"
                  variant="primary"
                  disabled={!gemAvailable || !hasConnectedAccount || gatewayBusy}
                  onPress={() => gatewayStartMut.mutate()}
                  theme={theme}
                />
              ) : (
                <>
                  <ActionButton
                    label={gatewayRestartMut.isPending ? "Restarting..." : "Restart Gateway"}
                    icon="RotateCcw"
                    disabled={gatewayBusy}
                    onPress={() => gatewayRestartMut.mutate()}
                    theme={theme}
                  />
                  <ActionButton
                    label={gatewayStopMut.isPending ? "Stopping..." : "Stop Gateway"}
                    icon="Square"
                    variant="danger"
                    disabled={gatewayBusy}
                    onPress={() => gatewayStopMut.mutate()}
                    theme={theme}
                  />
                </>
              )}
              <ActionButton
                label="Refresh Status"
                icon="RefreshCw"
                disabled={gatewayQuery.isFetching}
                onPress={() => {
                  void gatewayQuery.refetch();
                  void harnessesQuery.refetch();
                }}
                theme={theme}
              />
            </View>

            {/* Scoped API Key Reveal (local opt-in only) */}
            {gw?.hasApiKey ? (
              <View
                style={{
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor: colors.surface0,
                  borderWidth: 1,
                  borderColor: colors.border,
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
                  <Text
                    selectable={Boolean(revealedKey)}
                    style={{ color: colors.foreground, fontSize: sizes.code }}
                  >
                    API Key: {revealedKey ?? gw.maskedApiKey}
                  </Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {revealedKey ? (
                      <>
                        <ActionButton
                          label="Copy Key"
                          icon="Copy"
                          onPress={() => {
                            void copyText(revealedKey)
                              .then(() =>
                                toast.show("Copied gateway API key.", { variant: "success" }),
                              )
                              .catch(() => toast.error("Clipboard unavailable on this client."));
                          }}
                          theme={theme}
                        />
                        <ActionButton
                          label="Hide"
                          icon="EyeOff"
                          onPress={() => setRevealedKey(null)}
                          theme={theme}
                        />
                      </>
                    ) : (
                      <ActionButton
                        label={revealKeyMut.isPending ? "Loading..." : "Reveal Key"}
                        icon="Eye"
                        disabled={revealKeyMut.isPending}
                        onPress={() => revealKeyMut.mutate()}
                        theme={theme}
                      />
                    )}
                  </View>
                </View>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                  Stored locally at {gw.apiKeyFilePath} (0600). Never logged or sent in status polls.
                </Text>
              </View>
            ) : null}

            {/* Live Models Exposed */}
            {gw?.running && gw.models.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, fontWeight: "600" }}>
                  Live Gateway Models (/v1/models)
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {gw.models.map((m) => (
                    <View
                      key={m.id}
                      style={{
                        paddingVertical: 4,
                        paddingHorizontal: 9,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: colors.surface0,
                      }}
                    >
                      <Text style={{ color: colors.foreground, fontSize: sizes.sm }}>{m.id}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
          </View>

          <SettingsSwitch
            label="Auto-start gateway with Paseo daemon"
            hint="Automatically launch the embedded Gem gateway whenever Antigravitly starts with a connected account."
            value={settings?.gatewayAutoStart ?? false}
            disabled={settingsMut.isPending}
            onValueChange={(value) => settingsMut.mutate({ gatewayAutoStart: value })}
          />
        </SettingsCard>
      </SettingsSection>

      {/* Agentic Workflow Harnesses (Strictly OpenAI-compatible: Codex, Pi, OpenCode) */}
      <SettingsSection title="Agentic Workflow Harnesses">
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {syncSelectedButton}
          </View>
          <SettingsCard>
            <SettingsSwitch
              label="Auto-resync enabled harnesses on account or port change"
              hint="Updates enabled Codex, Pi, and OpenCode configs automatically when you switch your active Google account or the gateway port changes."
              value={settings?.autoResyncHarnesses ?? true}
              disabled={settingsMut.isPending}
              onValueChange={(value) => settingsMut.mutate({ autoResyncHarnesses: value })}
            />
          </SettingsCard>

          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 19 }}>
            Connects strictly to harnesses with native OpenAI-compatible endpoints (Codex, Pi,
            OpenCode). Existing providers, comments, and default models are preserved with a
            timestamped backup created before the first edit.
          </Text>

          {harnesses.map((harness) => {
            const badge = harnessBadgeInfo(harness.status);
            const testResult = testResults[harness.id];
            const isTesting = testMut.isPending && testMut.variables === harness.id;
            const isSyncing = syncMut.isPending && syncMut.variables?.includes(harness.id);
            const isUnsyncing = unsyncMut.isPending && unsyncMut.variables === harness.id;

            return (
              <View
                key={harness.id}
                style={{
                  padding: compact ? 14 : 16,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor:
                    harness.isDefaultProvider || harness.enabled ? colors.accent : colors.border,
                  backgroundColor: colors.surface1,
                  gap: 10,
                }}
              >
                {/* Header + Enable Checkbox + Harness Logo + Status Badge */}
                <View
                  style={{
                    flexDirection: compact ? "column" : "row",
                    justifyContent: "space-between",
                    alignItems: compact ? "flex-start" : "center",
                    gap: 8,
                  }}
                >
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: harness.enabled }}
                    disabled={!harness.installed || settingsMut.isPending}
                    onPress={() =>
                      settingsMut.mutate({
                        enabledHarnesses: { [harness.id]: !harness.enabled },
                      })
                    }
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      flexShrink: 1,
                      opacity: harness.installed ? 1 : 0.6,
                    }}
                  >
                    <Icon
                      name={harness.enabled ? "CheckSquare" : "Square"}
                      size={16}
                      color={harness.enabled ? colors.accent : colors.foregroundMuted}
                    />
                    <View style={{ gap: 2, flexShrink: 1 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <HarnessLogo
                          harnessId={harness.id}
                          size={18}
                          color={colors.foreground}
                        />
                        <Text
                          style={{
                            color: colors.foreground,
                            fontSize: sizes.lg,
                            fontWeight: "700",
                          }}
                        >
                          {harness.name}
                        </Text>
                      </View>
                      <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                        {harness.description}
                      </Text>
                    </View>
                  </Pressable>

                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {harness.isDefaultProvider ? (
                      <StatusBadge label="Default Provider" tone="accent" theme={theme} />
                    ) : null}
                    <StatusBadge label={badge.label} tone={badge.tone} theme={theme} />
                  </View>
                </View>

                {/* Metadata details */}
                <View style={{ gap: 3 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.code }}>
                    Config: {harness.configPath}
                  </Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    Provider ID: {harness.providerId} · Wire API: {harness.wireApi}
                    {harness.syncedBaseUrl ? ` · URL: ${harness.syncedBaseUrl}` : ""}
                  </Text>
                  {harness.statusDetail ? (
                    <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                      {harness.statusDetail}
                    </Text>
                  ) : null}
                  {harness.backupPath ? (
                    <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                      Backup saved: {harness.backupPath}
                    </Text>
                  ) : null}
                </View>

                {/* Pi Wire API selector */}
                {harness.id === "pi" && harness.installed ? (
                  <SettingsSelect
                    label="Pi Wire Protocol"
                    hint="Choose openai-completions (recommended default) or openai-responses."
                    value={settings?.piWireApi ?? "openai-completions"}
                    options={[
                      { value: "openai-completions", label: "openai-completions (/v1/chat/completions)" },
                      { value: "openai-responses", label: "openai-responses (/v1/responses)" },
                    ]}
                    disabled={settingsMut.isPending}
                    onValueChange={(val) => settingsMut.mutate({ piWireApi: val as PiWireApi })}
                  />
                ) : null}

                {/* Synced Models */}
                {harness.syncedModels.length > 0 ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {harness.syncedModels.slice(0, 8).map((modelId) => (
                      <View
                        key={modelId}
                        style={{
                          paddingVertical: 3,
                          paddingHorizontal: 8,
                          borderRadius: 999,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: sizes.sm }}>
                          {modelId}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}

                {/* Actions */}
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <ActionButton
                    label={isSyncing ? "Syncing..." : harness.status === "synced" ? "Re-sync" : "Sync"}
                    icon="RefreshCw"
                    variant="primary"
                    disabled={
                      !harness.installed ||
                      !hasConnectedAccount ||
                      !gemAvailable ||
                      isSyncing
                    }
                    onPress={() => syncMut.mutate([harness.id])}
                    theme={theme}
                  />

                  <ActionButton
                    label={isTesting ? "Testing..." : "Test Endpoint"}
                    icon="Activity"
                    disabled={!gw?.running || isTesting}
                    onPress={() => testMut.mutate(harness.id)}
                    theme={theme}
                  />

                  {harness.installed && (harness.status === "synced" || harness.status === "out_of_sync") ? (
                    harness.isDefaultProvider ? (
                      <View
                        accessibilityLabel={`${harness.name} default provider is Gemini`}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          paddingVertical: 8,
                          paddingHorizontal: 12,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: colors.accent,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <Icon name="Star" size={14} color={colors.accent} />
                        <Text
                          style={{
                            color: colors.accent,
                            fontSize: sizes.sm,
                            fontWeight: "600",
                          }}
                        >
                          Default Selected
                        </Text>
                      </View>
                    ) : (
                      <ActionButton
                        label="Set as Default"
                        icon="Star"
                        disabled={setDefaultMut.isPending}
                        onPress={() => setConfirmDefaultId(harness.id)}
                        theme={theme}
                      />
                    )
                  ) : null}

                  {harness.status === "synced" || harness.status === "out_of_sync" ? (
                    <ActionButton
                      label={isUnsyncing ? "Removing..." : "Unsync / Remove Entry"}
                      icon="Trash2"
                      variant="danger"
                      disabled={isUnsyncing}
                      onPress={() => unsyncMut.mutate(harness.id)}
                      theme={theme}
                    />
                  ) : null}
                </View>

                {/* Opt-in Set as Default confirmation */}
                {confirmDefaultId === harness.id ? (
                  <CalloutBanner
                    title={`Set Gemini as ${harness.name}'s default provider?`}
                    message={`This updates ${harness.name}'s primary default model/provider setting to Gemini. Your original config backup remains untouched.`}
                    tone="warning"
                    theme={theme}
                  >
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                      <ActionButton
                        label={setDefaultMut.isPending ? "Updating..." : "Confirm Set Default"}
                        icon="Check"
                        variant="primary"
                        disabled={setDefaultMut.isPending}
                        onPress={() => setDefaultMut.mutate(harness.id)}
                        theme={theme}
                      />
                      <ActionButton
                        label="Cancel"
                        onPress={() => setConfirmDefaultId(null)}
                        theme={theme}
                      />
                    </View>
                  </CalloutBanner>
                ) : null}

                {/* Live Endpoint Test Result */}
                {testResult ? (
                  <CalloutBanner
                    title={testResult.ok ? "Endpoint Probe Succeeded" : "Endpoint Probe Failed"}
                    message={`${testResult.message} (${testResult.latencyMs}ms)`}
                    tone={testResult.ok ? "success" : "danger"}
                    theme={theme}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      </SettingsSection>
    </View>
  );
}
