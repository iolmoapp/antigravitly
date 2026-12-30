import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { delimiter, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  agyCancelLoginRpc,
  agyCancelStandaloneLoginRpc,
  agyCompleteLoginRpc,
  agyCompleteStandaloneLoginRpc,
  agyDisconnectRpc,
  agyHostUsageMetaRpc,
  agyRefreshLoginRpc,
  agySetActiveAccountRpc,
  agyStartLoginRpc,
  agyStartStandaloneLoginRpc,
  agySyncAccountSwitchRpc,
  agyUsageRpc,
  clearSessionHistoryRpc,
  connectBrowserAccountsRpc,
  disconnectAccountRpc,
  ensureDepsRpc,
  envStatusRpc,
  exportPortableAccountsRpc,
  gatewayRestartRpc,
  gatewayRevealKeyRpc,
  gatewaySelectAccountRpc,
  gatewayStartRpc,
  gatewayStatusRpc,
  gatewayStopRpc,
  getAccountUsageRpc,
  getProfileScanRpc,
  hostIdentityRpc,
  importCurlAccountRpc,
  importPortableAccountsRpc,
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
  type PortableAccount,
} from "./shared/contracts";
import { isGeminiWebHarnessModel } from "./shared/models";
import {
  AGY_ACCOUNT_META_KEY,
  getSessionAccountCandidateIds,
  LAST_TURN_ACCOUNT_META_KEY,
  LAST_TURN_AGY_ACCOUNT_META_KEY,
  LAST_TURN_WEB_ACCOUNT_META_KEY,
  resolveSessionAccountIdFromMetadata,
  RUNNING_AGY_ACCOUNT_META_KEY,
  RUNNING_WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_META_KEY,
} from "./shared/session-account";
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

  async function resolveSystemAgyAccountId(): Promise<string | null> {
    const { accounts: all } = await accounts.list();
    for (const acc of all) {
      const link = await antigravity.resolveLinkForAccount(acc);
      if (link.mode === "system" && link.connected) return acc.id;
    }
    return null;
  }

  async function resolveEffectiveAgyAccountId(
    requested?: string | null | readonly (string | null | undefined)[],
  ): Promise<string | null> {
    const [{ accounts: all }, settings] = await Promise.all([
      accounts.list(),
      settingsStore.read(),
    ]);
    const candidates: string[] = [];
    const addCandidate = (id: string | null | undefined) => {
      const clean = (id ?? "").trim();
      if (clean && !candidates.includes(clean)) candidates.push(clean);
    };
    if (Array.isArray(requested)) {
      for (const item of requested) addCandidate(item);
    } else {
      addCandidate(requested as string | null | undefined);
    }
    addCandidate(settings.activeAgyAccountId);

    const linkCache = new Map<
      string,
      Awaited<ReturnType<typeof antigravity.resolveLinkForAccount>>
    >();
    const getLink = async (acc: AccountSummary) => {
      let cached = linkCache.get(acc.id);
      if (!cached) {
        cached = await antigravity.resolveLinkForAccount(acc);
        linkCache.set(acc.id, cached);
      }
      return cached;
    };

    for (const candidateId of candidates) {
      const match = all.find((a) => a.id === candidateId);
      if (!match) continue;
      const link = await getLink(match);
      if (link.connected) return match.id;
    }
    for (const acc of all) {
      const link = await getLink(acc);
      if (link.mode === "system" && link.connected) return acc.id;
    }
    for (const acc of all) {
      const link = await getLink(acc);
      if (link.connected) return acc.id;
    }
    return null;
  }

  async function resolveEffectiveWebAccountId(
    requested?: string | null | readonly (string | null | undefined)[],
  ): Promise<string | null> {
    const { accounts: all, defaultAccountId } = await accounts.list();
    const candidates: string[] = [];
    const addCandidate = (id: string | null | undefined) => {
      const clean = (id ?? "").trim();
      if (clean && !candidates.includes(clean)) candidates.push(clean);
    };
    if (Array.isArray(requested)) {
      for (const item of requested) addCandidate(item);
    } else {
      addCandidate(requested as string | null | undefined);
    }
    addCandidate(defaultAccountId);

    for (const candidateId of candidates) {
      const match = all.find((a) => a.id === candidateId && a.connected);
      if (match) return match.id;
    }
    for (const candidateId of candidates) {
      const match = all.find((a) => a.id === candidateId && a.health !== "disconnected");
      if (match) return match.id;
    }
    return all.find((a) => a.connected)?.id ?? all[0]?.id ?? null;
  }

  async function detectLiveAgySessionAccountId(
    agentId: string,
    persistedRunningId?: string | null,
  ): Promise<string | null> {
    const fromMemory = activeAgyAccountByAgentId.get(agentId);
    if (fromMemory) return fromMemory;
    const fromSymlink = await antigravity.detectSessionGeminiAccountId(agentId);
    if (fromSymlink) return fromSymlink;
    const cleanPersisted = (persistedRunningId ?? "").trim();
    if (cleanPersisted) return cleanPersisted;
    return resolveSystemAgyAccountId();
  }

  let runningAccountsHydrated = false;
  let runningAccountsHydrationInFlight: Promise<void> | null = null;

  // Hydrate already-open agents once on boot/reload so pre-existing live sessions report
  // their real running account in metadata even if the user later changes the starred default.
  function ensureRunningAccountsHydrated(paseo: {
    agents: {
      list: (opts: { scope: "active" }) => Promise<{
        entries?: Array<{
          agent: {
            id: string;
            provider: string;
            status: string;
            metadata?: Record<string, unknown>;
            options?: Record<string, unknown>;
          };
        }>;
      }>;
      ref: (id: string) => { setMetadata: (patch: Record<string, string>) => Promise<unknown> };
    };
  }): void {
    if (runningAccountsHydrated || runningAccountsHydrationInFlight) return;
    const job = (async () => {
      const listRes = await paseo.agents.list({ scope: "active" }).catch(() => null);
      if (!listRes) return;
      for (const entry of listRes.entries ?? []) {
        const agent = entry.agent;
        if (agent.status !== "running" && agent.status !== "idle") continue;
        const meta = agent.metadata ?? {};
        if (agent.provider === "antigravity") {
          const existingRunning =
            typeof meta[RUNNING_AGY_ACCOUNT_META_KEY] === "string"
              ? meta[RUNNING_AGY_ACCOUNT_META_KEY].trim()
              : "";
          const resolved = await detectLiveAgySessionAccountId(agent.id, existingRunning);
          if (!resolved) continue;
          activeAgyAccountByAgentId.set(agent.id, resolved);
          if (existingRunning !== resolved) {
            await paseo.agents
              .ref(agent.id)
              .setMetadata({ [RUNNING_AGY_ACCOUNT_META_KEY]: resolved })
              .catch(() => {});
          }
        } else if (agent.provider === PROVIDER_ID) {
          const existingRunning =
            typeof meta[RUNNING_WEB_ACCOUNT_META_KEY] === "string"
              ? meta[RUNNING_WEB_ACCOUNT_META_KEY].trim()
              : "";
          const optionAccountId =
            typeof agent.options?.accountId === "string" ? agent.options.accountId : null;
          const resolved =
            provider.getAgentAccountId(agent.id) ||
            resolveSessionAccountIdFromMetadata({
              kind: "gemini-web",
              metadata: meta,
              optionAccountId,
            });
          if (resolved && existingRunning !== resolved) {
            await paseo.agents
              .ref(agent.id)
              .setMetadata({ [RUNNING_WEB_ACCOUNT_META_KEY]: resolved })
              .catch(() => {});
          }
        }
      }
      runningAccountsHydrated = true;
    })()
      .catch(() => {})
      .finally(() => {
        if (runningAccountsHydrationInFlight === job) {
          runningAccountsHydrationInFlight = null;
        }
      });
    runningAccountsHydrationInFlight = job;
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

  // Pin the active/starred account onto newly created sessions so changing the starred default
  // later applies only to future new sessions and never overwrites already-working ones.
  const removeCreateHook = server.addHook("agent.create.before", async ({ request }) => {
    const providerName = request.config.provider;
    const meta = request.metadata ?? {};

    if (providerName === "antigravity") {
      const existing =
        typeof meta[AGY_ACCOUNT_META_KEY] === "string" ? meta[AGY_ACCOUNT_META_KEY].trim() : "";
      if (existing) return;
      const effectiveAgyId = await resolveEffectiveAgyAccountId(null);
      if (!effectiveAgyId) return;
      return {
        ...request,
        metadata: {
          ...meta,
          [AGY_ACCOUNT_META_KEY]: effectiveAgyId,
        },
      };
    }

    if (providerName === PROVIDER_ID) {
      const existing =
        typeof meta[WEB_ACCOUNT_META_KEY] === "string" ? meta[WEB_ACCOUNT_META_KEY].trim() : "";
      if (existing) return;
      const optionId =
        typeof request.config.providerOptions?.accountId === "string"
          ? request.config.providerOptions.accountId.trim()
          : "";
      const effectiveWebId = await resolveEffectiveWebAccountId(optionId || null);
      if (!effectiveWebId) return;
      return {
        ...request,
        metadata: {
          ...meta,
          [WEB_ACCOUNT_META_KEY]: effectiveWebId,
        },
      };
    }

    if (
      (providerName === "pi" || providerName === "opencode" || providerName === "codex") &&
      isGeminiWebHarnessModel(providerName, request.config.model)
    ) {
      const existing =
        typeof meta[WEB_ACCOUNT_META_KEY] === "string" ? meta[WEB_ACCOUNT_META_KEY].trim() : "";
      if (existing) return;
      const effectiveWebId = await resolveEffectiveWebAccountId(null);
      if (!effectiveWebId) return;
      return {
        ...request,
        metadata: {
          ...meta,
          [WEB_ACCOUNT_META_KEY]: effectiveWebId,
        },
      };
    }
  });

  // Routes Antigravity (`agy`), Gemini (`antigravitly`), and Pi/OpenCode/Codex Gemini Web sessions
  // to their selected/running/latest-used account and passes session account locators for single-account Usage popovers.
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.provider === PROVIDER_ID) {
      const metaCandidates = getSessionAccountCandidateIds({
        kind: "gemini-web",
        metadata: request.metadata,
      });
      const explicitWeb =
        typeof request.metadata?.[WEB_ACCOUNT_META_KEY] === "string"
          ? request.metadata[WEB_ACCOUNT_META_KEY].trim()
          : "";
      const targetAccountId =
        (await resolveEffectiveWebAccountId([
          explicitWeb || null,
          provider.getAgentAccountId(request.agentId),
          ...metaCandidates,
        ])) ?? "";
      if (targetAccountId) {
        provider.setAgentAccountId(request.agentId, targetAccountId);
        const prevRunning =
          typeof request.metadata?.[RUNNING_WEB_ACCOUNT_META_KEY] === "string"
            ? request.metadata[RUNNING_WEB_ACCOUNT_META_KEY].trim()
            : "";
        if (request.purpose !== "history" && prevRunning !== targetAccountId) {
          // Do not await setMetadata inside agent.open.before (waits on open and would time out).
          void paseo.agents
            .ref(request.agentId)
            .setMetadata({ [RUNNING_WEB_ACCOUNT_META_KEY]: targetAccountId })
            .catch(() => {});
        }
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
      const boundWebId = resolveSessionAccountIdFromMetadata({
        kind: "gemini-web",
        metadata: request.metadata,
      });
      if (boundWebId) {
        await gateway.syncAccountCredentialsById(boundWebId).catch(() => {});
      }
      return;
    }

    if (request.provider !== "antigravity") return;
    pendingAgyReloadAgentIds.delete(request.agentId);
    const sessionCandidates = getSessionAccountCandidateIds({
      kind: "antigravity",
      metadata: request.metadata,
    });
    const effectiveAgyId = await resolveEffectiveAgyAccountId(sessionCandidates);
    if (effectiveAgyId) {
      activeAgyAccountByAgentId.set(request.agentId, effectiveAgyId);
      const prevRunning =
        typeof request.metadata?.[RUNNING_AGY_ACCOUNT_META_KEY] === "string"
          ? request.metadata[RUNNING_AGY_ACCOUNT_META_KEY].trim()
          : "";
      if (request.purpose !== "history" && prevRunning !== effectiveAgyId) {
        // Do not await setMetadata inside agent.open.before (waits on open and would time out).
        void paseo.agents
          .ref(request.agentId)
          .setMetadata({ [RUNNING_AGY_ACCOUNT_META_KEY]: effectiveAgyId })
          .catch(() => {});
      }
    }
    if (!effectiveAgyId) return;

    const all = (await accounts.list()).accounts;
    const match = all.find((a) => a.id === effectiveAgyId);
    if (!match) return;
    const link = await antigravity.resolveLinkForAccount(match);
    if (link.mode !== "isolated" || !link.connected) {
      // Remove any stale isolated session symlink when launching on the host system login.
      void antigravity.cleanupSessionGeminiDir(request.agentId).catch(() => {});
      return;
    }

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

  // Keep running account metadata stamped across Antigravity, Gemini, and Gemini Web harnesses,
  // and sync local gateway credentials right before each Pi / OpenCode / Codex turn.
  const removeTurnBeforeHook = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    if (agent.provider === "antigravity") {
      const existingRunning =
        typeof agent.metadata?.[RUNNING_AGY_ACCOUNT_META_KEY] === "string"
          ? agent.metadata[RUNNING_AGY_ACCOUNT_META_KEY].trim()
          : "";
      const liveId = await detectLiveAgySessionAccountId(agent.id, existingRunning);
      if (liveId) {
        activeAgyAccountByAgentId.set(agent.id, liveId);
        if (existingRunning !== liveId) {
          await paseo.agents
            .ref(agent.id)
            .setMetadata({ [RUNNING_AGY_ACCOUNT_META_KEY]: liveId })
            .catch(() => {});
        }
      }
      return;
    }

    if (agent.provider === PROVIDER_ID) {
      const liveId =
        provider.getAgentAccountId(agent.id) ||
        (await resolveEffectiveWebAccountId(
          getSessionAccountCandidateIds({ kind: "gemini-web", metadata: agent.metadata }),
        ));
      const existingRunning =
        typeof agent.metadata?.[RUNNING_WEB_ACCOUNT_META_KEY] === "string"
          ? agent.metadata[RUNNING_WEB_ACCOUNT_META_KEY].trim()
          : "";
      if (liveId && existingRunning !== liveId) {
        await paseo.agents
          .ref(agent.id)
          .setMetadata({ [RUNNING_WEB_ACCOUNT_META_KEY]: liveId })
          .catch(() => {});
      }
      return;
    }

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
    const targetAccountId = await resolveEffectiveWebAccountId(
      getSessionAccountCandidateIds({ kind: "gemini-web", metadata: agent.metadata }),
    );
    if (targetAccountId) {
      await gateway.syncAccountCredentialsById(targetAccountId).catch(() => {});
      const existingRunning =
        typeof agent.metadata?.[RUNNING_WEB_ACCOUNT_META_KEY] === "string"
          ? agent.metadata[RUNNING_WEB_ACCOUNT_META_KEY].trim()
          : "";
      if (existingRunning !== targetAccountId) {
        await paseo.agents
          .ref(agent.id)
          .setMetadata({ [RUNNING_WEB_ACCOUNT_META_KEY]: targetAccountId })
          .catch(() => {});
      }
    }
  });

  // Stamp which account actually executed each completed turn so the input bar, quota counter,
  // and Forkly's warm-cache countdown stay consistent across account switches and default changes.
  const removeTurnAfterHook = server.addHook(
    "agent.turn.after",
    async ({ agent, outcome }, { paseo }) => {
      if (agent.provider === "antigravity" && pendingAgyReloadAgentIds.delete(agent.id)) {
        if (outcome.kind === "completed") {
          const existingRunning =
            typeof agent.metadata?.[RUNNING_AGY_ACCOUNT_META_KEY] === "string"
              ? agent.metadata[RUNNING_AGY_ACCOUNT_META_KEY].trim()
              : "";
          const executedId =
            (await detectLiveAgySessionAccountId(agent.id, existingRunning)) ||
            (await resolveEffectiveAgyAccountId(
              getSessionAccountCandidateIds({ kind: "antigravity", metadata: agent.metadata }),
            ));
          if (executedId) {
            await paseo.agents
              .ref(agent.id)
              .setMetadata({
                [LAST_TURN_ACCOUNT_META_KEY]: executedId,
                [LAST_TURN_AGY_ACCOUNT_META_KEY]: executedId,
              })
              .catch(() => {});
          }
        }
        await paseo.agents.ref(agent.id).reload().catch(() => {});
        return;
      }

      if (outcome.kind !== "completed") return;
      if (agent.provider === PROVIDER_ID) {
        const executedId =
          provider.getAgentAccountId(agent.id) ||
          (await resolveEffectiveWebAccountId(
            getSessionAccountCandidateIds({ kind: "gemini-web", metadata: agent.metadata }),
          ));
        if (!executedId) return;
        await paseo.agents
          .ref(agent.id)
          .setMetadata({
            [LAST_TURN_ACCOUNT_META_KEY]: executedId,
            [LAST_TURN_WEB_ACCOUNT_META_KEY]: executedId,
            [RUNNING_WEB_ACCOUNT_META_KEY]: executedId,
          })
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
        const executedId = await resolveEffectiveWebAccountId(
          getSessionAccountCandidateIds({ kind: "gemini-web", metadata: agent.metadata }),
        );
        if (!executedId) return;
        await paseo.agents
          .ref(agent.id)
          .setMetadata({
            [LAST_TURN_ACCOUNT_META_KEY]: executedId,
            [LAST_TURN_WEB_ACCOUNT_META_KEY]: executedId,
            [RUNNING_WEB_ACCOUNT_META_KEY]: executedId,
          })
          .catch(() => {});
        return;
      }

      if (agent.provider === "antigravity") {
        const existingRunning =
          typeof agent.metadata?.[RUNNING_AGY_ACCOUNT_META_KEY] === "string"
            ? agent.metadata[RUNNING_AGY_ACCOUNT_META_KEY].trim()
            : "";
        const executedId =
          (await detectLiveAgySessionAccountId(agent.id, existingRunning)) ||
          (await resolveEffectiveAgyAccountId(
            getSessionAccountCandidateIds({ kind: "antigravity", metadata: agent.metadata }),
          ));
        if (!executedId) return;
        activeAgyAccountByAgentId.set(agent.id, executedId);
        await paseo.agents
          .ref(agent.id)
          .setMetadata({
            [LAST_TURN_ACCOUNT_META_KEY]: executedId,
            [LAST_TURN_AGY_ACCOUNT_META_KEY]: executedId,
            [RUNNING_AGY_ACCOUNT_META_KEY]: executedId,
          })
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

  server.handle(listAccountsRpc, async (_input, { paseo }) => {
    ensureRunningAccountsHydrated(paseo);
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

  server.handle(agyStartStandaloneLoginRpc, () => antigravity.startStandaloneLogin());

  server.handle(agyCompleteStandaloneLoginRpc, async ({ sessionId, codeOrUrl, label }, { paseo }) => {
    const res = await antigravity.completeStandaloneLogin(sessionId, codeOrUrl, async (email) => {
      const acc = await accounts.upsertStandaloneAgyAccount({ email, label });
      return acc.id;
    });
    const account = await requireAccountById(res.accountId);
    const hydrated = await hydrateAccountWithAgy(account);
    void paseo.providers.refresh({ providers: ["antigravity"] }).catch(() => {});
    return {
      account: hydrated,
      signedInEmail: res.signedInEmail,
      usage: res.usage,
    };
  });

  server.handle(agyCancelStandaloneLoginRpc, async ({ sessionId }) => {
    await antigravity.cancelStandaloneLogin(sessionId);
    return { accepted: true as const };
  });

  function resolveHostIdentityMeta(): { serverId: string; hostname: string } {
    const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
    let serverId = "local-host";
    try {
      const rawId = readFileSync(join(paseoHome, "server-id"), "utf8").trim();
      if (rawId) serverId = rawId;
    } catch {
      // Fall back to default serverId.
    }
    let hostLabel = "";
    try {
      hostLabel = readFileSync(join(paseoHome, "host-name.txt"), "utf8").trim();
    } catch {
      // No custom host-name.txt.
    }
    if (!hostLabel) {
      const rawHost = process.env.PASEO_HOST_NAME?.trim() || osHostname().trim().replace(/\.local$/i, "");
      const looksLikeIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(rawHost) || rawHost.includes(":");
      if (process.platform === "darwin" && (!rawHost || looksLikeIp)) {
        try {
          const pretty = execFileSync("scutil", ["--get", "ComputerName"], {
            encoding: "utf8",
            timeout: 1_500,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          if (pretty) hostLabel = pretty;
        } catch {
          // Fall back to rawHost below.
        }
      }
      if (!hostLabel) hostLabel = rawHost || serverId;
    }
    return { serverId, hostname: hostLabel };
  }

  server.handle(hostIdentityRpc, async () => {
    const { serverId, hostname } = resolveHostIdentityMeta();
    const { accounts: list } = await accounts.list();
    const hydrated = await Promise.all(list.map(hydrateAccountWithAgy));
    return {
      serverId,
      hostname,
      platform: normalizeHostPlatform(process.platform),
      connectedWebCount: hydrated.filter((a) => a.connected).length,
      connectedAgyCount: hydrated.filter((a) => a.antigravity?.connected).length,
      totalAccountCount: hydrated.length,
    };
  });

  server.handle(exportPortableAccountsRpc, async ({ refreshBeforeExport }) => {
    const { hostname } = resolveHostIdentityMeta();
    const [exportedWeb, settings] = await Promise.all([
      accounts.exportPortableWebData({ refreshBeforeExport: refreshBeforeExport !== false }),
      settingsStore.read(),
    ]);
    const portable: PortableAccount[] = [];
    for (const item of exportedWeb) {
      const tokens = await antigravity.exportAccountTokens(item.record.id);
      portable.push({
        id: item.record.id,
        label: item.record.label,
        email: item.record.email,
        slot: item.record.source.slot,
        defaultModelId: item.record.defaultModelId,
        availableModels: item.record.availableModels,
        cookie: item.cookie,
        sessionStateJson: item.sessionStateJson,
        agyOAuthTokenBase64: tokens.agyOAuthTokenBase64,
        agyOAuthUnifiedBase64: tokens.agyOAuthUnifiedBase64,
        agyUnifiedSessionBase64: tokens.agyUnifiedSessionBase64,
        isDefault: item.isDefault,
        isActiveForAgy:
          settings.activeAgyAccountId === item.record.id ||
          (settings.activeAgyAccountId === null && item.isDefault),
      });
    }
    return { sourceHostname: hostname, accounts: portable };
  });

  server.handle(importPortableAccountsRpc, async ({ accounts: incoming }, { paseo }) => {
    let webConnectedCount = 0;
    let agyConnectedCount = 0;
    let activeAgyId: string | null = null;

    for (const item of incoming) {
      const { account, webConnected } = await accounts.importPortableAccount({
        id: item.id,
        label: item.label,
        email: item.email,
        slot: item.slot,
        defaultModelId: item.defaultModelId,
        availableModels: item.availableModels,
        cookie: item.cookie,
        sessionStateJson: item.sessionStateJson,
        isDefault: item.isDefault,
      });
      if (webConnected) webConnectedCount += 1;
      const agyImported = await antigravity.importAccountTokens(account.id, account.email, {
        agyOAuthTokenBase64: item.agyOAuthTokenBase64,
        agyOAuthUnifiedBase64: item.agyOAuthUnifiedBase64,
        agyUnifiedSessionBase64: item.agyUnifiedSessionBase64,
      });
      if (agyImported) {
        agyConnectedCount += 1;
        if (item.isActiveForAgy || !activeAgyId) {
          activeAgyId = account.id;
        }
      }
    }

    if (activeAgyId) {
      await antigravity.syncSystemAgyTokenIfMissing(activeAgyId, true).catch(() => {});
    }

    if (webConnectedCount > 0) {
      const status = await gateway.getStatus().catch(() => null);
      if (status?.running) {
        await gateway.onActiveAccountChanged().catch(() => {});
        await harnesses.resyncEnabledIfAuto().catch(() => {});
      } else {
        await ensureGatewayAutoStarted().catch(() => {});
      }
    }

    const { accounts: all } = await accounts.list();
    const hydrated = await Promise.all(all.map(hydrateAccountWithAgy));
    void paseo.providers.refresh({ providers: [PROVIDER_ID, "antigravity"] }).catch(() => {});
    return {
      importedCount: incoming.length,
      webConnectedCount,
      agyConnectedCount,
      accounts: hydrated,
    };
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
      await antigravity.syncSystemAgyTokenIfMissing(accountId, true).catch(() => {});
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
        typeof agent.metadata?.[AGY_ACCOUNT_META_KEY] === "string"
          ? agent.metadata[AGY_ACCOUNT_META_KEY].trim()
          : "";
      // Only reload sessions with an explicit per-session selection; never overwrite other
      // already-working sessions with the starred global default.
      if (!requestedId) continue;
      const desiredId = await resolveEffectiveAgyAccountId(requestedId);
      const existingRunning =
        typeof agent.metadata?.[RUNNING_AGY_ACCOUNT_META_KEY] === "string"
          ? agent.metadata[RUNNING_AGY_ACCOUNT_META_KEY].trim()
          : "";
      const runningId = await detectLiveAgySessionAccountId(agent.id, existingRunning);
      if (!desiredId || !runningId) continue;
      if (runningId === desiredId) continue;
      if (agent.status === "running") {
        pendingAgyReloadAgentIds.add(agent.id);
      } else {
        await paseo.agents.ref(agent.id).reload().catch(() => {});
        reloadedCount += 1;
      }
    }
    return { reloadedCount };
  });

  server.handle(agyHostUsageMetaRpc, async (_input, { paseo }) => {
    ensureRunningAccountsHydrated(paseo);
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
    removeCreateHook();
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
