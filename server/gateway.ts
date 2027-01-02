import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import type {
  GatewayModelInfo,
  GatewayStatus,
  GatewayTestResult,
} from "../shared/contracts";
import { toHarnessGatewayModels } from "../shared/models";
import type { AccountManager } from "./accounts";
import { AntigravitlyError } from "./errors";
import {
  createNativeGemGatewayServer,
  type GemGatewayCredentials,
} from "./gem/gateway-server";
import {
  ensurePrivateDir,
  type SettingsStore,
  writePrivateFileAtomic,
} from "./settings";

const DEFAULT_GATEWAY_HOST = "127.0.0.1";
const DEFAULT_GATEWAY_PORT = 18080;

interface GemGatewayConfigDisk {
  host?: string;
  port?: number;
  keys?: Array<{
    id?: string;
    name?: string;
    key?: string;
    enabled?: boolean;
  }>;
}

function localHttpRequest(options: {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(options.url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: {
          ...(options.body ? { "Content-Length": String(Buffer.byteLength(options.body, "utf8")) } : {}),
          ...(options.headers ?? {}),
        },
        timeout: options.timeoutMs ?? 8000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Local gem gateway request timed out")));
    req.on("error", reject);
    if (options.body) req.write(options.body, "utf8");
    req.end();
  });
}

function readPrimaryKeyFromConfig(cfg: GemGatewayConfigDisk | null): string | null {
  if (!cfg || !Array.isArray(cfg.keys)) return null;
  for (const item of cfg.keys) {
    if (item && item.enabled !== false && typeof item.key === "string" && item.key.trim()) {
      return item.key.trim();
    }
  }
  return null;
}

export function maskSecretValue(secret: string | null): string | null {
  if (!secret) return null;
  if (secret.length <= 10) return "••••••••";
  return `${secret.slice(0, 6)}••••${secret.slice(-4)}`;
}

function generateGatewayApiKey(): string {
  return `AQ.GEM_${randomBytes(24).toString("base64url")}`;
}

export function createGatewayManager(
  dataRoot: string,
  settingsStore: SettingsStore,
  accounts: AccountManager,
) {
  const gatewayHome = join(dataRoot, "gateway");
  const configPath = join(gatewayHome, "gateway_config.json");
  const apiKeyFilePath = join(gatewayHome, "api-key");

  let boundAccountId: string | null = null;
  let boundAccountEmail: string | null = null;
  let cachedApiKey: string | null = null;
  let activePort = DEFAULT_GATEWAY_PORT;

  async function readGatewayConfigDisk(): Promise<GemGatewayConfigDisk | null> {
    try {
      const raw = await readFile(configPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as GemGatewayConfigDisk) : null;
    } catch {
      return null;
    }
  }

  async function ensureApiKey(port: number): Promise<string> {
    if (cachedApiKey) return cachedApiKey;
    const diskCfg = await readGatewayConfigDisk();
    let apiKey = readPrimaryKeyFromConfig(diskCfg);
    if (!apiKey) {
      apiKey = (await readFile(apiKeyFilePath, "utf8").catch(() => "")).trim() || null;
    }
    if (!apiKey) {
      apiKey = generateGatewayApiKey();
    }
    cachedApiKey = apiKey;
    await ensurePrivateDir(gatewayHome);
    await writePrivateFileAtomic(apiKeyFilePath, `${apiKey}\n`);
    const nextCfg: GemGatewayConfigDisk = {
      host: DEFAULT_GATEWAY_HOST,
      port,
      keys: diskCfg?.keys?.length
        ? diskCfg.keys
        : [{ id: "gem-default", name: "default", key: apiKey, enabled: true }],
    };
    await writePrivateFileAtomic(configPath, `${JSON.stringify(nextCfg, null, 2)}\n`);
    return apiKey;
  }

  async function getAccessibleAccountModels(): Promise<GatewayModelInfo[]> {
    const { accounts: all, defaultAccountId } = await accounts.list();
    const targetId = boundAccountId ?? defaultAccountId;
    const active =
      all.find((a) => a.id === targetId && a.connected) ??
      all.find((a) => a.connected) ??
      all.find((a) => a.id === targetId && a.availableModels.length > 0) ??
      all.find((a) => a.availableModels.length > 0);
    if (!active) return [];
    return toHarnessGatewayModels(active.availableModels);
  }

  async function resolveActiveCredentials(): Promise<GemGatewayCredentials | null> {
    if (boundAccountId) {
      const strictCreds = await accounts.getAccountCredentials(boundAccountId, { strict: true });
      if (strictCreds) {
        boundAccountId = strictCreds.accountId;
        boundAccountEmail = strictCreds.email;
        return strictCreds;
      }
      // If the pinned account still exists (e.g. expired), try silent recovery rather than silently billing another account.
      const { accounts: all } = await accounts.list();
      const pinned = all.find((a) => a.id === boundAccountId);
      if (pinned && pinned.health !== "disconnected") {
        if (
          (pinned.source.kind === "browser" || pinned.source.kind === "persistent") &&
          (await accounts.autoRecoverBrowserAccount(pinned.id))
        ) {
          const recovered = await accounts.getAccountCredentials(pinned.id, { strict: true });
          if (recovered) {
            boundAccountId = recovered.accountId;
            boundAccountEmail = recovered.email;
            return recovered;
          }
        }
        return null;
      }
      boundAccountId = null;
      boundAccountEmail = null;
    }

    const creds = await accounts.getAccountCredentials(null);
    if (!creds) {
      boundAccountId = null;
      boundAccountEmail = null;
      return null;
    }
    boundAccountId = creds.accountId;
    boundAccountEmail = creds.email;
    return creds;
  }

  const nativeServer = createNativeGemGatewayServer({
    host: DEFAULT_GATEWAY_HOST,
    port: DEFAULT_GATEWAY_PORT,
    apiKey: "",
    attachmentsDir: join(dataRoot, "attachments", "gateway"),
    getCredentials: resolveActiveCredentials,
    getModels: getAccessibleAccountModels,
    onRecoverSession: async (accountId) => {
      const recovered = await accounts.autoRecoverBrowserAccount(accountId);
      if (!recovered) return null;
      return accounts.getAccountCredentials(accountId, { strict: true });
    },
  });

  async function syncAccountCredentialsById(accountId?: string | null): Promise<{
    accountId: string;
    email: string;
    label: string;
  } | null> {
    const cleanId = (accountId ?? "").trim() || null;
    if (cleanId) {
      let creds = await accounts.getAccountCredentials(cleanId, { strict: true });
      if (!creds && (await accounts.autoRecoverBrowserAccount(cleanId))) {
        creds = await accounts.getAccountCredentials(cleanId, { strict: true });
      }
      if (!creds) {
        return null;
      }
      boundAccountId = creds.accountId;
      boundAccountEmail = creds.email;
      return { accountId: creds.accountId, email: creds.email, label: creds.label };
    }

    const creds = await accounts.getAccountCredentials(null);
    if (!creds) {
      boundAccountId = null;
      boundAccountEmail = null;
      return null;
    }
    boundAccountId = creds.accountId;
    boundAccountEmail = creds.email;
    return { accountId: creds.accountId, email: creds.email, label: creds.label };
  }

  async function syncActiveAccountCredentials() {
    return syncAccountCredentialsById(null);
  }

  async function readInternalCredentials(): Promise<{
    running: boolean;
    managedByPlugin: boolean;
    port: number;
    baseUrl: string;
    openaiBaseUrl: string;
    apiKey: string | null;
    pid: number | null;
    uptimeSeconds: number | null;
    loggedIn: boolean;
    protocols: string[];
    models: GatewayModelInfo[];
  }> {
    const settings = await settingsStore.read();
    const diskCfg = await readGatewayConfigDisk();
    const port = nativeServer.isRunning()
      ? nativeServer.getPort()
      : settings.gatewayPort || diskCfg?.port || DEFAULT_GATEWAY_PORT;
    const apiKey = cachedApiKey ?? readPrimaryKeyFromConfig(diskCfg);
    const baseUrl = `http://${DEFAULT_GATEWAY_HOST}:${port}`;
    const openaiBaseUrl = `${baseUrl}/v1`;
    const models = await getAccessibleAccountModels();
    const creds = await accounts.getAccountCredentials(boundAccountId);

    return {
      running: nativeServer.isRunning(),
      managedByPlugin: nativeServer.isRunning(),
      port,
      baseUrl,
      openaiBaseUrl,
      apiKey,
      pid: nativeServer.isRunning() ? process.pid : null,
      uptimeSeconds: nativeServer.getUptimeSeconds(),
      loggedIn: Boolean(creds),
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
      models,
    };
  }

  async function getStatus(): Promise<GatewayStatus> {
    const info = await readInternalCredentials();
    const active = await accounts.getAccountCredentials(boundAccountId);
    return {
      running: info.running,
      managedByPlugin: info.managedByPlugin,
      port: info.port,
      baseUrl: info.baseUrl,
      openaiBaseUrl: info.openaiBaseUrl,
      hasApiKey: Boolean(info.apiKey),
      maskedApiKey: maskSecretValue(info.apiKey),
      apiKeyFilePath,
      pid: info.pid,
      uptimeSeconds: info.uptimeSeconds,
      loggedIn: info.loggedIn,
      protocols: info.protocols,
      models: info.models,
      boundAccountId: boundAccountId ?? active?.accountId ?? null,
      boundAccountEmail: boundAccountEmail ?? active?.email ?? null,
      statelessNotice:
        "Embedded native Gem gateway runs in-process over persistent TLS keepalive sockets and auto-deletes every ephemeral Gemini Web chat immediately after each response.",
    };
  }

  async function start(): Promise<GatewayStatus> {
    const active = await syncAccountCredentialsById(boundAccountId);
    if (!active) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "Connect at least one Google account in Antigravitly before starting the local Gem gateway.",
      );
    }

    const settings = await settingsStore.read();
    const preferredPort = settings.gatewayPort || DEFAULT_GATEWAY_PORT;
    const apiKey = await ensureApiKey(preferredPort);

    if (nativeServer.isRunning() && nativeServer.getPort() === preferredPort) {
      return getStatus();
    }
    if (nativeServer.isRunning()) {
      await nativeServer.stop();
    }

    // Try preferred port first; fall back to next port only if another process holds it.
    let boundPort = preferredPort;
    try {
      await nativeServer.start(preferredPort, apiKey);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE") {
        boundPort = preferredPort + 1;
        await nativeServer.start(boundPort, apiKey);
        await ensureApiKey(boundPort);
        await settingsStore.update({ gatewayPort: boundPort });
      } else {
        throw err;
      }
    }
    activePort = boundPort;
    return getStatus();
  }

  async function stop(): Promise<GatewayStatus> {
    await nativeServer.stop();
    return getStatus();
  }

  async function restart(): Promise<GatewayStatus> {
    await stop().catch(() => {});
    return start();
  }

  async function revealApiKey(): Promise<{ apiKey: string; openaiBaseUrl: string }> {
    const settings = await settingsStore.read();
    const port = nativeServer.isRunning()
      ? nativeServer.getPort()
      : settings.gatewayPort || activePort;
    const apiKey = await ensureApiKey(port);
    return {
      apiKey,
      openaiBaseUrl: `http://${DEFAULT_GATEWAY_HOST}:${port}/v1`,
    };
  }

  async function testProtocol(
    wire: "models" | "openai-completions" | "openai-responses",
    modelId?: string,
  ): Promise<GatewayTestResult> {
    const started = Date.now();
    const info = await readInternalCredentials();
    if (!info.running || !info.apiKey) {
      return {
        ok: false,
        wire,
        latencyMs: Date.now() - started,
        modelsCount: 0,
        httpStatus: null,
        message: "Local Gem gateway is not running. Start the gateway first.",
      };
    }

    const baseV1 = info.openaiBaseUrl.replace(/\/+$/, "");
    const headers = {
      Authorization: `Bearer ${info.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };

    try {
      const modelsRes = await localHttpRequest({
        url: `${baseV1}/models`,
        method: "GET",
        headers,
        timeoutMs: 6000,
      });

      if (modelsRes.status !== 200) {
        return {
          ok: false,
          wire,
          latencyMs: Date.now() - started,
          modelsCount: 0,
          httpStatus: modelsRes.status,
          message: `GET /v1/models returned HTTP ${modelsRes.status}. Restart the gateway or refresh your account.`,
        };
      }

      const modelsPayload = JSON.parse(modelsRes.body) as { data?: Array<{ id?: string }> };
      const modelsCount = Array.isArray(modelsPayload.data) ? modelsPayload.data.length : 0;
      const targetModel =
        modelId ||
        modelsPayload.data?.find((m) => typeof m.id === "string" && /auto|flash|helium/i.test(m.id))?.id ||
        modelsPayload.data?.[0]?.id ||
        "gemini-auto";

      if (wire === "models") {
        return {
          ok: true,
          wire,
          latencyMs: Date.now() - started,
          modelsCount,
          httpStatus: 200,
          message: `Gem gateway reachable at ${baseV1} (${modelsCount} models advertised).`,
        };
      }

      const isResp = wire === "openai-responses";
      const resp = await localHttpRequest({
        url: `${baseV1}/${isResp ? "responses" : "chat/completions"}`,
        method: "POST",
        headers,
        body: JSON.stringify(
          isResp
            ? { model: targetModel, input: "Reply with the single word OK.", stream: false }
            : {
                model: targetModel,
                messages: [{ role: "user", content: "Reply with the single word OK." }],
                stream: false,
              },
        ),
        timeoutMs: 45_000,
      });

      if (resp.status >= 200 && resp.status < 300) {
        return {
          ok: true,
          wire,
          latencyMs: Date.now() - started,
          modelsCount,
          httpStatus: resp.status,
          message: `Verified /v1/models (${modelsCount} models) and POST /v1/${isResp ? "responses" : "chat/completions"} (${targetModel}) in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
        };
      }

      const detail = extractGatewayErrorMessage(resp.body);
      return {
        ok: false,
        wire,
        latencyMs: Date.now() - started,
        modelsCount,
        httpStatus: resp.status,
        message: `POST /v1/${isResp ? "responses" : "chat/completions"} failed with HTTP ${resp.status} for ${targetModel}: ${detail}`,
      };
    } catch (error) {
      return {
        ok: false,
        wire,
        latencyMs: Date.now() - started,
        modelsCount: 0,
        httpStatus: null,
        message:
          error instanceof Error
            ? `Endpoint probe failed: ${error.message}`
            : "Endpoint probe failed.",
      };
    }
  }

  async function onActiveAccountChanged(): Promise<boolean> {
    await syncActiveAccountCredentials();
    return nativeServer.isRunning();
  }

  async function close(): Promise<void> {
    await nativeServer.stop().catch(() => {});
  }

  return {
    gatewayHome,
    apiKeyFilePath,
    getStatus,
    readInternalCredentials,
    start,
    stop,
    restart,
    revealApiKey,
    testProtocol,
    syncActiveAccountCredentials,
    syncAccountCredentialsById,
    onActiveAccountChanged,
    close,
  };
}

function extractGatewayErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string };
    if (typeof parsed.error === "string") return parsed.error;
    if (parsed.error && typeof parsed.error.message === "string") return parsed.error.message;
  } catch {
    // Fall back to short body slice.
  }
  return body.trim().slice(0, 200) || "Unknown gateway error.";
}

export type GatewayManager = ReturnType<typeof createGatewayManager>;
