import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  agyCancelLoginRpc,
  agyCompleteLoginRpc,
  agyDisconnectRpc,
  agyHostUsageMetaRpc,
  agyRefreshLoginRpc,
  agySetActiveAccountRpc,
  agyStartLoginRpc,
  agySyncAccountSwitchRpc,
  agyUsageRpc,
  clearSessionHistoryRpc,
  connectBrowserAccountsRpc,
  disconnectAccountRpc,
  ensureDepsRpc,
  envStatusRpc,
  gatewayRestartRpc,
  gatewayRevealKeyRpc,
  gatewaySelectAccountRpc,
  gatewayStartRpc,
  gatewayStatusRpc,
  gatewayStopRpc,
  getAccountUsageRpc,
  getProfileScanRpc,
  importCurlAccountRpc,
  inspectCurlRpc,
  listAccountsRpc,
  listBrowsersRpc,
  listHarnessesRpc,
  PROVIDER_ID,
  reconnectAccountRpc,
  refreshAccountRpc,
  removeAccountRpc,
  scanBrowserProfileRpc,
  setDefaultAccountRpc,
  setDefaultHarnessRpc,
  syncHarnessesRpc,
  testHarnessEndpointRpc,
  unsyncHarnessRpc,
  updateAccountRpc,
  updateSettingsRpc,
  updateToolsRpc,
  type AccountSummary,
  type HarnessId,
} from "./shared/contracts";
import { isGeminiWebHarnessModel } from "./shared/models";
import { createAccountManager } from "./server/accounts";
import { createAntigravityManager } from "./server/antigravity";
import { discoverInstalledBrowsers, normalizeHostPlatform } from "./server/browsers";
import { AntigravitlyError } from "./server/errors";
import { createGatewayManager } from "./server/gateway";
import { checkGemHealth, ensureGemInstalled } from "./server/gem";
import { createHarnessManager } from "./server/harnesses";
import { checkPiHealth, ensurePiInstalled } from "./server/pi";
import { createAntigravitlyProvider } from "./server/provider";
import { createSettingsStore, resolvePluginDataRoot } from "./server/settings";
import { checkHarnessCliHealth, updateInstalledCliTools } from "./server/updater";
import {
  createAntigravitlyUsageSource,
  createExtraAntigravityUsageSource,
} from "./server/usage-source";

export default function contribute(server: PluginServerContext) {
  const dataRoot = resolvePluginDataRoot();
  const settingsStore = createSettingsStore(dataRoot);
  const accounts = createAccountManager(dataRoot, settingsStore);
  const antigravity = createAntigravityManager(dataRoot, settingsStore);
  const gateway = createGatewayManager(dataRoot, settingsStore, accounts);
  const harnesses = createHarnessManager(settingsStore, gateway);
  async function ensureGatewayAutoStarted(): Promise<void> {
    const settings = await settingsStore.read();
    if (!settings.gatewayAutoStart) return;
    const status = await gateway.getStatus().catch(() => null);
    if (status?.running) return;
    const active = await accounts.getActiveAccountSessionPaths();
    if (!active) return;
    await gateway.start();
    await harnesses.resyncEnabledIfAuto();
  }

  const provider = createAntigravitlyProvider(
    accounts,
    settingsStore,
    join(dataRoot, "sessions"),
    {
      onAccountsRecovered: () => {
        void ensureGatewayAutoStarted().catch(() => {});
      },
    },
  );
  const geminiWebUsageSource = createAntigravitlyUsageSource(
    accounts,
    provider.getAgentAccountId,
  );
  const extraAgyUsageSource = createExtraAntigravityUsageSource(accounts, antigravity);
  const activeAgyAccountByAgentId = new Map<string, string>();
  const pendingAgyReloadAgentIds = new Set<string>();

  server.registerProvider(provider.registration);
  server.registerUsageSource(extraAgyUsageSource);
  server.registerUsageSource(geminiWebUsageSource);

  async function resolveEffectiveAgyAccountId(
    requestedId: string | null | undefined,
  ): Promise<string | null> {
    const [{ accounts: all }, settings] = await Promise.all([
      accounts.list(),
      settingsStore.read(),
    ]);
    const preferredId = (requestedId ?? "").trim() || settings.activeAgyAccountId;
    if (preferredId) {
      const match = all.find((a) => a.id === preferredId);
      if (match) return match.id;
    }
    for (const acc of all) {
      const link = await antigravity.resolveLinkForAccount(acc);
      if (link.mode === "system" && link.connected) return acc.id;
    }
    return null;
  }

  async function hydrateAccountWithAgy(account: AccountSummary): Promise<AccountSummary> {
    const link = await antigravity.resolveLinkForAccount(account);
    return { ...account, antigravity: link };
  }

  async function requireAccountById(id: string): Promise<AccountSummary> {
    const { accounts: all } = await accounts.list();
    const match = all.find((a) => a.id === id);
    if (!match) {
      throw new AntigravitlyError("ACCOUNT_NOT_FOUND", "Account not found.");
    }
    return match;
  }

  // Routes Antigravity (`agy`), Gemini (`antigravitly`), and Pi/OpenCode/Codex Gemini Web sessions
  // to their selected account and passes session account locators for single-account Usage popovers.
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.provider === PROVIDER_ID) {
      const metaId =
        typeof request.metadata?.["antigravitly.webAccountId"] === "string"
          ? request.metadata["antigravitly.webAccountId"].trim()
          : "";
      const { defaultAccountId } = await accounts.list();
      const targetAccountId =
        metaId || provider.getAgentAccountId(request.agentId) || defaultAccountId || "";
      if (targetAccountId) {
        provider.setAgentAccountId(request.agentId, targetAccountId);
      }
      return {
        ...request,
        env: {
          ...request.env,
          ANTIGRAVITLY_AGENT_ID: request.agentId,
          ...(targetAccountId ? { ANTIGRAVITLY_ACCOUNT_ID: targetAccountId } : {}),
        },
      };
    }

    if (
      request.provider === "pi" ||
      request.provider === "opencode" ||
      request.provider === "codex"
    ) {
      const metaId =
        typeof request.metadata?.["antigravitly.webAccountId"] === "string"
          ? request.metadata["antigravitly.webAccountId"].trim()
          : "";
      if (metaId) {
        await gateway.syncAccountCredentialsById(metaId).catch(() => {});
      }
      return;
    }

    if (request.provider !== "antigravity") return;
    pendingAgyReloadAgentIds.delete(request.agentId);
    const sessionRequestedId =
      typeof request.metadata?.["antigravitly.agyAccountId"] === "string"
        ? request.metadata["antigravitly.agyAccountId"].trim()
        : "";
    const settings = await settingsStore.read();
    const targetAccountId = sessionRequestedId || settings.activeAgyAccountId;
    const effectiveAgyId = await resolveEffectiveAgyAccountId(sessionRequestedId);
    if (effectiveAgyId) {
      activeAgyAccountByAgentId.set(request.agentId, effectiveAgyId);
    }
    if (!targetAccountId) return;

    const all = (await accounts.list()).accounts;
    const match = all.find((a) => a.id === targetAccountId);
    if (!match) return;
    const link = await antigravity.resolveLinkForAccount(match);
    if (link.mode !== "isolated" || !link.connected) return;

    const isolatedHome = await antigravity.getIsolatedHomeIfActive(match.id);
    if (!isolatedHome) return;

    const realHome = homedir();
    const isolatedGeminiDir = join(isolatedHome, ".gemini");
    // If SKILLsly or MCPsly already configured a `--gemini-dir` shadow before this hook ran,
    // merge their `config/` with this isolated account's `antigravity-cli` OAuth token.
    let existingGeminiDir = request.env?.PASEO_AGY_GEMINI_DIR?.trim() || "";
    if (!existingGeminiDir && Array.isArray(request.wrap)) {
      const idx = request.wrap.indexOf("--gemini-dir");
      if (idx >= 0 && typeof request.wrap[idx + 1] === "string") {
        existingGeminiDir = request.wrap[idx + 1]!.trim();
      }
    }

    // Keep request.env.HOME at the real user home on POSIX so Paseo's built-in `antigravity`
    // usage source does not spawn duplicate unlabeled host cards per active isolated session;
    // agy acp binds OAuth strictly via `--gemini-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.
    const extraEnv: Record<string, string> = {
      ANTIGRAVITLY_AGY_ACCOUNT_ID: match.id,
      PASEO_AGY_REAL_HOME: realHome,
      PASEO_AGY_AUTH_GEMINI_DIR: isolatedGeminiDir,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    };
    if (process.platform === "win32") {
      extraEnv.HOME = isolatedHome;
      extraEnv.USERPROFILE = isolatedHome;
    }

    // Ensure sibling wrappers (SKILLsly / MCPsly) still locate `~/.local/bin/agy` on PATH.
    if (process.platform !== "win32") {
      const localBin = join(realHome, ".local", "bin");
      const existingPath = request.env?.PATH ?? process.env.PATH ?? "";
      const segments = existingPath.split(delimiter).filter(Boolean);
      if (!segments.includes(localBin)) {
        extraEnv.PATH = [localBin, ...segments].join(delimiter);
      }
    }

    if (existingGeminiDir) {
      const mergedGemini = await antigravity
        .prepareSessionGeminiDir(request.agentId, isolatedHome, existingGeminiDir)
        .catch(() => isolatedGeminiDir);
      extraEnv.PASEO_AGY_GEMINI_DIR = mergedGemini;
      return {
        ...request,
        env: {
          ...request.env,
          ...extraEnv,
        },
      };
    }

    // If no sibling plugin attached a wrap yet (Antigravitly runs before SKILLsly/MCPsly),
    // install our cooperative wrap launcher so any later PASEO_AGY_GEMINI_DIR set by SKILLsly
    // is merged with this isolated account's OAuth token at launch time.
    if (!request.wrap) {
      const { nodeBin, wrapScript } = await antigravity.ensureAgyWrapLauncher();
      const mergedDir = antigravity.mergedSessionGeminiDirPath(request.agentId);
      return {
        ...request,
        env: {
          ...request.env,
          ...extraEnv,
        },
        wrap: [
          nodeBin,
          wrapScript,
          "--auth-gemini-dir",
          isolatedGeminiDir,
          "--merged-dir",
          mergedDir,
        ],
      };
    }

    // Fallback when an unrecognized wrapper owns request.wrap without PASEO_AGY_GEMINI_DIR.
    extraEnv.HOME = isolatedHome;
    extraEnv.USERPROFILE = isolatedHome;
    return {
      ...request,
      env: {
        ...request.env,
        ...extraEnv,
      },
    };
  });

  // Sync the gateway credentials right before each Pi / OpenCode / Codex turn that targets a Gemini Web model
  // so per-session account choices take effect immediately even on already-running agents.
  const removeTurnBeforeHook = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    if (
      agent.provider !== "pi" &&
      agent.provider !== "opencode" &&
      agent.provider !== "codex"
    ) {
      return;
    }
    const snap = await paseo.agents.ref(agent.id).refresh().catch(() => null);
    const activeModel = snap?.agent.model ?? snap?.agent.runtimeInfo?.model ?? null;
    if (!isGeminiWebHarnessModel(agent.provider, activeModel)) return;
    const metaId =
      typeof agent.metadata?.["antigravitly.webAccountId"] === "string"
        ? agent.metadata["antigravitly.webAccountId"].trim()
        : "";
    const { defaultAccountId } = await accounts.list();
    const targetAccountId = metaId || defaultAccountId || "";
    if (targetAccountId) {
      await gateway.syncAccountCredentialsById(targetAccountId).catch(() => {});
    }
  });

  // Stamp which account actually executed each completed turn so Forkly's warm-cache countdown
  // stays consistent across Antigravity, Gemini, and Pi/OpenCode/Codex Gemini Web account switches.
  const removeTurnAfterHook = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome }, { paseo }) => {
      if (agent.provider === "antigravity" && pendingAgyReloadAgentIds.delete(agent.id)) {
        if (outcome.kind === "completed") {
          const metaId =
            typeof agent.metadata?.["antigravitly.agyAccountId"] === "string"
              ? agent.metadata["antigravitly.agyAccountId"].trim()
              : "";
          const executedId =
            activeAgyAccountByAgentId.get(agent.id) ||
            (await resolveEffectiveAgyAccountId(metaId));
          if (executedId) {
            await paseo.agents
              .ref(agent.id)
              .setMetadata({ "antigravitly.lastTurnAccountId": executedId })
              .catch(() => {});
          }
        }
        await paseo.agents.ref(agent.id).reload().catch(() => {});
        return;
      }

      if (outcome.kind !== "completed") return;
      if (agent.provider === PROVIDER_ID) {
        const metaId =
          typeof agent.metadata?.["antigravitly.webAccountId"] === "string"
            ? agent.metadata["antigravitly.webAccountId"].trim()
            : "";
        const { defaultAccountId } = await accounts.list();
        const executedId =
          provider.getAgentAccountId(agent.id) || metaId || defaultAccountId || "";
        if (!executedId) return;
        await paseo.agents
          .ref(agent.id)
          .setMetadata({ "antigravitly.lastTurnAccountId": executedId })
          .catch(() => {});
        return;
      }

      if (
        agent.provider === "pi" ||
        agent.provider === "opencode" ||
        agent.provider === "codex"
      ) {
        const snap = await paseo.agents.ref(agent.id).refresh().catch(() => null);
        const activeModel = snap?.agent.model ?? snap?.agent.runtimeInfo?.model ?? null;
        if (!isGeminiWebHarnessModel(agent.provider, activeModel)) return;
        const metaId =
          typeof agent.metadata?.["antigravitly.webAccountId"] === "string"
            ? agent.metadata["antigravitly.webAccountId"].trim()
            : "";
        const { defaultAccountId } = await accounts.list();
        const executedId = metaId || defaultAccountId || "";
        if (!executedId) return;
        await paseo.agents
          .ref(agent.id)
          .setMetadata({ "antigravitly.lastTurnAccountId": executedId })
          .catch(() => {});
        return;
      }

      if (agent.provider === "antigravity") {
        const metaId =
          typeof agent.metadata?.["antigravitly.agyAccountId"] === "string"
            ? agent.metadata["antigravitly.agyAccountId"].trim()
            : "";
        const executedId =
          activeAgyAccountByAgentId.get(agent.id) ||
          (await resolveEffectiveAgyAccountId(metaId));
        if (!executedId) return;
        await paseo.agents
          .ref(agent.id)
          .setMetadata({ "antigravitly.lastTurnAccountId": executedId })
          .catch(() => {});
      }
    },
  );

  const removeCloseHook = server.addHook("agent.close.after", async ({ agent }) => {
    activeAgyAccountByAgentId.delete(agent.id);
    pendingAgyReloadAgentIds.delete(agent.id);
    provider.clearAgentAccountId(agent.id);
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    await antigravity.cleanupSessionGeminiDir(agent.id);
  });

  // Sync active account credentials to the local gateway and resync enabled harnesses on change.
  const stopAccountWatch = accounts.onChange(() => {
    void gateway
      .onActiveAccountChanged()
      .then((wasRunning) => {
        if (wasRunning) return harnesses.resyncEnabledIfAuto();
      })
      .catch(() => {});
  });

  let wakeRetryTimer: ReturnType<typeof setTimeout> | null = null;

  async function runBootAccountRecoveryAndGateway(): Promise<boolean> {
    const { accounts: before } = await accounts.list();
    const hasExpiredBrowser = before.some(
      (a) => a.source.kind === "browser" && (a.health === "expired" || a.health === "error"),
    );
    if (hasExpiredBrowser) {
      await accounts.reconnectExpiredBrowserAccounts().catch(() => 0);
    }
    const settings = await settingsStore.read();
    if (settings.gatewayAutoStart) {
      const active = await accounts.getActiveAccountSessionPaths();
      if (active) {
        const status = await gateway.getStatus().catch(() => null);
        if (!status?.running) {
          await gateway.start();
          await harnesses.resyncEnabledIfAuto();
        }
      }
    }
    const { accounts: after } = await accounts.list();
    return after.some(
      (a) => a.source.kind === "browser" && (a.health === "expired" || a.health === "error"),
    );
  }

  // Warm persisted/live host Antigravity email in background so Usage cards resolve immediately.
  void antigravity.getSystemSignedInEmail().catch(() => {});

  // On boot, never download or run external CLI installers (`gem`, `agy`, `pi`).
  // Recover expired browser-linked accounts and start the loopback gateway if enabled; if expired
  // accounts remain (e.g. wake-from-sleep before Wi-Fi is ready), retry once after 15s.
  void runBootAccountRecoveryAndGateway()
    .then((stillExpired) => {
      if (!stillExpired) return;
      wakeRetryTimer = setTimeout(() => {
        wakeRetryTimer = null;
        void runBootAccountRecoveryAndGateway().catch(() => {});
      }, 15_000);
      (wakeRetryTimer as unknown as { unref?: () => void }).unref?.();
    })
    .catch((err: unknown) => {
      console.error(
        "[antigravitly] Boot recovery / gateway auto-start skipped:",
        err instanceof Error ? err.message : String(err),
      );
    });

  async function readFullEnvStatus() {
    const settings = await settingsStore.read();
    const [health, agyHealth, piHealth, opencodeHealth, codexHealth] = await Promise.all([
      checkGemHealth(dataRoot, settings.gemBinaryPath),
      antigravity.checkHealth(),
      checkPiHealth(),
      checkHarnessCliHealth("opencode"),
      checkHarnessCliHealth("codex"),
    ]);
    return { health, agyHealth, piHealth, opencodeHealth, codexHealth, settings };
  }

  server.handle(envStatusRpc, async () => readFullEnvStatus());

  // Runs only the specific CLI installer(s) the user explicitly approved via the confirmation UI.
  server.handle(ensureDepsRpc, async ({ approved, tools }, { paseo }) => {
    if (approved !== true || tools.length === 0) {
      throw new AntigravitlyError(
        "UPSTREAM_ERROR",
        "Explicit user approval and at least one tool selection are required before installing CLI tools.",
      );
    }
    const settings = await settingsStore.read();
    const wantGem = tools.includes("gem");
    const wantAgy = tools.includes("agy");
    const wantPi = tools.includes("pi");

    const [gemInstallRes, agyHealth, piHealth, opencodeHealth, codexHealth] = await Promise.all([
      wantGem ? ensureGemInstalled(dataRoot).catch(() => null) : Promise.resolve(null),
      wantAgy ? antigravity.ensureInstalled() : antigravity.checkHealth(),
      wantPi ? ensurePiInstalled() : checkPiHealth(),
      checkHarnessCliHealth("opencode"),
      checkHarnessCliHealth("codex"),
    ]);
    const health = await checkGemHealth(dataRoot, settings.gemBinaryPath);
    if (gemInstallRes?.autoInstalled) {
      health.autoInstalled = true;
    }
    if (wantPi && piHealth.available) {
      await harnesses.resyncEnabledIfAuto().catch(() => {});
      void paseo.providers.refresh({ providers: ["pi"] }).catch(() => {});
    }
    return { health, agyHealth, piHealth, opencodeHealth, codexHealth, settings };
  });

  // Explicit user-triggered updater: updates already-installed CLIs via their native update commands
  // (never installs missing tools) and re-syncs installed harnesses.
  server.handle(updateToolsRpc, async ({ approved, tools }, { paseo }) => {
    if (approved !== true || tools.length === 0) {
      throw new AntigravitlyError(
        "UPSTREAM_ERROR",
        "Explicit user approval is required before updating CLI tools.",
      );
    }
    const settings = await settingsStore.read();
    const results = await updateInstalledCliTools(tools, {
      customGemBinaryPath: settings.gemBinaryPath,
    });

    const resyncedHarnesses: HarnessId[] = [];
    const gw = await gateway.readInternalCredentials().catch(() => null);
    if (gw?.apiKey) {
      const { harnesses: allHarnesses } = await harnesses.list().catch(() => ({ harnesses: [] }));
      const toResync = allHarnesses
        .filter(
          (h) =>
            h.installed &&
            (h.enabled || h.status === "synced" || h.status === "out_of_sync"),
        )
        .map((h) => h.id);
      if (toResync.length > 0) {
        const synced = await harnesses.sync(toResync).catch(() => []);
        for (const item of synced) resyncedHarnesses.push(item.harness.id);
      }
    }

    // Apply "Provider · Model" display naming to all models in every updated installed harness
    // (Pi, Codex, OpenCode), leaving the 10 exact exempt names untouched.
    const harnessToolsToNormalize = tools.filter(
      (t): t is HarnessId => t === "pi" || t === "opencode" || t === "codex",
    );
    if (harnessToolsToNormalize.length > 0) {
      const normalized = await harnesses.applyModelNaming(harnessToolsToNormalize).catch(() => []);
      for (const id of normalized) {
        if (!resyncedHarnesses.includes(id)) resyncedHarnesses.push(id);
      }
    }

    const providersToRefresh: string[] = [];
    if (tools.includes("agy")) providersToRefresh.push("antigravity");
    if (tools.includes("gem")) providersToRefresh.push(PROVIDER_ID);
    if (tools.includes("pi")) providersToRefresh.push("pi");
    if (tools.includes("opencode")) providersToRefresh.push("opencode");
    if (tools.includes("codex")) providersToRefresh.push("codex");
    if (providersToRefresh.length > 0) {
      void paseo.providers.refresh({ providers: providersToRefresh }).catch(() => {});
    }

    const envSnapshot = await readFullEnvStatus();
    return {
      results,
      resyncedHarnesses,
      ...envSnapshot,
    };
  });

  server.handle(updateSettingsRpc, async (input) => {
    await settingsStore.update(input);
    if (input.piWireApi !== undefined) {
      await harnesses.resyncEnabledIfAuto().catch(() => {});
    }
    return readFullEnvStatus();
  });

  server.handle(listBrowsersRpc, async () => {
    const browsers = await discoverInstalledBrowsers();
    return {
      platform: normalizeHostPlatform(process.platform),
      browsers,
    };
  });

  server.handle(scanBrowserProfileRpc, ({ browser, profileDir }) =>
    accounts.scanBrowserProfile(browser, profileDir),
  );

  server.handle(getProfileScanRpc, ({ browser, profileDir }) =>
    accounts.getProfileScan(browser, profileDir),
  );

  server.handle(listAccountsRpc, async () => {
    const [{ accounts: list, defaultAccountId }, settings] = await Promise.all([
      accounts.list(),
      settingsStore.read(),
    ]);
    const hydrated = await Promise.all(list.map(hydrateAccountWithAgy));
    return {
      accounts: hydrated,
      defaultAccountId,
      activeAgyAccountId: settings.activeAgyAccountId,
    };
  });

  server.handle(connectBrowserAccountsRpc, async (input, { paseo }) => {
    const connected = await accounts.connectBrowserAccounts(input);
    const hydrated = await Promise.all(connected.map(hydrateAccountWithAgy));
    void ensureGatewayAutoStarted().catch(() => {});
    void paseo.providers.refresh({ providers: [PROVIDER_ID] }).catch(() => {});
    return { accounts: hydrated };
  });

  server.handle(inspectCurlRpc, ({ rawInput }) => accounts.inspectCurl(rawInput));

  server.handle(importCurlAccountRpc, async (input, { paseo }) => {
    const account = await accounts.importCurlAccount(input);
    void ensureGatewayAutoStarted().catch(() => {});
    void paseo.providers.refresh({ providers: [PROVIDER_ID] }).catch(() => {});
    return { account: await hydrateAccountWithAgy(account) };
  });

  server.handle(refreshAccountRpc, async ({ id }) => {
    const account = await accounts.refresh(id);
    return { account: await hydrateAccountWithAgy(account) };
  });

  server.handle(reconnectAccountRpc, async ({ id, checkOnly }, { paseo }) => {
    const result = await accounts.reconnect(id, { checkOnly });
    const hydrated = await hydrateAccountWithAgy(result.account);
    if (result.reconnected) {
      void ensureGatewayAutoStarted().catch(() => {});
      void paseo.providers.refresh({ providers: [PROVIDER_ID] }).catch(() => {});
    }
    return { ...result, account: hydrated };
  });

  server.handle(setDefaultAccountRpc, async ({ id }) => {
    const defaultAccountId = await accounts.setDefault(id);
    return { defaultAccountId };
  });

  server.handle(updateAccountRpc, async ({ id, label, defaultModelId }) => {
    const account = await accounts.update(id, { label, defaultModelId });
    return { account: await hydrateAccountWithAgy(account) };
  });

  server.handle(disconnectAccountRpc, ({ id }) => accounts.disconnect(id));

  server.handle(removeAccountRpc, async ({ id }) => {
    await antigravity.disconnectAccount(id).catch(() => {});
    return accounts.remove(id);
  });

  server.handle(getAccountUsageRpc, ({ id, force }) => accounts.getUsage(id, { force }));

  // Antigravity (`agy`) multi-account RPC handlers
  server.handle(agyStartLoginRpc, async ({ accountId }) => {
    const account = await requireAccountById(accountId);
    return antigravity.startLogin(account.id, account.email);
  });

  server.handle(agyCompleteLoginRpc, ({ accountId, codeOrUrl }) =>
    antigravity.completeLogin(accountId, codeOrUrl),
  );

  server.handle(agyCancelLoginRpc, async ({ accountId }) => {
    await antigravity.cancelLogin(accountId);
    return { accepted: true as const };
  });

  server.handle(agyDisconnectRpc, async ({ accountId }) => {
    await antigravity.disconnectAccount(accountId);
    return { accepted: true as const };
  });

  server.handle(agyUsageRpc, async ({ accountId, force }) => {
    const account = await requireAccountById(accountId);
    return antigravity.getUsage(account, { force });
  });

  server.handle(agySetActiveAccountRpc, async ({ accountId }) => {
    if (accountId !== null) {
      const account = await requireAccountById(accountId);
      const link = await antigravity.resolveLinkForAccount(account);
      if (!link.connected) {
        throw new AntigravitlyError(
          "SESSION_EXPIRED",
          "Connect Antigravity on this account before setting it as active.",
        );
      }
      // Choosing the system-linked account resets to null so default host behavior stays untouched.
      const nextValue = link.mode === "system" ? null : accountId;
      await settingsStore.update({ activeAgyAccountId: nextValue });
      return { activeAgyAccountId: nextValue };
    }
    await settingsStore.update({ activeAgyAccountId: null });
    return { activeAgyAccountId: null };
  });

  server.handle(agyRefreshLoginRpc, async ({ accountId }) => {
    const account = await requireAccountById(accountId);
    return antigravity.refreshLogin(account);
  });

  server.handle(agySyncAccountSwitchRpc, async (_input, { paseo }) => {
    const listRes = await paseo.agents.list({ scope: "active" }).catch(() => null);
    const agyAgents = (listRes?.entries ?? [])
      .map((entry) => entry.agent)
      .filter((a) => a.provider === "antigravity" && a.status !== "closed");
    let reloadedCount = 0;
    for (const agent of agyAgents) {
      const requestedId =
        typeof agent.metadata?.["antigravitly.agyAccountId"] === "string"
          ? agent.metadata["antigravitly.agyAccountId"].trim()
          : "";
      const desiredId = await resolveEffectiveAgyAccountId(requestedId);
      const runningId = activeAgyAccountByAgentId.get(agent.id) ?? null;
      if (!desiredId) continue;
      const needsReload = runningId !== null ? runningId !== desiredId : Boolean(requestedId);
      if (!needsReload) continue;
      if (agent.status === "running") {
        pendingAgyReloadAgentIds.add(agent.id);
      } else {
        await paseo.agents.ref(agent.id).reload().catch(() => {});
        reloadedCount += 1;
      }
    }
    return { reloadedCount };
  });

  server.handle(agyHostUsageMetaRpc, async () => {
    const [hostAgyEmail, { accounts: all }] = await Promise.all([
      antigravity.getSystemSignedInEmail().catch(() => null),
      accounts.list().catch(() => ({ accounts: [] as AccountSummary[], defaultAccountId: null })),
    ]);
    const accountOrder = all
      .map((acc) => acc.email.trim().toLowerCase())
      .filter((email) => email.includes("@"));
    return {
      hostAgyEmail: hostAgyEmail ? hostAgyEmail.trim().toLowerCase() : null,
      accountOrder,
    };
  });

  server.handle(clearSessionHistoryRpc, async () => {
    const clearedCount = await provider.clearHistory();
    return { clearedCount };
  });

  server.handle(gatewayStatusRpc, () => gateway.getStatus());

  server.handle(gatewayStartRpc, async () => {
    const status = await gateway.start();
    await harnesses.resyncEnabledIfAuto().catch(() => {});
    return status;
  });

  server.handle(gatewayStopRpc, () => gateway.stop());

  server.handle(gatewayRestartRpc, async () => {
    const status = await gateway.restart();
    await harnesses.resyncEnabledIfAuto().catch(() => {});
    return status;
  });

  server.handle(gatewayRevealKeyRpc, () => gateway.revealApiKey());

  server.handle(gatewaySelectAccountRpc, async ({ accountId }) => {
    const bound = await gateway.syncAccountCredentialsById(accountId);
    return {
      boundAccountId: bound?.accountId ?? null,
      boundAccountEmail: bound?.email ?? null,
    };
  });

  server.handle(listHarnessesRpc, () => harnesses.list());

  server.handle(syncHarnessesRpc, async ({ ids }, { paseo }) => {
    const results = await harnesses.sync(ids);
    void paseo.providers.refresh({ providers: ids }).catch(() => {});
    return { results };
  });

  server.handle(unsyncHarnessRpc, async ({ id }, { paseo }) => {
    const result = await harnesses.unsync(id);
    void paseo.providers.refresh({ providers: [id] }).catch(() => {});
    return result;
  });

  server.handle(setDefaultHarnessRpc, async ({ id }, { paseo }) => {
    const result = await harnesses.setDefault(id);
    void paseo.providers.refresh({ providers: [id] }).catch(() => {});
    return result;
  });

  server.handle(testHarnessEndpointRpc, ({ id }) => harnesses.testEndpoint(id));

  return async () => {
    if (wakeRetryTimer) {
      clearTimeout(wakeRetryTimer);
      wakeRetryTimer = null;
    }
    removeOpenHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    removeCloseHook();
    removeArchiveHook();
    stopAccountWatch();
    activeAgyAccountByAgentId.clear();
    pendingAgyReloadAgentIds.clear();
    await Promise.allSettled([
      antigravity.close(),
      gateway.close(),
      provider.close(),
      accounts.close(),
    ]);
  };
}
