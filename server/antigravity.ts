import { randomUUID } from "node:crypto";
import { access, chmod, copyFile, cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, posix, win32 } from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  AccountSummary,
  AgyHealth,
  AntigravityAccountLink,
  AntigravityQuotaWindow,
  AntigravityUsageSummary,
} from "../shared/contracts";
import { googleEmailsMatch } from "../shared/email";
import { extractAccountIdFromSessionSymlinkTarget } from "../shared/session-account";
import { AntigravitlyError } from "./errors";
import { ensurePrivateDir, type SettingsStore } from "./settings";

const AUTH_URL_REGEX = /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\S+/;
const SIGNED_IN_REGEX = /Signed in as\s+([^\s(]+)/i;

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

export function getAgyCandidatePaths(options: {
  platform: NodeJS.Platform;
  homeDir: string;
  env: Record<string, string | undefined>;
}): string[] {
  const { platform, homeDir, env } = options;
  const seen = new Set<string>();
  const out: string[] = [];

  const push = (p: string) => {
    const trimmed = p.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };

  if (platform === "win32") {
    const userProfile = env.USERPROFILE?.trim() || homeDir;
    const localAppData =
      env.LOCALAPPDATA?.trim() || joinForPlatform(platform, userProfile, "AppData", "Local");
    const names = ["agy.exe", "agy.cmd", "agy.bat"];
    const dirs = [
      joinForPlatform(platform, userProfile, ".local", "bin"),
      joinForPlatform(platform, localAppData, "Programs", "Antigravity"),
      joinForPlatform(platform, localAppData, "Antigravity"),
    ];
    for (const d of dirs) {
      for (const n of names) push(joinForPlatform(platform, d, n));
    }
    const rawPath = env.PATH || env.Path || "";
    for (const entry of rawPath.split(";")) {
      const dir = entry.trim().replace(/^"|"$/g, "");
      if (!dir) continue;
      for (const n of names) push(joinForPlatform(platform, dir, n));
    }
  } else {
    const dirs = [
      joinForPlatform(platform, homeDir, ".local", "bin"),
      ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
      "/usr/local/bin",
      joinForPlatform(platform, homeDir, "bin"),
      "/usr/bin",
    ];
    for (const d of dirs) push(joinForPlatform(platform, d, "agy"));
    for (const entry of (env.PATH || "").split(":")) {
      const dir = entry.trim();
      if (dir) push(joinForPlatform(platform, dir, "agy"));
    }
  }

  return out;
}

async function isRunnableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, platform === "win32" ? constants.R_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isUsableNodeBinary(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!candidate) return false;
  const lower = candidate.toLowerCase();
  if (
    lower.includes("paseo helper") ||
    lower.includes("electron") ||
    lower.includes(".app/contents/frameworks")
  ) {
    return false;
  }
  const base = platform === "win32" ? win32.basename(lower) : basename(lower);
  if (base !== "node" && base !== "node.exe") return false;
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (platform === "win32") return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * Resolves a real standalone Node.js binary on the daemon host, rejecting Electron helper
 * executables (e.g. `Paseo Helper (Plugin)`) which crash when spawned as a launch wrap.
 */
export function resolveSystemNodeBin(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  execPath?: string;
}): string {
  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ?? homedir();
  const env = options?.env ?? process.env;
  const execPath = options?.execPath ?? process.execPath;

  const fromEnv = env.ANTIGRAVITLY_NODE_BIN?.trim();
  if (fromEnv && isUsableNodeBinary(fromEnv, platform)) return fromEnv;

  if (isUsableNodeBinary(execPath, platform)) return execPath;

  const exeName = platform === "win32" ? "node.exe" : "node";
  const rawPath = env.PATH ?? env.Path ?? "";
  for (const dir of rawPath.split(platform === "win32" ? ";" : delimiter)) {
    const clean = dir.trim().replace(/^"|"$/g, "");
    if (!clean) continue;
    const candidate = joinForPlatform(platform, clean, exeName);
    if (isUsableNodeBinary(candidate, platform)) return candidate;
  }

  const fallbacks =
    platform === "win32"
      ? [
          "C:\\Program Files\\nodejs\\node.exe",
          joinForPlatform(platform, home, "AppData", "Roaming", "nvm", "current", "node.exe"),
        ]
      : [
          joinForPlatform(platform, home, ".local", "bin", "node"),
          joinForPlatform(platform, home, ".local", "node-current", "bin", "node"),
          joinForPlatform(platform, home, ".local", "share", "pi-node", "current", "bin", "node"),
          "/opt/homebrew/bin/node",
          "/usr/local/bin/node",
          "/usr/bin/node",
          joinForPlatform(platform, home, ".volta", "bin", "node"),
          joinForPlatform(platform, home, ".fnm", "current", "bin", "node"),
          joinForPlatform(platform, home, ".nvm", "current", "bin", "node"),
        ];

  for (const candidate of fallbacks) {
    if (isUsableNodeBinary(candidate, platform)) return candidate;
  }

  return "node";
}

export async function resolveAgyBinary(): Promise<string | null> {
  const candidates = getAgyCandidatePaths({
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
  });
  for (const candidate of candidates) {
    if (await isRunnableFile(candidate, process.platform)) return candidate;
  }
  return null;
}

export function parseAgyLoginStatusEmail(output: string): string | null {
  const match = SIGNED_IN_REGEX.exec(output);
  if (!match) return null;
  const email = match[1].trim().toLowerCase();
  return email.includes("@") ? email : null;
}

function formatAgyWindowLabel(groupName: string, windowKind: "5h" | "weekly"): string {
  const shortGroup = /claude|gpt|3p/i.test(groupName)
    ? "Claude and GPT"
    : /gemini/i.test(groupName)
      ? "Gemini"
      : groupName.trim() || "Models";
  return `${shortGroup} · ${windowKind === "5h" ? "5h" : "Weekly"}`;
}

export function parseAgyUsageJson(
  rawJson: string,
  meta: { mode: "system" | "isolated"; email: string | null },
): AntigravityUsageSummary {
  let payload: unknown;
  try {
    payload = JSON.parse(rawJson);
  } catch (error) {
    throw new AntigravitlyError(
      "USAGE_UNAVAILABLE",
      "Antigravity CLI returned an unreadable usage payload.",
      { cause: error },
    );
  }

  const root = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const command =
    root?.command && typeof root.command === "object"
      ? (root.command as Record<string, unknown>)
      : null;
  const data =
    command?.data && typeof command.data === "object"
      ? (command.data as Record<string, unknown>)
      : null;
  const groups = Array.isArray(data?.groups) ? data.groups : [];

  const windows: AntigravityQuotaWindow[] = [];
  for (const groupEntry of groups) {
    if (!groupEntry || typeof groupEntry !== "object") continue;
    const groupObj = groupEntry as Record<string, unknown>;
    const groupName = typeof groupObj.name === "string" ? groupObj.name : "Models";
    const buckets = Array.isArray(groupObj.buckets) ? groupObj.buckets : [];

    // Order 5h window before weekly within each model group (matching Paseo's native usage view).
    const sortedBuckets = [...buckets].sort((a, b) => {
      const aw = (a as Record<string, unknown>)?.window === "5h" ? 0 : 1;
      const bw = (b as Record<string, unknown>)?.window === "5h" ? 0 : 1;
      return aw - bw;
    });

    for (const bucketEntry of sortedBuckets) {
      if (!bucketEntry || typeof bucketEntry !== "object") continue;
      const bucket = bucketEntry as Record<string, unknown>;
      const rawWindow = bucket.window;
      if (rawWindow !== "5h" && rawWindow !== "weekly") continue;

      const id =
        typeof bucket.id === "string" && bucket.id.trim()
          ? bucket.id.trim()
          : `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${rawWindow}`;

      const isDisabled =
        bucket.disabled === true ||
        (typeof bucket.status === "string" && /disabled/i.test(bucket.status));

      const rawRem = bucket.remaining_fraction;
      const fractionRemaining =
        !isDisabled && typeof rawRem === "number" && Number.isFinite(rawRem)
          ? Math.max(0, Math.min(1, rawRem))
          : null;
      const fractionUsed =
        fractionRemaining !== null ? Math.max(0, Math.min(1, 1 - fractionRemaining)) : null;

      const rawReset = bucket.reset_time;
      const resetsAt =
        typeof rawReset === "string" && rawReset.trim() && Number.isFinite(Date.parse(rawReset))
          ? new Date(rawReset).toISOString()
          : null;

      windows.push({
        id,
        group: groupName,
        label: formatAgyWindowLabel(groupName, rawWindow),
        shortLabel: rawWindow === "5h" ? "5h" : "wk",
        window: rawWindow,
        fractionRemaining,
        fractionUsed,
        resetsAt,
      });
    }
  }

  if (windows.length === 0) {
    throw new AntigravitlyError(
      "USAGE_UNAVAILABLE",
      "Antigravity did not return quota buckets for this account.",
    );
  }

  return {
    checkedAt: new Date().toISOString(),
    mode: meta.mode,
    email: meta.email,
    windows,
  };
}

function buildAgyEnv(isolatedHome: string | null): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "PASEO_AGY_GEMINI_DIR") continue;
    clean[key] = value;
  }
  if (isolatedHome) {
    clean.HOME = isolatedHome;
    clean.USERPROFILE = isolatedHome;
    // Bypass macOS Keychain for isolated HOME dirs (no login.keychain-db exists under agy-home,
    // which otherwise pops up "Keychain Not Found" for "antigravity-unified" on hourly token refresh).
    clean.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  }
  clean.NO_COLOR = "1";
  return clean;
}

/**
 * Ensures the non-unified token file (`antigravity-oauth-token`) read by `agy` under
 * `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is populated whenever an earlier run wrote the
 * fallback `-unified` filename (`antigravity-oauth-token-unified`).
 */
async function ensureFileStorageToken(isolatedHome: string): Promise<void> {
  const cliDir = join(isolatedHome, ".gemini", "antigravity-cli");
  const primaryPath = join(cliDir, "antigravity-oauth-token");
  const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
  const [primaryStat, unifiedStat] = await Promise.all([
    stat(primaryPath).catch(() => null),
    stat(unifiedPath).catch(() => null),
  ]);
  if (!unifiedStat?.isFile()) return;
  if (!primaryStat?.isFile() || unifiedStat.mtimeMs > primaryStat.mtimeMs) {
    await copyFile(unifiedPath, primaryPath).catch(() => {});
    if (process.platform !== "win32") {
      await chmod(primaryPath, 0o600).catch(() => {});
    }
  }
}

async function runAgyCommand(options: {
  binaryPath: string;
  isolatedHome: string | null;
  args: string[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string }> {
  if (options.isolatedHome) {
    await ensureFileStorageToken(options.isolatedHome).catch(() => {});
  }
  const env = buildAgyEnv(options.isolatedHome);
  return new Promise((resolve, reject) => {
    const child = spawnProcess(options.binaryPath, ["--no-server", ...options.args], {
      cwd: options.isolatedHome ?? homedir(),
      env,
      stdio: "pipe",
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      void terminateProcess(child).catch(() => {});
    };

    const timer = setTimeout(() => {
      void terminateProcess(child).catch(() => {});
    }, options.timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 256 * 1024) stderr += chunk;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: code === 0, exitCode: code, stdout, stderr });
    });

    child.stdin.on("error", () => {});
    child.stdin.end();
  });
}

interface PendingOAuthLogin {
  accountId: string;
  expectedEmail: string;
  isolatedHome: string;
  authUrl: string;
  child: ReturnType<typeof spawnProcess>;
  done: Promise<{ exitCode: number | null; stdout: string; stderr: string }>;
  timeout: ReturnType<typeof setTimeout>;
}

export interface AntigravityManagerOptions {
  /** Test seam for deterministic host `agy login --status` verification. */
  checkSystemLoginStatus?: () => Promise<{ ok: boolean; stdout: string; stderr: string } | null>;
}

const SYSTEM_EMAIL_OK_TTL_MS = 5 * 60_000;
const SYSTEM_EMAIL_FALLBACK_TTL_MS = 15_000;
const SYSTEM_EMAIL_MISS_TTL_MS = 10_000;

export function createAntigravityManager(
  dataRoot: string,
  settingsStore: SettingsStore,
  options: AntigravityManagerOptions = {},
) {
  const accountsRoot = join(dataRoot, "accounts");
  const systemEmailMetaPath = join(dataRoot, ".antigravitly-system-agy-email.json");
  const pendingLogins = new Map<string, PendingOAuthLogin>();
  const pendingStandaloneLogins = new Map<string, PendingOAuthLogin>();
  const usageCache = new Map<string, { value: AntigravityUsageSummary; expiresAt: number }>();
  const usageInFlight = new Map<string, Promise<AntigravityUsageSummary>>();
  let systemStatusCache: { email: string | null; expiresAt: number } | null = null;
  let systemStatusInFlight: Promise<string | null> | null = null;
  const isolatedEmailCache = new Map<
    string,
    { email: string | null; checkedAt: number; tokenMtimeMs: number | null }
  >();
  const isolatedEmailInFlight = new Map<string, Promise<string | null>>();
  let agyInstallInFlight: Promise<AgyHealth> | null = null;
  let agyAutoInstalled = false;

  function isolatedHomeForAccount(accountId: string): string {
    return join(accountsRoot, accountId, "agy-home");
  }

  function isolatedEmailMetaPath(accountId: string): string {
    return join(isolatedHomeForAccount(accountId), ".antigravitly-agy-email.json");
  }

  async function getIsolatedTokenMtimeMs(accountId: string): Promise<number | null> {
    const home = isolatedHomeForAccount(accountId);
    await ensureFileStorageToken(home).catch(() => {});
    // agy uses antigravity-oauth-token under AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 (fallback writes -unified).
    const candidates = [
      join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
      join(home, ".gemini", "antigravity-unified-session"),
    ];
    let latestMtime: number | null = null;
    for (const candidate of candidates) {
      try {
        const info = await stat(candidate);
        if (info.isFile()) {
          if (latestMtime === null || info.mtimeMs > latestMtime) {
            latestMtime = info.mtimeMs;
          }
        }
      } catch {
        // Try next candidate path.
      }
    }
    return latestMtime;
  }

  async function readPersistedIsolatedEmail(accountId: string): Promise<string | null> {
    try {
      const raw = await readFile(isolatedEmailMetaPath(accountId), "utf8");
      const parsed = JSON.parse(raw) as { email?: unknown };
      if (typeof parsed.email === "string" && parsed.email.includes("@")) {
        return parsed.email.trim().toLowerCase();
      }
    } catch {
      // Cache file absent or unreadable.
    }
    return null;
  }

  async function writePersistedIsolatedEmail(accountId: string, email: string | null): Promise<void> {
    const metaPath = isolatedEmailMetaPath(accountId);
    if (!email) {
      await unlink(metaPath).catch(() => {});
      return;
    }
    await mkdir(dirname(metaPath), { recursive: true, mode: 0o700 }).catch(() => {});
    await writeFile(
      metaPath,
      JSON.stringify({ email: email.trim().toLowerCase(), updatedAt: new Date().toISOString() }) + "\n",
      { encoding: "utf8", mode: 0o600 },
    ).catch(() => {});
  }

  async function readPersistedSystemEmail(): Promise<string | null> {
    try {
      const raw = await readFile(systemEmailMetaPath, "utf8");
      const parsed = JSON.parse(raw) as { email?: unknown };
      if (typeof parsed.email === "string" && parsed.email.includes("@")) {
        return parsed.email.trim().toLowerCase();
      }
    } catch {
      // Cache file absent or unreadable.
    }
    return null;
  }

  async function writePersistedSystemEmail(email: string | null): Promise<void> {
    if (!email) {
      await unlink(systemEmailMetaPath).catch(() => {});
      return;
    }
    await mkdir(dirname(systemEmailMetaPath), { recursive: true, mode: 0o700 }).catch(() => {});
    await writeFile(
      systemEmailMetaPath,
      JSON.stringify({ email: email.trim().toLowerCase(), updatedAt: new Date().toISOString() }) + "\n",
      { encoding: "utf8", mode: 0o600 },
    ).catch(() => {});
  }

  async function refreshSystemSignedInEmailLive(): Promise<string | null> {
    if (systemStatusInFlight) {
      return systemStatusInFlight;
    }
    const job = (async () => {
      let res: { ok: boolean; stdout: string; stderr: string } | null;
      if (options.checkSystemLoginStatus) {
        res = await options.checkSystemLoginStatus().catch(() => null);
      } else {
        const bin = await resolveAgyBinary();
        if (!bin) {
          systemStatusCache = { email: null, expiresAt: Date.now() + SYSTEM_EMAIL_MISS_TTL_MS };
          return null;
        }
        res = await runAgyCommand({
          binaryPath: bin,
          isolatedHome: null,
          args: ["login", "--status"],
          timeoutMs: 12_000,
        }).catch(() => ({ ok: false, stdout: "", stderr: "" }));
      }

      if (res?.ok) {
        const email = parseAgyLoginStatusEmail(`${res.stdout}\n${res.stderr}`);
        if (email) {
          systemStatusCache = { email, expiresAt: Date.now() + SYSTEM_EMAIL_OK_TTL_MS };
          await writePersistedSystemEmail(email);
          return email;
        }
        // CLI explicitly succeeded with no signed-in user: clear stale persisted email.
        await writePersistedSystemEmail(null);
        systemStatusCache = { email: null, expiresAt: Date.now() + SYSTEM_EMAIL_MISS_TTL_MS };
        return null;
      }

      // Transient CLI failure or boot timeout: fall back to last verified email and retry soon.
      const fallback = await readPersistedSystemEmail();
      systemStatusCache = {
        email: fallback,
        expiresAt: Date.now() + (fallback ? SYSTEM_EMAIL_FALLBACK_TTL_MS : SYSTEM_EMAIL_MISS_TTL_MS),
      };
      return fallback;
    })().finally(() => {
      if (systemStatusInFlight === job) systemStatusInFlight = null;
    });
    systemStatusInFlight = job;
    return job;
  }

  async function getSystemSignedInEmail(force = false): Promise<string | null> {
    if (!force && systemStatusCache) {
      if (systemStatusCache.expiresAt > Date.now()) {
        return systemStatusCache.email;
      }
      // Stale-while-revalidate: never block account switching/listing on a 200ms–3s agy CLI spawn.
      if (systemStatusCache.email) {
        systemStatusCache = {
          email: systemStatusCache.email,
          expiresAt: Date.now() + SYSTEM_EMAIL_FALLBACK_TTL_MS,
        };
        void refreshSystemSignedInEmailLive().catch(() => {});
        return systemStatusCache.email;
      }
    }
    if (!force && systemStatusInFlight) {
      return systemStatusInFlight;
    }
    if (!force && !systemStatusCache) {
      // Fast cold-boot path: return last verified host email immediately while verifying live in background.
      const persisted = await readPersistedSystemEmail();
      if (persisted) {
        systemStatusCache = {
          email: persisted,
          expiresAt: Date.now() + SYSTEM_EMAIL_FALLBACK_TTL_MS,
        };
        void refreshSystemSignedInEmailLive().catch(() => {});
        return persisted;
      }
    }
    return refreshSystemSignedInEmailLive();
  }

  async function getIsolatedSignedInEmail(accountId: string, force = false): Promise<string | null> {
    const tokenMtimeMs = await getIsolatedTokenMtimeMs(accountId);
    if (tokenMtimeMs === null) {
      isolatedEmailCache.delete(accountId);
      return null;
    }
    const cached = isolatedEmailCache.get(accountId);
    if (!force && cached && cached.tokenMtimeMs === tokenMtimeMs) {
      if (Date.now() - cached.checkedAt < 5 * 60_000) {
        return cached.email;
      }
      if (cached.email) {
        // Token file unchanged: return verified email immediately and revalidate in background.
        isolatedEmailCache.set(accountId, {
          email: cached.email,
          checkedAt: Date.now(),
          tokenMtimeMs,
        });
        void getIsolatedSignedInEmail(accountId, true).catch(() => {});
        return cached.email;
      }
    }
    if (!force) {
      // Fast path on daemon startup: reuse persisted verified email while token file exists so
      // `accounts.list`, `usage.discover`, and `agent.open.before` never spawn multiple agy CLIs.
      const persisted = await readPersistedIsolatedEmail(accountId);
      if (persisted) {
        isolatedEmailCache.set(accountId, {
          email: persisted,
          checkedAt: Date.now(),
          tokenMtimeMs,
        });
        return persisted;
      }
      const inFlight = isolatedEmailInFlight.get(accountId);
      if (inFlight) return inFlight;
    }

    const job = (async () => {
      const bin = await resolveAgyBinary();
      if (!bin) return null;
      const res = await runAgyCommand({
        binaryPath: bin,
        isolatedHome: isolatedHomeForAccount(accountId),
        args: ["login", "--status"],
        timeoutMs: 8000,
      }).catch(() => ({ ok: false, exitCode: 1, stdout: "", stderr: "" }));
      const email = res.ok ? parseAgyLoginStatusEmail(`${res.stdout}\n${res.stderr}`) : null;
      isolatedEmailCache.set(accountId, { email, checkedAt: Date.now(), tokenMtimeMs });
      await writePersistedIsolatedEmail(accountId, email);
      return email;
    })().finally(() => {
      if (isolatedEmailInFlight.get(accountId) === job) {
        isolatedEmailInFlight.delete(accountId);
      }
    });
    isolatedEmailInFlight.set(accountId, job);
    return job;
  }

  async function checkHealth(): Promise<AgyHealth> {
    const bin = await resolveAgyBinary();
    if (!bin) {
      return {
        available: false,
        version: null,
        resolvedPath: null,
        systemSignedInEmail: null,
        autoInstalled: false,
        installing: Boolean(agyInstallInFlight),
        error: agyInstallInFlight
          ? "Installing Antigravity CLI (agy) after user approval..."
          : "Antigravity CLI (agy) is not installed. Approve installation in Antigravitly Settings to install it.",
      };
    }

    const [verRes, sysEmail] = await Promise.all([
      runAgyCommand({
        binaryPath: bin,
        isolatedHome: null,
        args: ["--version"],
        timeoutMs: 6000,
      }).catch(() => ({ ok: false, exitCode: 1, stdout: "", stderr: "" })),
      getSystemSignedInEmail(true),
    ]);

    const version = verRes.ok ? verRes.stdout.trim().split(/\r?\n/)[0] || null : null;
    return {
      available: true,
      version,
      resolvedPath: bin,
      systemSignedInEmail: sysEmail,
      autoInstalled: agyAutoInstalled,
      installing: false,
      error: null,
    };
  }

  /**
   * Installs Google's official Antigravity CLI (`agy`) ONLY when explicitly approved by the user.
   */
  async function ensureInstalled(): Promise<AgyHealth> {
    const existing = await resolveAgyBinary();
    if (existing) {
      return checkHealth();
    }
    if (agyInstallInFlight) return agyInstallInFlight;

    agyInstallInFlight = (async () => {
      const cmd =
        process.platform === "win32"
          ? {
              file: "powershell.exe",
              args: [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "irm https://antigravity.google/cli/install.ps1 | iex",
              ],
            }
          : {
              file: "/bin/bash",
              args: ["-lc", "curl -fsSL https://antigravity.google/cli/install.sh | bash"],
            };

      const res = await new Promise<{ ok: boolean; stderr: string }>((resolve) => {
        const child = spawnProcess(cmd.file, cmd.args, {
          cwd: homedir(),
          env: buildAgyEnv(null),
          stdio: "pipe",
        });
        let stderr = "";
        let settled = false;
        const timer = setTimeout(() => {
          void terminateProcess(child).catch(() => {});
        }, 120_000);
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          if (stderr.length < 16 * 1024) stderr += chunk;
        });
        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, stderr: err.message });
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: code === 0, stderr });
        });
        child.stdin.on("error", () => {});
        child.stdin.end();
      });

      const installedBin = await resolveAgyBinary();
      if (installedBin) {
        agyAutoInstalled = true;
        systemStatusCache = null;
        return checkHealth();
      }
      return {
        available: false,
        version: null,
        resolvedPath: null,
        systemSignedInEmail: null,
        autoInstalled: false,
        installing: false,
        error: res.stderr.trim()
          ? `Automatic Antigravity CLI install failed: ${res.stderr.trim().slice(0, 220)}`
          : "Automatic Antigravity CLI install did not produce an agy binary. Check network access and retry.",
      };
    })().finally(() => {
      agyInstallInFlight = null;
    });

    return agyInstallInFlight;
  }

  async function resolveLinkForAccount(
    account: Pick<AccountSummary, "id" | "email">,
  ): Promise<AntigravityAccountLink> {
    const [settings, sysEmail, isoEmail] = await Promise.all([
      settingsStore.read(),
      getSystemSignedInEmail(),
      getIsolatedSignedInEmail(account.id),
    ]);

    const pending = pendingLogins.get(account.id);
    const activeId = settings.activeAgyAccountId;

    // Prefer host system login whenever it already matches this account so default host agy
    // sessions run natively without unnecessary isolation wrapping.
    if (sysEmail && googleEmailsMatch(sysEmail, account.email)) {
      return {
        mode: "system",
        connected: true,
        signedInEmail: sysEmail,
        isActiveForAgy: activeId === null || activeId === account.id,
        pendingLoginUrl: pending?.authUrl ?? null,
      };
    }

    if (isoEmail) {
      return {
        mode: "isolated",
        connected: true,
        signedInEmail: isoEmail,
        isActiveForAgy: activeId === account.id,
        pendingLoginUrl: pending?.authUrl ?? null,
      };
    }

    return {
      mode: "unlinked",
      connected: false,
      signedInEmail: null,
      isActiveForAgy: false,
      pendingLoginUrl: pending?.authUrl ?? null,
    };
  }

  async function cancelLogin(accountId: string): Promise<void> {
    const existing = pendingLogins.get(accountId);
    if (!existing) return;
    clearTimeout(existing.timeout);
    pendingLogins.delete(accountId);
    await terminateProcess(existing.child).catch(() => {});
  }

  async function startLogin(
    accountId: string,
    expectedEmail: string,
  ): Promise<{ authUrl: string; alreadySignedInEmail: string | null }> {
    const bin = await resolveAgyBinary();
    if (!bin) {
      throw new AntigravitlyError(
        "AGY_NOT_INSTALLED",
        "Antigravity CLI (agy) is not installed. Review and approve installing agy in Runtime & CLI Health in Antigravitly Settings before starting sign-in.",
      );
    }

    const existingSys = await getSystemSignedInEmail(true);
    if (existingSys && googleEmailsMatch(existingSys, expectedEmail)) {
      return { authUrl: "https://accounts.google.com/", alreadySignedInEmail: existingSys };
    }

    const existingIso = await getIsolatedSignedInEmail(accountId, true);
    if (existingIso && googleEmailsMatch(existingIso, expectedEmail)) {
      return { authUrl: "https://accounts.google.com/", alreadySignedInEmail: existingIso };
    }

    await cancelLogin(accountId);
    const isolatedHome = isolatedHomeForAccount(accountId);
    await ensurePrivateDir(isolatedHome);

    const child = spawnProcess(bin, ["--no-server", "login", "--no-browser"], {
      cwd: isolatedHome,
      env: buildAgyEnv(isolatedHome),
      stdio: "pipe",
    });

    let stdout = "";
    let stderr = "";

    const done = new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        child.on("close", (code) => {
          resolve({ exitCode: code, stdout, stderr });
        });
        child.on("error", (err) => {
          stderr += `\n${err.message}`;
          resolve({ exitCode: 1, stdout, stderr });
        });
      },
    );

    const authUrl = await new Promise<string>((resolve, reject) => {
      let resolved = false;
      const startTimer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        void terminateProcess(child).catch(() => {});
        reject(
          new AntigravitlyError(
            "TIMEOUT",
            "Timed out waiting for Antigravity CLI to generate a Google sign-in URL.",
          ),
        );
      }, 15_000);

      const checkOutput = () => {
        if (resolved) return;
        const match = AUTH_URL_REGEX.exec(`${stdout}\n${stderr}`);
        if (match) {
          resolved = true;
          clearTimeout(startTimer);
          resolve(match[0]);
        }
      };

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        checkOutput();
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        checkOutput();
      });

      child.on("close", () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(startTimer);
        const detail = `${stderr}\n${stdout}`.trim().slice(0, 220);
        reject(
          new AntigravitlyError(
            "UPSTREAM_ERROR",
            detail
              ? `Antigravity login exited before producing a Google sign-in URL: ${detail}`
              : "Antigravity login exited before producing a Google sign-in URL.",
          ),
        );
      });
    });

    const timeout = setTimeout(() => {
      void cancelLogin(accountId);
    }, 30 * 60 * 1000);

    pendingLogins.set(accountId, {
      accountId,
      expectedEmail,
      isolatedHome,
      authUrl,
      child,
      done,
      timeout,
    });

    return { authUrl, alreadySignedInEmail: null };
  }

  async function completeLogin(
    accountId: string,
    codeOrUrl: string,
  ): Promise<{ signedInEmail: string; usage: AntigravityUsageSummary | null }> {
    const pending = pendingLogins.get(accountId);
    if (!pending) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "No active Antigravity sign-in flow is waiting for a code. Click Connect Antigravity to start again.",
      );
    }

    clearTimeout(pending.timeout);
    pendingLogins.delete(accountId);

    const trimmed = codeOrUrl.trim();
    pending.child.stdin?.on("error", () => {});
    pending.child.stdin?.end(`${trimmed}\n`, "utf8");

    const result = await Promise.race([
      pending.done,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 30_000)),
    ]);

    if (!result) {
      await terminateProcess(pending.child).catch(() => {});
      throw new AntigravitlyError(
        "TIMEOUT",
        "Antigravity sign-in timed out while exchanging the authorization code.",
      );
    }

    if (result.exitCode !== 0) {
      const detail = `${result.stderr}\n${result.stdout}`.trim().slice(0, 220);
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        detail
          ? `Antigravity rejected the authorization code or callback URL (${detail}). Start sign-in again and paste the full callback URL.`
          : "Antigravity rejected the authorization code or callback URL. Start sign-in again and paste the full callback URL.",
      );
    }

    const signedInEmail = await getIsolatedSignedInEmail(accountId, true);
    if (!signedInEmail) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "Antigravity sign-in finished, but no authenticated Google email was found.",
      );
    }

    if (!googleEmailsMatch(signedInEmail, pending.expectedEmail)) {
      await rm(pending.isolatedHome, { recursive: true, force: true }).catch(() => {});
      isolatedEmailCache.delete(accountId);
      throw new AntigravitlyError(
        "EMAIL_MISMATCH",
        `Signed into Antigravity as ${signedInEmail}, which does not match ${pending.expectedEmail}. Sign in again and choose ${pending.expectedEmail} in Google's account picker.`,
      );
    }

    await ensureSharedLinks(pending.isolatedHome).catch(() => {});
    await syncSystemAgyTokenIfMissing(accountId).catch(() => {});
    usageCache.delete(accountId);
    const usage = await getUsage(
      { id: accountId, email: pending.expectedEmail },
      { force: true },
    ).catch(() => null);

    return { signedInEmail, usage };
  }

  async function cancelStandaloneLogin(sessionId: string): Promise<void> {
    const existing = pendingStandaloneLogins.get(sessionId);
    if (!existing) return;
    clearTimeout(existing.timeout);
    pendingStandaloneLogins.delete(sessionId);
    await terminateProcess(existing.child).catch(() => {});
    await rm(existing.isolatedHome, { recursive: true, force: true }).catch(() => {});
  }

  async function startStandaloneLogin(): Promise<{ sessionId: string; authUrl: string }> {
    const bin = await resolveAgyBinary();
    if (!bin) {
      throw new AntigravitlyError(
        "AGY_NOT_INSTALLED",
        "Antigravity CLI (agy) is not installed. Review and approve installing agy in Runtime & CLI Health before starting sign-in.",
      );
    }

    const sessionId = randomUUID();
    const stagingHome = join(dataRoot, "agy-login-staging", sessionId);
    await ensurePrivateDir(stagingHome);

    const child = spawnProcess(bin, ["--no-server", "login", "--no-browser"], {
      cwd: stagingHome,
      env: buildAgyEnv(stagingHome),
      stdio: "pipe",
    });

    let stdout = "";
    let stderr = "";

    const done = new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        child.on("close", (code) => resolve({ exitCode: code, stdout, stderr }));
        child.on("error", (err) => {
          stderr += `\n${err.message}`;
          resolve({ exitCode: 1, stdout, stderr });
        });
      },
    );

    const authUrl = await new Promise<string>((resolve, reject) => {
      let resolved = false;
      const startTimer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        void terminateProcess(child).catch(() => {});
        void rm(stagingHome, { recursive: true, force: true }).catch(() => {});
        reject(
          new AntigravitlyError(
            "TIMEOUT",
            "Timed out waiting for Antigravity CLI to generate a Google sign-in URL.",
          ),
        );
      }, 15_000);

      const checkOutput = () => {
        if (resolved) return;
        const match = AUTH_URL_REGEX.exec(`${stdout}\n${stderr}`);
        if (match) {
          resolved = true;
          clearTimeout(startTimer);
          resolve(match[0]);
        }
      };

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        checkOutput();
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        checkOutput();
      });

      child.on("close", () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(startTimer);
        void rm(stagingHome, { recursive: true, force: true }).catch(() => {});
        const detail = `${stderr}\n${stdout}`.trim().slice(0, 220);
        reject(
          new AntigravitlyError(
            "UPSTREAM_ERROR",
            detail
              ? `Antigravity login exited before producing a Google sign-in URL: ${detail}`
              : "Antigravity login exited before producing a Google sign-in URL.",
          ),
        );
      });
    });

    const timeout = setTimeout(() => {
      void cancelStandaloneLogin(sessionId);
    }, 30 * 60 * 1000);

    pendingStandaloneLogins.set(sessionId, {
      accountId: sessionId,
      expectedEmail: "",
      isolatedHome: stagingHome,
      authUrl,
      child,
      done,
      timeout,
    });

    return { sessionId, authUrl };
  }

  async function completeStandaloneLogin(
    sessionId: string,
    codeOrUrl: string,
    resolveAccountIdForEmail: (email: string) => Promise<string>,
  ): Promise<{ accountId: string; signedInEmail: string; usage: AntigravityUsageSummary | null }> {
    const pending = pendingStandaloneLogins.get(sessionId);
    if (!pending) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "No active Antigravity sign-in session is waiting for a code. Click Start Google Sign-In again.",
      );
    }

    clearTimeout(pending.timeout);
    pendingStandaloneLogins.delete(sessionId);

    const trimmed = codeOrUrl.trim();
    pending.child.stdin?.on("error", () => {});
    pending.child.stdin?.end(`${trimmed}\n`, "utf8");

    const result = await Promise.race([
      pending.done,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 30_000)),
    ]);

    if (!result) {
      await terminateProcess(pending.child).catch(() => {});
      await rm(pending.isolatedHome, { recursive: true, force: true }).catch(() => {});
      throw new AntigravitlyError(
        "TIMEOUT",
        "Antigravity sign-in timed out while exchanging the authorization code.",
      );
    }

    if (result.exitCode !== 0) {
      await rm(pending.isolatedHome, { recursive: true, force: true }).catch(() => {});
      const detail = `${result.stderr}\n${result.stdout}`.trim().slice(0, 220);
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        detail
          ? `Antigravity rejected the authorization code or callback URL (${detail}). Start sign-in again and paste the full callback URL.`
          : "Antigravity rejected the authorization code or callback URL. Start sign-in again and paste the full callback URL.",
      );
    }

    const bin = await resolveAgyBinary();
    if (!bin) {
      await rm(pending.isolatedHome, { recursive: true, force: true }).catch(() => {});
      throw new AntigravitlyError("AGY_NOT_INSTALLED", "Antigravity CLI (agy) was not found.");
    }

    await ensureFileStorageToken(pending.isolatedHome).catch(() => {});
    const statusRes = await runAgyCommand({
      binaryPath: bin,
      isolatedHome: pending.isolatedHome,
      args: ["login", "--status"],
      timeoutMs: 10_000,
    }).catch(() => ({ ok: false, exitCode: 1, stdout: "", stderr: "" }));
    const signedInEmail = statusRes.ok
      ? parseAgyLoginStatusEmail(`${statusRes.stdout}\n${statusRes.stderr}`)
      : null;

    if (!signedInEmail) {
      await rm(pending.isolatedHome, { recursive: true, force: true }).catch(() => {});
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "Antigravity sign-in finished, but no authenticated Google email was found.",
      );
    }

    const accountId = await resolveAccountIdForEmail(signedInEmail);
    const targetHome = isolatedHomeForAccount(accountId);
    await ensurePrivateDir(dirname(targetHome));
    await rm(targetHome, { recursive: true, force: true }).catch(() => {});
    await rename(pending.isolatedHome, targetHome).catch(async () => {
      await cp(pending.isolatedHome, targetHome, { recursive: true });
      await rm(pending.isolatedHome, { recursive: true, force: true }).catch(() => {});
    });

    await ensureFileStorageToken(targetHome).catch(() => {});
    await writePersistedIsolatedEmail(accountId, signedInEmail);
    await ensureSharedLinks(targetHome).catch(() => {});
    await syncSystemAgyTokenIfMissing(accountId).catch(() => {});
    isolatedEmailCache.delete(accountId);
    usageCache.delete(accountId);

    const usage = await getUsage({ id: accountId, email: signedInEmail }, { force: true }).catch(
      () => null,
    );
    return { accountId, signedInEmail, usage };
  }

  /**
   * On non-macOS hosts (Android / Linux) where file-based token storage is used, ensures
   * `$HOME/.gemini/antigravity-cli/antigravity-oauth-token` is populated from the active
   * isolated account whenever system `agy` has no login yet so CLI + default provider work seamlessly.
   */
  async function syncSystemAgyTokenIfMissing(accountId: string, force = false): Promise<boolean> {
    if (process.platform === "darwin" || process.platform === "win32") return false;
    const sysCliDir = join(homedir(), ".gemini", "antigravity-cli");
    const sysPrimary = join(sysCliDir, "antigravity-oauth-token");
    if (!force && existsSync(sysPrimary)) {
      const st = await stat(sysPrimary).catch(() => null);
      if (st && st.isFile() && st.size > 0) return false;
    }

    const isoHome = isolatedHomeForAccount(accountId);
    await ensureFileStorageToken(isoHome).catch(() => {});
    const isoCliDir = join(isoHome, ".gemini", "antigravity-cli");
    const srcPrimary = join(isoCliDir, "antigravity-oauth-token");
    const srcUnified = join(isoCliDir, "antigravity-oauth-token-unified");
    const srcToUse = existsSync(srcPrimary) ? srcPrimary : existsSync(srcUnified) ? srcUnified : null;
    if (!srcToUse) return false;

    await ensurePrivateDir(sysCliDir);
    await copyFile(srcToUse, sysPrimary);
    await chmod(sysPrimary, 0o600).catch(() => {});
    if (existsSync(srcUnified)) {
      const sysUnified = join(sysCliDir, "antigravity-oauth-token-unified");
      await copyFile(srcUnified, sysUnified).catch(() => {});
      await chmod(sysUnified, 0o600).catch(() => {});
    }
    const isoSession = join(isoHome, ".gemini", "antigravity-unified-session");
    if (existsSync(isoSession)) {
      const sysSession = join(homedir(), ".gemini", "antigravity-unified-session");
      await copyFile(isoSession, sysSession).catch(() => {});
      await chmod(sysSession, 0o600).catch(() => {});
    }
    systemStatusCache = null;
    return true;
  }

  async function exportAccountTokens(accountId: string): Promise<{
    agyOAuthTokenBase64: string | null;
    agyOAuthUnifiedBase64: string | null;
    agyUnifiedSessionBase64: string | null;
  }> {
    const isoHome = isolatedHomeForAccount(accountId);
    await ensureFileStorageToken(isoHome).catch(() => {});
    const readB64 = async (p: string): Promise<string | null> => {
      try {
        const buf = await readFile(p);
        return buf.length > 0 ? buf.toString("base64") : null;
      } catch {
        return null;
      }
    };
    const [tok, uni, sess] = await Promise.all([
      readB64(join(isoHome, ".gemini", "antigravity-cli", "antigravity-oauth-token")),
      readB64(join(isoHome, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified")),
      readB64(join(isoHome, ".gemini", "antigravity-unified-session")),
    ]);
    return {
      agyOAuthTokenBase64: tok,
      agyOAuthUnifiedBase64: uni,
      agyUnifiedSessionBase64: sess,
    };
  }

  async function importAccountTokens(
    accountId: string,
    email: string,
    tokens: {
      agyOAuthTokenBase64: string | null;
      agyOAuthUnifiedBase64: string | null;
      agyUnifiedSessionBase64: string | null;
    },
  ): Promise<boolean> {
    if (!tokens.agyOAuthTokenBase64 && !tokens.agyOAuthUnifiedBase64) return false;
    const isoHome = isolatedHomeForAccount(accountId);
    const isoCliDir = join(isoHome, ".gemini", "antigravity-cli");
    await ensurePrivateDir(isoCliDir);
    const writeB64 = async (dest: string, b64: string | null) => {
      if (!b64) return;
      const buf = Buffer.from(b64, "base64");
      if (buf.length === 0) return;
      await writeFile(dest, buf, { mode: 0o600 });
      if (process.platform !== "win32") await chmod(dest, 0o600).catch(() => {});
    };
    await writeB64(
      join(isoCliDir, "antigravity-oauth-token"),
      tokens.agyOAuthTokenBase64 ?? tokens.agyOAuthUnifiedBase64,
    );
    await writeB64(
      join(isoCliDir, "antigravity-oauth-token-unified"),
      tokens.agyOAuthUnifiedBase64 ?? tokens.agyOAuthTokenBase64,
    );
    await writeB64(
      join(isoHome, ".gemini", "antigravity-unified-session"),
      tokens.agyUnifiedSessionBase64,
    );
    await writePersistedIsolatedEmail(accountId, email);
    await ensureSharedLinks(isoHome).catch(() => {});
    await syncSystemAgyTokenIfMissing(accountId).catch(() => {});
    isolatedEmailCache.delete(accountId);
    usageCache.delete(accountId);
    return true;
  }

  async function disconnectAccount(accountId: string): Promise<void> {
    await cancelLogin(accountId);
    await rm(isolatedHomeForAccount(accountId), { recursive: true, force: true }).catch(() => {});
    isolatedEmailCache.delete(accountId);
    usageCache.delete(accountId);
    const settings = await settingsStore.read();
    if (settings.activeAgyAccountId === accountId) {
      await settingsStore.update({ activeAgyAccountId: null });
    }
  }

  async function getUsage(
    account: Pick<AccountSummary, "id" | "email">,
    options: { force?: boolean } = {},
  ): Promise<AntigravityUsageSummary> {
    if (!options.force) {
      const cached = usageCache.get(account.id);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
      }
    }

    const inFlight = usageInFlight.get(account.id);
    if (inFlight) return inFlight;

    const pending = (async () => {
      const bin = await resolveAgyBinary();
      if (!bin) {
        throw new AntigravitlyError(
          "UPSTREAM_ERROR",
          "Antigravity CLI (agy) was not found on the Paseo daemon host.",
        );
      }

      const link = await resolveLinkForAccount(account);
      if (!link.connected || link.mode === "unlinked") {
        throw new AntigravitlyError(
          "SESSION_EXPIRED",
          "Antigravity is not connected for this Google account yet. Click Connect Antigravity on this card.",
        );
      }

      const isolatedHome = link.mode === "isolated" ? isolatedHomeForAccount(account.id) : null;
      const res = await runAgyCommand({
        binaryPath: bin,
        isolatedHome,
        args: ["usage", "--json"],
        timeoutMs: 25_000,
      });

      if (!res.ok) {
        throw new AntigravitlyError(
          "SESSION_EXPIRED",
          "Antigravity could not fetch quota for this account. Reconnect Antigravity and try again.",
        );
      }

      const parsed = parseAgyUsageJson(res.stdout, {
        mode: link.mode,
        email: link.signedInEmail,
      });
      usageCache.set(account.id, { value: parsed, expiresAt: Date.now() + 60_000 });
      return parsed;
    })().finally(() => {
      usageInFlight.delete(account.id);
    });

    usageInFlight.set(account.id, pending);
    return pending;
  }

  async function replaceSymlinkOrMergeDir(source: string, dest: string): Promise<void> {
    const existing = await lstat(dest).catch(() => null);
    if (existing) {
      if (existing.isSymbolicLink()) {
        const currentTarget = await readlink(dest).catch(() => "");
        if (currentTarget === source) return;
        await unlink(dest);
      } else if (existing.isDirectory()) {
        const entries = await readdir(dest).catch(() => null);
        if (!entries) return;
        // Migrate any locally created conversations/brain files into the shared host directory
        // before symlinking so Forkly, resume, and cross-account switches never lose history.
        if (entries.length > 0) {
          await mkdir(source, { recursive: true }).catch(() => {});
          for (const entry of entries) {
            const srcItem = join(dest, entry);
            const dstItem = join(source, entry);
            if (!existsSync(dstItem)) {
              await cp(srcItem, dstItem, { recursive: true }).catch(() => {});
            }
          }
        }
        await rm(dest, { recursive: true, force: true });
      } else {
        return;
      }
    }
    await symlink(source, dest);
  }

  async function ensureSharedLinks(isolatedHome: string): Promise<void> {
    await ensureFileStorageToken(isolatedHome).catch(() => {});
    if (process.platform === "win32") return;
    const realGemini = join(homedir(), ".gemini");
    const isoGemini = join(isolatedHome, ".gemini");
    const isoCli = join(isoGemini, "antigravity-cli");
    await ensurePrivateDir(isoCli);

    const links: Array<[string, string]> = [
      [join(realGemini, "config"), join(isoGemini, "config")],
      [join(realGemini, "antigravity-cli", "brain"), join(isoCli, "brain")],
      [join(realGemini, "antigravity-cli", "conversations"), join(isoCli, "conversations")],
      [join(realGemini, "antigravity-cli", "implicit"), join(isoCli, "implicit")],
    ];

    for (const [source, dest] of links) {
      try {
        await access(source, constants.R_OK);
        await replaceSymlinkOrMergeDir(source, dest);
      } catch {
        // Skip optional host directories that do not exist.
      }
    }
  }

  async function buildMergedConfigDir(
    configSource: string,
    mergedConfigDir: string,
    realHome: string,
  ): Promise<void> {
    const existing = await lstat(mergedConfigDir).catch(() => null);
    if (existing?.isSymbolicLink()) {
      await unlink(mergedConfigDir);
    }
    await ensurePrivateDir(mergedConfigDir);

    const entries = await readdir(configSource).catch(() => []);
    for (const entry of entries) {
      await replaceSymlinkOrMergeDir(join(configSource, entry), join(mergedConfigDir, entry)).catch(
        () => {},
      );
    }

    // Preserve MCPsly's empty mcp_config.json shadow when MCPsly is enabled so Antigravitly
    // wrapping first never leaks global ~/.gemini/config/mcp_config.json into Paseo sessions.
    const paseoHome = process.env.PASEO_HOME?.trim() || join(realHome, ".paseo");
    const mcpslyMcpShadow = join(
      paseoHome,
      "plugin-data",
      "mcpsly",
      "shadow",
      "gemini",
      "config",
      "mcp_config.json",
    );
    if (existsSync(mcpslyMcpShadow)) {
      let mcpslyEnabled = false;
      try {
        const cfg = JSON.parse(await readFile(join(paseoHome, "config.json"), "utf8")) as {
          plugins?: { mcpsly?: { enabled?: boolean } };
        };
        mcpslyEnabled = cfg.plugins?.mcpsly?.enabled === true;
      } catch {
        mcpslyEnabled = false;
      }
      if (mcpslyEnabled) {
        const destMcp = join(mergedConfigDir, "mcp_config.json");
        await rm(destMcp, { recursive: true, force: true }).catch(() => {});
        await symlink(mcpslyMcpShadow, destMcp).catch(() => {});
      }
    }
  }

  /**
   * Builds a per-agent merged `--gemini-dir` when another plugin (e.g. SKILLsly or MCPsly)
   * already attached a shadow gemini dir before Antigravitly's `agent.open.before` hook ran:
   * preserves the existing shadow's `config/` (skills + MCP isolation) while pointing
   * `antigravity-cli` and `antigravity-unified-session` at the selected isolated account.
   */
  async function prepareSessionGeminiDir(
    agentId: string,
    isolatedHome: string,
    existingGeminiDir?: string | null,
  ): Promise<string> {
    const safeAgentId = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const sessionGemini = join(dataRoot, "agy-sessions", safeAgentId, "gemini");
    await ensurePrivateDir(sessionGemini);
    if (process.platform === "win32") {
      return join(isolatedHome, ".gemini");
    }

    const realHome = homedir();
    const isoGemini = join(isolatedHome, ".gemini");
    const hostGemini = join(realHome, ".gemini");
    const configSource =
      existingGeminiDir && existingGeminiDir !== sessionGemini
        ? join(existingGeminiDir, "config")
        : join(hostGemini, "config");

    const entries: Array<[string, string]> = [
      [join(isoGemini, "antigravity-cli"), join(sessionGemini, "antigravity-cli")],
      [join(isoGemini, "antigravity-unified-session"), join(sessionGemini, "antigravity-unified-session")],
      [join(hostGemini, "antigravity"), join(sessionGemini, "antigravity")],
      [join(hostGemini, "sandbox"), join(sessionGemini, "sandbox")],
    ];

    for (const [source, dest] of entries) {
      try {
        await access(source, constants.R_OK);
        await replaceSymlinkOrMergeDir(source, dest);
      } catch {
        // Skip optional entries that do not exist on this host.
      }
    }

    if (existsSync(configSource)) {
      await buildMergedConfigDir(configSource, join(sessionGemini, "config"), realHome).catch(
        () => {},
      );
    }

    return sessionGemini;
  }

  const WRAP_LAUNCHER_SOURCE = `#!/usr/bin/env node
// Antigravitly cooperative launcher wrapper for isolated Antigravity (agy) accounts.
// Preserves sibling plugins' PASEO_AGY_GEMINI_DIR config (SKILLsly skills + MCPsly mcp_config.json)
// while binding antigravity-cli OAuth auth to the selected isolated account and restoring real HOME
// so git, ssh, gh, MCP servers, and shell tools keep working normally.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let authGeminiDir = "";
let mergedDir = "";
let cmdIndex = 2;

while (cmdIndex < process.argv.length) {
  const tok = process.argv[cmdIndex];
  if (tok === "--auth-gemini-dir" && process.argv[cmdIndex + 1]) {
    authGeminiDir = process.argv[cmdIndex + 1];
    cmdIndex += 2;
  } else if (tok === "--merged-dir" && process.argv[cmdIndex + 1]) {
    mergedDir = process.argv[cmdIndex + 1];
    cmdIndex += 2;
  } else {
    break;
  }
}

const rawCommand = process.argv[cmdIndex];
if (!rawCommand) {
  process.stderr.write("agy-wrap-launcher.mjs: missing command\\n");
  process.exit(2);
}

const realHome = process.env.PASEO_AGY_REAL_HOME?.trim() || os.userInfo().homedir || os.homedir();

function isExecutable(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function resolveCommand(cmd) {
  if (cmd.includes("/") || cmd.includes("\\\\")) return cmd;
  const exeName = process.platform === "win32" && !cmd.endsWith(".exe") ? \`\${cmd}.exe\` : cmd;
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const extraDirs =
    process.platform === "win32"
      ? [path.join(realHome, ".local", "bin")]
      : [
          path.join(realHome, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          path.join(realHome, "bin"),
          "/usr/bin",
        ];
  for (const dir of [...pathDirs, ...extraDirs]) {
    const candidate = path.join(dir, exeName);
    if (isExecutable(candidate)) return candidate;
  }
  return cmd;
}

function replaceLink(src, dest) {
  if (!fs.existsSync(src)) return;
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink() && fs.readlinkSync(dest) === src) return;
    fs.rmSync(dest, { recursive: true, force: true });
  } catch {
    // Does not exist yet.
  }
  fs.symlinkSync(src, dest);
}

function isMcpslyEnabled(paseoHome) {
  try {
    const raw = fs.readFileSync(path.join(paseoHome, "config.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed?.plugins?.mcpsly?.enabled === true;
  } catch {
    return false;
  }
}

function buildEffectiveGeminiDir() {
  if (!authGeminiDir || !mergedDir || process.platform === "win32") {
    return authGeminiDir || process.env.PASEO_AGY_GEMINI_DIR?.trim() || "";
  }
  const externalGeminiDir = process.env.PASEO_AGY_GEMINI_DIR?.trim() || "";
  const hostGeminiDir = path.join(realHome, ".gemini");
  const configSource =
    externalGeminiDir && externalGeminiDir !== mergedDir && fs.existsSync(path.join(externalGeminiDir, "config"))
      ? path.join(externalGeminiDir, "config")
      : path.join(hostGeminiDir, "config");

  fs.mkdirSync(mergedDir, { recursive: true, mode: 0o700 });
  replaceLink(path.join(authGeminiDir, "antigravity-cli"), path.join(mergedDir, "antigravity-cli"));
  replaceLink(
    path.join(authGeminiDir, "antigravity-unified-session"),
    path.join(mergedDir, "antigravity-unified-session"),
  );
  replaceLink(path.join(hostGeminiDir, "antigravity"), path.join(mergedDir, "antigravity"));
  replaceLink(path.join(hostGeminiDir, "sandbox"), path.join(mergedDir, "sandbox"));

  // Build merged config directory so we preserve SKILLsly's skills/ AND MCPsly's empty mcp_config.json.
  const mergedConfig = path.join(mergedDir, "config");
  try {
    if (fs.lstatSync(mergedConfig).isSymbolicLink()) fs.unlinkSync(mergedConfig);
  } catch {
    // Does not exist yet.
  }
  fs.mkdirSync(mergedConfig, { recursive: true, mode: 0o700 });
  if (fs.existsSync(configSource)) {
    for (const name of fs.readdirSync(configSource)) {
      replaceLink(path.join(configSource, name), path.join(mergedConfig, name));
    }
  }
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(realHome, ".paseo");
  const mcpslyMcpShadow = path.join(paseoHome, "plugin-data", "mcpsly", "shadow", "gemini", "config", "mcp_config.json");
  if (fs.existsSync(mcpslyMcpShadow) && isMcpslyEnabled(paseoHome)) {
    replaceLink(mcpslyMcpShadow, path.join(mergedConfig, "mcp_config.json"));
  }
  return mergedDir;
}

const command = resolveCommand(rawCommand);
const args = process.argv.slice(cmdIndex + 1);
const baseName = path.basename(command).replace(/\\.exe$/i, "");
const effectiveGeminiDir = buildEffectiveGeminiDir();

const childEnv = { ...process.env };
if (authGeminiDir) {
  // Keep file-based token storage active in isolated sessions so macOS Keychain never prompts.
  childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  try {
    const cliDir = path.join(authGeminiDir, "antigravity-cli");
    const primaryTok = path.join(cliDir, "antigravity-oauth-token");
    const unifiedTok = path.join(cliDir, "antigravity-oauth-token-unified");
    if (fs.existsSync(unifiedTok)) {
      const uStat = fs.statSync(unifiedTok);
      const pStat = fs.existsSync(primaryTok) ? fs.statSync(primaryTok) : null;
      if (!pStat || uStat.mtimeMs > pStat.mtimeMs) {
        fs.copyFileSync(unifiedTok, primaryTok);
        if (process.platform !== "win32") fs.chmodSync(primaryTok, 0o600);
      }
    }
  } catch {
    // Non-fatal; agy will surface any missing auth directly.
  }
}

let passedGeminiDir = false;
if (effectiveGeminiDir && baseName === "agy" && args[0] === "acp") {
  const hasGeminiFlag = args.some(
    (arg) =>
      arg === "--gemini-dir" ||
      arg.startsWith("--gemini-dir=") ||
      arg === "--gemini_dir" ||
      arg.startsWith("--gemini_dir="),
  );
  if (!hasGeminiFlag) {
    args.splice(1, 0, "--gemini-dir", effectiveGeminiDir);
    passedGeminiDir = true;
  }
}

// Once --gemini-dir binds agy acp's OAuth auth to the isolated account, restore real HOME/USERPROFILE
// for the agy process so shell tools, git, ssh, gh, and MCP servers use the user's real home dir.
if (passedGeminiDir && realHome) {
  childEnv.HOME = realHome;
  childEnv.USERPROFILE = realHome;
}

const child = spawn(command, args, { stdio: "inherit", env: childEnv });
const forwardSignal = (sig) => {
  try {
    child.kill(sig);
  } catch {
    // Ignore already exited child.
  }
};
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));
child.on("error", (err) => {
  process.stderr.write(\`agy-wrap-launcher.mjs: failed to launch \${command}: \${err.message}\\n\`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
`;

  async function ensureAgyWrapLauncher(): Promise<{ nodeBin: string; wrapScript: string }> {
    const binDir = join(dataRoot, "bin");
    await ensurePrivateDir(binDir);
    const wrapScript = join(binDir, "agy-wrap-launcher.mjs");
    await writeFile(wrapScript, WRAP_LAUNCHER_SOURCE, { encoding: "utf8", mode: 0o755 });
    if (process.platform !== "win32") {
      await chmod(wrapScript, 0o755).catch(() => {});
    }
    return { nodeBin: resolveSystemNodeBin(), wrapScript };
  }

  function mergedSessionGeminiDirPath(agentId: string): string {
    const safeAgentId = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(dataRoot, "agy-sessions", safeAgentId, "gemini");
  }

  /**
   * Detects which isolated account an open Antigravity session is bound to by inspecting
   * its `agy-sessions/<agentId>/gemini/antigravity-cli` symlink target on disk.
   */
  async function detectSessionGeminiAccountId(agentId: string): Promise<string | null> {
    const cliLink = join(mergedSessionGeminiDirPath(agentId), "antigravity-cli");
    try {
      const target = await readlink(cliLink);
      return extractAccountIdFromSessionSymlinkTarget(target);
    } catch {
      return null;
    }
  }

  async function cleanupSessionGeminiDir(agentId: string): Promise<void> {
    const safeAgentId = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
    await rm(join(dataRoot, "agy-sessions", safeAgentId), {
      recursive: true,
      force: true,
    }).catch(() => {});
  }

  async function getIsolatedHomeIfActive(accountId: string): Promise<string | null> {
    const email = await getIsolatedSignedInEmail(accountId);
    if (!email) return null;
    const isolatedHome = isolatedHomeForAccount(accountId);
    await ensureSharedLinks(isolatedHome).catch(() => {});
    return isolatedHome;
  }

  async function refreshLogin(
    account: Pick<AccountSummary, "id" | "email">,
  ): Promise<{
    connected: boolean;
    signedInEmail: string | null;
    usage: AntigravityUsageSummary | null;
  }> {
    systemStatusCache = null;
    isolatedEmailCache.delete(account.id);
    usageCache.delete(account.id);

    const link = await resolveLinkForAccount(account);
    if (!link.connected) {
      return { connected: false, signedInEmail: null, usage: null };
    }

    const usage = await getUsage(account, { force: true }).catch(() => null);
    return {
      connected: true,
      signedInEmail: link.signedInEmail,
      usage,
    };
  }

  async function close(): Promise<void> {
    await Promise.allSettled([
      ...[...pendingLogins.keys()].map((id) => cancelLogin(id)),
      ...[...pendingStandaloneLogins.keys()].map((id) => cancelStandaloneLogin(id)),
    ]);
  }

  return {
    checkHealth,
    ensureInstalled,
    resolveLinkForAccount,
    getSystemSignedInEmail,
    startLogin,
    completeLogin,
    cancelLogin,
    startStandaloneLogin,
    completeStandaloneLogin,
    cancelStandaloneLogin,
    syncSystemAgyTokenIfMissing,
    exportAccountTokens,
    importAccountTokens,
    disconnectAccount,
    getUsage,
    refreshLogin,
    getIsolatedHomeIfActive,
    prepareSessionGeminiDir,
    ensureAgyWrapLauncher,
    mergedSessionGeminiDirPath,
    detectSessionGeminiAccountId,
    cleanupSessionGeminiDir,
    isolatedHomeForAccount,
    close,
  };
}

export type AntigravityManager = ReturnType<typeof createAntigravityManager>;
