import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  Modal,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  EFFORT_OPTIONS,
  UPDATABLE_TOOL_IDS,
  clearSessionHistoryRpc,
  ensureDepsRpc,
  envStatusRpc,
  getInstallableCliCatalog,
  hostIdentityRpc,
  importPortableAccountsRpc,
  listAccountsRpc,
  updateSettingsRpc,
  updateToolsRpc,
  type EffortOption,
  type HostPlatform,
  type InstallableToolId,
  type QuotaDisplayMode,
  type ToolUpdateResult,
} from "../shared/contracts";
import { AccountCard } from "./account-card";
import { GatewayHarnessesSection } from "./gateway-harnesses";
import {
  getAntigravitlyHostsSnapshot,
  importAccountsFromPeerHost,
  refreshAllAntigravitlyHosts,
  subscribeAntigravitlyHosts,
} from "./host-registry";
import {
  ActionButton,
  CalloutBanner,
  StatusBadge,
  cleanRpcError,
  fontSizes,
} from "./ui-helpers";
import { ConnectionWizard } from "./wizard";

export function AntigravitlySettings({ theme, layout }: PluginSurfaceProps) {
  const colors = theme.colors;
  const sizes = fontSizes(theme);
  const compact = layout.compact;
  const toast = useToast();
  const queryClient = useQueryClient();

  const [binaryDraft, setBinaryDraft] = useState("");
  const [binaryDirty, setBinaryDirty] = useState(false);
  const [showWizard, setShowWizard] = useState(false);
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const [installPromptDeclined, setInstallPromptDeclined] = useState(false);
  const [confirmInstallStep, setConfirmInstallStep] = useState(false);
  const [agyApprovalModalOpen, setAgyApprovalModalOpen] = useState(false);
  const [updateResults, setUpdateResults] = useState<{
    results: ToolUpdateResult[];
    resyncedHarnesses: string[];
  } | null>(null);
  const [selectedInstallTools, setSelectedInstallTools] = useState<
    Record<InstallableToolId, boolean>
  >({
    gem: true,
    agy: true,
    pi: true,
  });

  const fetchEnv = useRpc(envStatusRpc);
  const ensureDeps = useRpc(ensureDepsRpc);
  const updateTools = useRpc(updateToolsRpc);
  const saveSettings = useRpc(updateSettingsRpc);
  const fetchAccounts = useRpc(listAccountsRpc);
  const clearHistory = useRpc(clearSessionHistoryRpc);
  const fetchIdentity = useRpc(hostIdentityRpc);
  const importPortableAccounts = useRpc(importPortableAccountsRpc);

  const registeredHosts = useSyncExternalStore(
    subscribeAntigravitlyHosts,
    getAntigravitlyHostsSnapshot,
    getAntigravitlyHostsSnapshot,
  );

  const identityQuery = useQuery({
    queryKey: ["antigravitly", "identity"],
    queryFn: () => fetchIdentity({}),
    retry: false,
  });

  useEffect(() => {
    void refreshAllAntigravitlyHosts().catch(() => {});
  }, []);

  const currentServerId = identityQuery.data?.serverId ?? "";
  const peerHostsWithAccounts = registeredHosts.filter(
    (h) => h.serverId && h.serverId !== currentServerId && (h.connectedWebCount > 0 || h.connectedAgyCount > 0),
  );

  const importFromPeerMutation = useMutation({
    mutationFn: (sourceServerId: string) =>
      importAccountsFromPeerHost(sourceServerId, (payload) => importPortableAccounts(payload)),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "env"] });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "gateway"] });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "harnesses"] });
      toast.show(
        `Synced ${res.importedCount} account${res.importedCount === 1 ? "" : "s"} from ${res.sourceHostname} (${res.webConnectedCount} Gemini Web, ${res.agyConnectedCount} Antigravity).`,
        { variant: "success" },
      );
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const envQuery = useQuery({
    queryKey: ["antigravitly", "env"],
    queryFn: () => fetchEnv({}),
    retry: false,
  });

  const accountsQuery = useQuery({
    queryKey: ["antigravitly", "accounts"],
    queryFn: () => fetchAccounts({}),
    refetchInterval: (query) =>
      query.state.data?.accounts.some((a) => a.activity?.status === "running") ? 1500 : false,
  });

  const health = envQuery.data?.health;
  const agyHealth = envQuery.data?.agyHealth;
  const piHealth = envQuery.data?.piHealth;
  const opencodeHealth = envQuery.data?.opencodeHealth;
  const codexHealth = envQuery.data?.codexHealth;
  const settings = envQuery.data?.settings;
  const hostPlatform: HostPlatform = health?.platform ?? "darwin";
  const quotaDisplayMode: QuotaDisplayMode = settings?.quotaDisplayMode ?? "consumed";
  const cliCatalog = getInstallableCliCatalog(hostPlatform);
  const missingTools: InstallableToolId[] = [
    ...(health && health.cliInstalled === false ? (["gem"] as const) : []),
    ...(agyHealth && !agyHealth.available ? (["agy"] as const) : []),
    ...(piHealth && !piHealth.available ? (["pi"] as const) : []),
  ];
  const approvedToolsToInstall = missingTools.filter((tool) => selectedInstallTools[tool]);
  const hasAnyUpdatableTool = Boolean(
    agyHealth?.available ||
      health?.cliInstalled ||
      piHealth?.available ||
      opencodeHealth?.available ||
      codexHealth?.available,
  );

  function handleRequestInstallAgy() {
    setInstallPromptDeclined(false);
    setSelectedInstallTools((prev) => ({ ...prev, agy: true }));
    setConfirmInstallStep(true);
    setAgyApprovalModalOpen(true);
  }

  useEffect(() => {
    if (settings && !binaryDirty) {
      setBinaryDraft(settings.gemBinaryPath);
    }
  }, [settings, binaryDirty]);

  const ensureDepsMutation = useMutation({
    mutationFn: (tools: InstallableToolId[]) => ensureDeps({ approved: true, tools }),
    onSuccess: (res, tools) => {
      setConfirmInstallStep(false);
      setAgyApprovalModalOpen(false);
      queryClient.setQueryData(["antigravitly", "env"], res);
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "harnesses"] });
      const installedNames = tools.filter((tool) => {
        if (tool === "gem") return Boolean(res.health.cliInstalled);
        if (tool === "agy") return res.agyHealth.available;
        return res.piHealth.available;
      });
      if (installedNames.length === tools.length) {
        toast.show(`Installed ${installedNames.join(", ")}.`, { variant: "success" });
      } else {
        const msg =
          (tools.includes("agy") && !res.agyHealth.available ? res.agyHealth.error : null) ??
          (tools.includes("pi") && !res.piHealth.available ? res.piHealth.error : null) ??
          (tools.includes("gem") && !res.health.cliInstalled ? res.health.error : null) ??
          "Some selected CLI tools did not finish installing.";
        toast.show(msg, { variant: "warning" });
      }
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const updateToolsMutation = useMutation({
    mutationFn: () => updateTools({ approved: true, tools: [...UPDATABLE_TOOL_IDS] }),
    onSuccess: (res) => {
      queryClient.setQueryData(["antigravitly", "env"], {
        health: res.health,
        agyHealth: res.agyHealth,
        piHealth: res.piHealth,
        opencodeHealth: res.opencodeHealth,
        codexHealth: res.codexHealth,
        settings: res.settings,
      });
      setUpdateResults({
        results: res.results,
        resyncedHarnesses: res.resyncedHarnesses,
      });
      void queryClient.invalidateQueries({ queryKey: ["antigravitly", "harnesses"] });
      const updatedCount = res.results.filter((r) => r.status === "updated").length;
      const failedCount = res.results.filter((r) => r.status === "failed").length;
      const upToDateCount = res.results.filter((r) => r.status === "up_to_date").length;
      if (failedCount > 0) {
        toast.show(
          `Updated ${updatedCount}, ${upToDateCount} up to date, ${failedCount} failed.`,
          { variant: "warning" },
        );
      } else if (updatedCount > 0) {
        toast.show(
          `Updated ${updatedCount} CLI ${updatedCount === 1 ? "tool" : "tools"}${res.resyncedHarnesses.length > 0 ? ` and synced ${res.resyncedHarnesses.join(", ")}` : ""}.`,
          { variant: "success" },
        );
      } else {
        toast.show("All installed CLIs and harnesses are already up to date.", {
          variant: "success",
        });
      }
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const updateSettingsMutation = useMutation({
    mutationFn: (patch: {
      gemBinaryPath?: string;
      defaultEffort?: EffortOption;
      showThinking?: boolean;
      quotaDisplayMode?: QuotaDisplayMode;
    }) => saveSettings(patch),
    onSuccess: (res) => {
      setBinaryDirty(false);
      setBinaryDraft(res.settings.gemBinaryPath);
      queryClient.setQueryData(["antigravitly", "env"], res);
      toast.show("Settings saved.", { variant: "success" });
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const clearHistoryMutation = useMutation({
    mutationFn: () => clearHistory({}),
    onSuccess: (res) => {
      setConfirmClearHistory(false);
      toast.show(
        `Cleared ${res.clearedCount} saved ${res.clearedCount === 1 ? "session" : "sessions"}.`,
        { variant: "info" },
      );
    },
    onError: (err) => toast.error(cleanRpcError(err)),
  });

  const accounts = accountsQuery.data?.accounts ?? [];
  const connectedCount = accounts.filter((a) => a.connected).length;

  function refreshAllAccounts() {
    void queryClient.invalidateQueries({ queryKey: ["antigravitly", "accounts"] });
  }

  const healthBadges = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      {codexHealth?.available ? (
        <StatusBadge
          label={codexHealth.version ?? "codex ready"}
          tone="success"
          theme={theme}
        />
      ) : null}
      {opencodeHealth?.available ? (
        <StatusBadge
          label={opencodeHealth.version ?? "opencode ready"}
          tone="success"
          theme={theme}
        />
      ) : null}
      {piHealth ? (
        <StatusBadge
          label={
            piHealth.available
              ? `pi ${piHealth.version ?? "ready"}`
              : piHealth.installing
                ? "pi installing..."
                : "pi missing"
          }
          tone={piHealth.available ? "success" : piHealth.installing ? "accent" : "warning"}
          theme={theme}
        />
      ) : null}
      {agyHealth ? (
        <StatusBadge
          label={
            agyHealth.available
              ? `agy ${agyHealth.version ?? "ready"}`
              : agyHealth.installing
                ? "agy installing..."
                : "agy missing"
          }
          tone={agyHealth.available ? "success" : agyHealth.installing ? "accent" : "warning"}
          theme={theme}
        />
      ) : null}
      {health ? (
        <StatusBadge
          label={
            health.cliInstalled
              ? (health.version ?? "gem ready")
              : "gem embedded (CLI optional)"
          }
          tone={health.available ? "success" : "danger"}
          theme={theme}
        />
      ) : null}
    </View>
  );

  const accountHeaderActions = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
      <ActionButton
        label={quotaDisplayMode === "consumed" ? "Showing: Consumed" : "Showing: Remaining"}
        icon="Gauge"
        disabled={updateSettingsMutation.isPending}
        onPress={() =>
          updateSettingsMutation.mutate({
            quotaDisplayMode: quotaDisplayMode === "consumed" ? "remaining" : "consumed",
          })
        }
        theme={theme}
      />
      <ActionButton
        label={showWizard ? "Hide Wizard" : "Add Account"}
        icon={showWizard ? "ChevronUp" : "Plus"}
        variant="primary"
        disabled={!health?.available}
        onPress={() => setShowWizard((prev) => !prev)}
        theme={theme}
      />
    </View>
  );

  return (
    <View style={{ gap: compact ? 18 : 24 }}>
      {/* Step 1: Embedded gem Runtime, agy & Harness CLI Health + One-Click Updater */}
      <SettingsSection
        title="Runtime & CLI Health (agy + gem + harnesses)"
        trailing={compact ? undefined : healthBadges}
      >
        <SettingsCard>
          <View style={{ padding: compact ? 12 : 16, gap: 12 }}>
            {compact ? healthBadges : null}
            {envQuery.isPending ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                Checking embedded gem runtime, agy, and Pi CLI on the Paseo daemon host...
              </Text>
            ) : null}

            {health?.available ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foreground, fontSize: sizes.base, fontWeight: "600" }}>
                  Embedded Gem Runtime Ready ({health.version ?? "native"})
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                  {health.cliInstalled && health.resolvedPath
                    ? `Optional gem CLI: ${health.resolvedPath} (${health.source}) · Host OS: ${health.platform}`
                    : `Optional gem CLI: not installed (embedded runtime handles Gemini Web in-process) · Host OS: ${health.platform}`}
                </Text>
                {agyHealth?.available ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    Antigravity CLI (agy {agyHealth.version ?? ""}): {agyHealth.resolvedPath}
                    {agyHealth.systemSignedInEmail
                      ? ` · System login: ${agyHealth.systemSignedInEmail}`
                      : " · No system sign-in"}
                  </Text>
                ) : null}
                {piHealth?.available ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    Pi CLI (pi {piHealth.version ?? ""}): {piHealth.resolvedPath}
                    {" · Optional Gemini harness engine"}
                  </Text>
                ) : null}
                {opencodeHealth?.available ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    OpenCode CLI ({opencodeHealth.version ?? "opencode"}): {opencodeHealth.resolvedPath}
                  </Text>
                ) : null}
                {codexHealth?.available ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                    Codex CLI ({codexHealth.version ?? "codex"}): {codexHealth.resolvedPath}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {missingTools.length > 0 && !installPromptDeclined ? (
              <CalloutBanner
                title="Optional CLI Tools Missing — Approval Required"
                message="Antigravitly does not download or run installers automatically on startup or health checks. Choose which missing tools you want to install from the sources below, or decline to leave them uninstalled."
                tone="warning"
                theme={theme}
              >
                <View style={{ gap: 8, marginTop: 4 }}>
                  {missingTools.map((toolId) => {
                    const desc = cliCatalog[toolId];
                    const checked = Boolean(selectedInstallTools[toolId]);
                    return (
                      <Pressable
                        key={toolId}
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked }}
                        disabled={ensureDepsMutation.isPending}
                        onPress={() => {
                          setConfirmInstallStep(false);
                          setSelectedInstallTools((prev) => ({
                            ...prev,
                            [toolId]: !prev[toolId],
                          }));
                        }}
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: checked ? colors.accent : colors.border,
                          backgroundColor: colors.surface0,
                          gap: 3,
                        }}
                      >
                        <Text
                          style={{
                            color: colors.foreground,
                            fontSize: sizes.sm,
                            fontWeight: "700",
                          }}
                        >
                          {checked ? "[x] " : "[ ] "}
                          {desc.name}
                        </Text>
                        <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                          {desc.purpose}
                        </Text>
                        <Text style={{ color: colors.foregroundMuted, fontSize: sizes.code }}>
                          Source: {desc.sourceUrl}
                        </Text>
                        {desc.fallbackSource ? (
                          <Text style={{ color: colors.foregroundMuted, fontSize: sizes.code }}>
                            Fallback: {desc.fallbackSource}
                          </Text>
                        ) : null}
                        <Text style={{ color: colors.foregroundMuted, fontSize: sizes.code }}>
                          Install target: {desc.targetPathHint}
                        </Text>
                      </Pressable>
                    );
                  })}

                  {confirmInstallStep && approvedToolsToInstall.length > 0 ? (
                    <View
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: colors.accent,
                        backgroundColor: colors.surface1,
                        gap: 8,
                      }}
                    >
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: sizes.sm,
                          fontWeight: "700",
                        }}
                      >
                        Confirm Download & Installation on Daemon Host
                      </Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                        Approve running the listed installer(s) for{" "}
                        {approvedToolsToInstall.join(", ")} on your Paseo daemon host now?
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        <ActionButton
                          label={
                            ensureDepsMutation.isPending
                              ? "Installing..."
                              : `Approve & Install (${approvedToolsToInstall.join(", ")})`
                          }
                          icon="Download"
                          variant="primary"
                          disabled={ensureDepsMutation.isPending}
                          onPress={() => ensureDepsMutation.mutate(approvedToolsToInstall)}
                          theme={theme}
                        />
                        <ActionButton
                          label="Decline (Leave Uninstalled)"
                          icon="X"
                          disabled={ensureDepsMutation.isPending}
                          onPress={() => {
                            setConfirmInstallStep(false);
                            setInstallPromptDeclined(true);
                            toast.show("Declined CLI installation. Missing tools left uninstalled.", {
                              variant: "info",
                            });
                          }}
                          theme={theme}
                        />
                      </View>
                    </View>
                  ) : (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      <ActionButton
                        label={
                          approvedToolsToInstall.length > 0
                            ? `Install Selected (${approvedToolsToInstall.join(", ")})...`
                            : "Select a Tool to Install"
                        }
                        icon="Download"
                        variant="primary"
                        disabled={
                          approvedToolsToInstall.length === 0 || ensureDepsMutation.isPending
                        }
                        onPress={() => setConfirmInstallStep(true)}
                        theme={theme}
                      />
                      <ActionButton
                        label="Decline (Leave Uninstalled)"
                        icon="X"
                        disabled={ensureDepsMutation.isPending}
                        onPress={() => {
                          setConfirmInstallStep(false);
                          setInstallPromptDeclined(true);
                          toast.show("Declined CLI installation. Missing tools left uninstalled.", {
                            variant: "info",
                          });
                        }}
                        theme={theme}
                      />
                    </View>
                  )}
                </View>
              </CalloutBanner>
            ) : null}

            {missingTools.length > 0 && installPromptDeclined ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                Optional CLI tools left uninstalled: {missingTools.join(", ")}. You can review and
                install them at any time.
              </Text>
            ) : null}

            <View style={{ gap: 8 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 18 }}>
                One-click update runs each installed CLI&apos;s native updater (agy update, gem
                update, pi update, opencode upgrade, codex update) and re-syncs enabled harnesses.
                Uninstalled CLIs are never downloaded without approval above.
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  label={
                    updateToolsMutation.isPending
                      ? "Updating CLIs & Harnesses..."
                      : "Update All (agy, Gem, Pi, OpenCode, Codex)"
                  }
                  icon="ArrowUpCircle"
                  variant="primary"
                  disabled={!hasAnyUpdatableTool || updateToolsMutation.isPending || ensureDepsMutation.isPending}
                  onPress={() => updateToolsMutation.mutate()}
                  theme={theme}
                />
                {missingTools.length > 0 && installPromptDeclined ? (
                  <ActionButton
                    label="Review Optional CLI Installers..."
                    icon="Download"
                    disabled={ensureDepsMutation.isPending}
                    onPress={() => {
                      setInstallPromptDeclined(false);
                      setConfirmInstallStep(false);
                    }}
                    theme={theme}
                  />
                ) : null}
                <ActionButton
                  label="Re-check"
                  icon="RefreshCw"
                  disabled={envQuery.isFetching}
                  onPress={() => {
                    void envQuery.refetch();
                  }}
                  theme={theme}
                />
              </View>

              {updateResults ? (
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface0,
                    gap: 6,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
                    Last Update Results
                  </Text>
                  {updateResults.results.map((item) => (
                    <View
                      key={item.tool}
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 6,
                      }}
                    >
                      <Text style={{ color: colors.foreground, fontSize: sizes.sm, flexShrink: 1 }}>
                        {item.label}: {item.message}
                      </Text>
                      <StatusBadge
                        label={
                          item.status === "updated"
                            ? "Updated"
                            : item.status === "up_to_date"
                              ? "Up to Date"
                              : item.status === "not_installed"
                                ? "Not Installed"
                                : "Failed"
                        }
                        tone={
                          item.status === "updated" || item.status === "up_to_date"
                            ? "success"
                            : item.status === "not_installed"
                              ? "neutral"
                              : "danger"
                        }
                        theme={theme}
                      />
                    </View>
                  ))}
                  {updateResults.resyncedHarnesses.length > 0 ? (
                    <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                      Re-synced harness configs: {updateResults.resyncedHarnesses.join(", ")}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>

            {/* Optional custom gem binary override */}
            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "600" }}>
                Custom gem CLI Path (optional)
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                Leave blank to use Antigravitly&apos;s built-in TypeScript gem runtime or an
                installed gem CLI on your PATH.
              </Text>
              <View
                style={{
                  flexDirection: compact ? "column" : "row",
                  gap: 8,
                  alignItems: compact ? "stretch" : "center",
                }}
              >
                <TextInput
                  accessibilityLabel="Custom gem binary path"
                  value={binaryDraft}
                  onChangeText={(text) => {
                    setBinaryDraft(text);
                    setBinaryDirty(true);
                  }}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder={
                    hostPlatform === "win32"
                      ? "C:\\Users\\you\\.local\\bin\\gem.cmd"
                      : "/Users/you/.local/bin/gem"
                  }
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    flex: 1,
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
                <ActionButton
                  label={updateSettingsMutation.isPending ? "Saving..." : "Save Path"}
                  icon="Check"
                  variant="primary"
                  disabled={!binaryDirty || updateSettingsMutation.isPending}
                  onPress={() =>
                    updateSettingsMutation.mutate({ gemBinaryPath: binaryDraft.trim() })
                  }
                  theme={theme}
                />
              </View>
            </View>
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* Step 2 & 3: Connected Google Accounts (Antigravity + Gemini Web) */}
      <SettingsSection
        title={`Connected Google Accounts (${connectedCount}/${accounts.length})`}
        trailing={compact ? undefined : accountHeaderActions}
      >
        <View style={{ gap: 12 }}>
          {compact ? accountHeaderActions : null}

          {(hostPlatform === "other" || hostPlatform === "win32" || connectedCount < accounts.length) &&
          peerHostsWithAccounts.length > 0 ? (
            <CalloutBanner
              title="One-Click Sync from Connected Host"
              message="Transfer fresh Gemini Web cookies and Antigravity OAuth tokens directly from another connected Paseo host (no Copy as cURL needed)."
              tone="accent"
              theme={theme}
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                {peerHostsWithAccounts.map((peer) => (
                  <ActionButton
                    key={peer.serverId}
                    label={
                      importFromPeerMutation.isPending &&
                      importFromPeerMutation.variables === peer.serverId
                        ? `Syncing from ${peer.hostname}...`
                        : `Import from ${peer.hostname} (${Math.max(peer.connectedWebCount, peer.connectedAgyCount)} connected)`
                    }
                    icon="Download"
                    variant="primary"
                    disabled={importFromPeerMutation.isPending}
                    onPress={() => importFromPeerMutation.mutate(peer.serverId)}
                    theme={theme}
                  />
                ))}
              </View>
            </CalloutBanner>
          ) : null}

          {showWizard ? (
            <ConnectionWizard
              theme={theme}
              compact={compact}
              platform={hostPlatform}
              agyAvailable={Boolean(agyHealth?.available)}
              peerHosts={peerHostsWithAccounts}
              onImportFromPeer={(serverId) => importFromPeerMutation.mutateAsync(serverId)}
              onRequestInstallAgy={handleRequestInstallAgy}
              onConnected={() => {
                setShowWizard(false);
                refreshAllAccounts();
              }}
              onClose={() => setShowWizard(false)}
            />
          ) : null}

          {accountsQuery.isPending ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
              Loading connected accounts...
            </Text>
          ) : null}

          {accountsQuery.isError ? (
            <CalloutBanner
              title="Could Not Load Accounts"
              message={cleanRpcError(accountsQuery.error)}
              tone="danger"
              theme={theme}
            />
          ) : null}

          {accountsQuery.isSuccess && accounts.length === 0 && !showWizard ? (
            <CalloutBanner
              title="No Gemini Web Accounts Connected Yet"
              message="Click Add Account above to scan your Chromium browser profiles or import a signed-in Google session via Copy as cURL."
              tone="neutral"
              theme={theme}
            >
              <View style={{ flexDirection: "row", marginTop: 4 }}>
                <ActionButton
                  label="Start Account Wizard"
                  icon="Sparkles"
                  variant="primary"
                  disabled={!health?.available}
                  onPress={() => setShowWizard(true)}
                  theme={theme}
                />
              </View>
            </CalloutBanner>
          ) : null}

          {accounts.map((account) => (
            <AccountCard
              key={account.id}
              account={account}
              theme={theme}
              compact={compact}
              hostPlatform={hostPlatform}
              quotaDisplayMode={quotaDisplayMode}
              agyAvailable={Boolean(agyHealth?.available)}
              agyChecking={envQuery.isPending}
              onRequestInstallAgy={handleRequestInstallAgy}
              onChanged={refreshAllAccounts}
            />
          ))}
        </View>
      </SettingsSection>

      {/* Step 4: Local Gem Gateway & Agentic Coding Harnesses */}
      <GatewayHarnessesSection
        theme={theme}
        compact={compact}
        gemAvailable={Boolean(health?.available)}
        hasConnectedAccount={connectedCount > 0}
        settings={settings}
      />

      {/* Provider Defaults & Data Hygiene */}
      <SettingsSection title="Provider Defaults & Privacy">
        <SettingsCard>
          <SettingsSelect
            label="Quota Bar Display"
            hint="Choose whether Antigravity and Gemini quota bars show consumed (% used) or remaining (% left)."
            value={quotaDisplayMode}
            options={[
              { value: "consumed", label: "Consumed (% used)" },
              { value: "remaining", label: "Remaining (% left)" },
            ]}
            disabled={updateSettingsMutation.isPending}
            onValueChange={(value) =>
              updateSettingsMutation.mutate({ quotaDisplayMode: value as QuotaDisplayMode })
            }
          />

          <SettingsSelect
            label="Default Thinking Effort"
            hint="Default Gemini reasoning level (Low / Medium / High) for new Gemini sessions."
            value={settings?.defaultEffort ?? "high"}
            options={EFFORT_OPTIONS.map((opt) => ({
              value: opt,
              label: opt[0].toUpperCase() + opt.slice(1),
            }))}
            disabled={updateSettingsMutation.isPending}
            onValueChange={(value) =>
              updateSettingsMutation.mutate({ defaultEffort: value as EffortOption })
            }
          />

          <SettingsSwitch
            label="Show Reasoning Blocks"
            hint="Stream Gemini thinking summaries into Paseo chat timelines when exposed by gem."
            value={settings?.showThinking ?? true}
            disabled={updateSettingsMutation.isPending}
            onValueChange={(value) => updateSettingsMutation.mutate({ showThinking: value })}
          />

          <SettingsRow
            label="Saved Session History"
            hint="Antigravitly stores local session history under $PASEO_HOME/plugin-data/antigravitly/sessions with private file permissions."
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {confirmClearHistory ? (
                <>
                  <ActionButton
                    label={clearHistoryMutation.isPending ? "Clearing..." : "Confirm Clear"}
                    icon="Trash2"
                    variant="danger"
                    disabled={clearHistoryMutation.isPending}
                    onPress={() => clearHistoryMutation.mutate()}
                    theme={theme}
                  />
                  <ActionButton
                    label="Cancel"
                    onPress={() => setConfirmClearHistory(false)}
                    theme={theme}
                  />
                </>
              ) : (
                <ActionButton
                  label="Clear Session History"
                  icon="Trash2"
                  onPress={() => setConfirmClearHistory(true)}
                  theme={theme}
                />
              )}
            </View>
          </SettingsRow>

          <View style={{ paddingHorizontal: compact ? 12 : 16, paddingBottom: 14 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 19 }}>
              Security & isolation: Session cookies and tokens are stored strictly on the Paseo
              daemon host with owner-only permissions (0600 on macOS/Linux) and are never logged or
              sent to Paseo clients. Antigravitly runs strictly as its own provider and never
              modifies or intercepts other Paseo providers.
            </Text>
          </View>
        </SettingsCard>
      </SettingsSection>

      {/* Focused Approval Modal when Antigravity sign-in is requested while agy is not installed */}
      {agyApprovalModalOpen && !agyHealth?.available ? (
        <Modal
          title="Approval Required — Install Antigravity CLI (agy)"
          open={agyApprovalModalOpen}
          onOpenChange={(next) => {
            if (!next && !ensureDepsMutation.isPending) {
              setAgyApprovalModalOpen(false);
            }
          }}
        >
          <Modal.Content>
            <View style={{ gap: 12 }}>
              <Text style={{ color: colors.foreground, fontSize: sizes.sm, lineHeight: 19 }}>
                Starting Antigravity sign-in requires Google&apos;s Antigravity CLI (agy), which is
                not currently installed on your Paseo daemon host. Antigravitly never downloads or
                runs installers without your explicit approval.
              </Text>
              <View
                style={{
                  padding: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                  gap: 4,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: sizes.sm, fontWeight: "700" }}>
                  {cliCatalog.agy.name}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm }}>
                  {cliCatalog.agy.purpose}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.code }}>
                  Source: {cliCatalog.agy.sourceUrl}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: sizes.code }}>
                  Install target: {cliCatalog.agy.targetPathHint}
                </Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ActionButton
                  label={ensureDepsMutation.isPending ? "Installing agy..." : "Approve & Install (agy)"}
                  icon="Download"
                  variant="primary"
                  disabled={ensureDepsMutation.isPending}
                  onPress={() => ensureDepsMutation.mutate(["agy"])}
                  theme={theme}
                />
                <ActionButton
                  label="Decline (Leave Uninstalled)"
                  icon="X"
                  disabled={ensureDepsMutation.isPending}
                  onPress={() => {
                    setAgyApprovalModalOpen(false);
                    setConfirmInstallStep(false);
                    setInstallPromptDeclined(true);
                    toast.show("Declined agy installation. Antigravity CLI left uninstalled.", {
                      variant: "info",
                    });
                  }}
                  theme={theme}
                />
              </View>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
