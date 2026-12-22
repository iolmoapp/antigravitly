import { access, chmod, copyFile, lstat, readdir, readlink, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  AccountSummary,
  AgyHealth,
  AntigravityAccountLink,
  AntigravityQuotaWindow,
  AntigravityUsageSummary,
} from "../shared/contracts";
import { googleEmailsMatch } from "../shared/email";
import { AntigravitlyError } from "./errors";
import { ensurePrivateDir, type SettingsStore } from "./settings";

const AUTH_URL_REGEX = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\S+/;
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

export function createAntigravityManager(dataRoot: string, settingsStore: SettingsStore) {
  const accountsRoot = join(dataRoot, "accounts");
  const pendingLogins = new Map<string, PendingOAuthLogin>();
  const usageCache = new Map<string, { value: AntigravityUsageSummary; expiresAt: number }>();
  const usageInFlight = new Map<string, Promise<AntigravityUsageSummary>>();
  let systemStatusCache: { email: string | null; checkedAt: number } | null = null;
  const isolatedEmailCache = new Map<string, { email: string | null; checkedAt: number }>();
  let agyInstallInFlight: Promise<AgyHealth> | null = null;
  let agyAutoInstalled = false;

  function isolatedHomeForAccount(accountId: string): string {
    return join(accountsRoot, accountId, "agy-home");
  }

  async function hasIsolatedToken(accountId: string): Promise<boolean> {
    const home = isolatedHomeForAccount(accountId);
    await ensureFileStorageToken(home).catch(() => {});
    // agy uses antigravity-oauth-token under AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 (fallback writes -unified).
    const candidates = [
      join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
      join(home, ".gemini", "antigravity-unified-session"),
    ];
    for (const candidate of candidates) {
      try {
        await access(candidate, constants.R_OK);
        return true;
      } catch {
        // Try next candidate path.
      }
    }
    return false;
  }

  async function getSystemSignedInEmail(force = false): Promise<string | null> {
    if (!force && systemStatusCache && Date.now() - systemStatusCache.checkedAt < 30_000) {
      return systemStatusCache.email;
    }
    const bin = await resolveAgyBinary();
    if (!bin) {
      systemStatusCache = { email: null, checkedAt: Date.now() };
      return null;
    }
    const res = await runAgyCommand({
      binaryPath: bin,
      isolatedHome: null,
      args: ["login", "--status"],
      timeoutMs: 8000,
    }).catch(() => ({ ok: false, exitCode: 1, stdout: "", stderr: "" }));
    const email = res.ok ? parseAgyLoginStatusEmail(`${res.stdout}\n${res.stderr}`) : null;
    systemStatusCache = { email, checkedAt: Date.now() };
    return email;
  }

  async function getIsolatedSignedInEmail(accountId: string, force = false): Promise<string | null> {
    if (!(await hasIsolatedToken(accountId))) {
      isolatedEmailCache.delete(accountId);
      return null;
    }
    const cached = isolatedEmailCache.get(accountId);
    if (!force && cached && Date.now() - cached.checkedAt < 60_000) {
      return cached.email;
    }
    const bin = await resolveAgyBinary();
    if (!bin) return null;
    const res = await runAgyCommand({
      binaryPath: bin,
      isolatedHome: isolatedHomeForAccount(accountId),
      args: ["login", "--status"],
      timeoutMs: 8000,
    }).catch(() => ({ ok: false, exitCode: 1, stdout: "", stderr: "" }));
    const email = res.ok ? parseAgyLoginStatusEmail(`${res.stdout}\n${res.stderr}`) : null;
    isolatedEmailCache.set(accountId, { email, checkedAt: Date.now() });
    return email;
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
          ? "Installing Antigravity CLI (agy) automatically..."
          : "Antigravity CLI (agy) is not installed yet.",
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
   * Auto-installs Google's official Antigravity CLI (`agy`) when missing on the daemon host
   * so users never have to run a separate terminal install command.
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

    if (isoEmail) {
      return {
        mode: "isolated",
        connected: true,
        signedInEmail: isoEmail,
        isActiveForAgy: activeId === account.id,
        pendingLoginUrl: pending?.authUrl ?? null,
      };
    }

    if (sysEmail && googleEmailsMatch(sysEmail, account.email)) {
      return {
        mode: "system",
        connected: true,
        signedInEmail: sysEmail,
        isActiveForAgy: activeId === null || activeId === account.id,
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
    let bin = await resolveAgyBinary();
    if (!bin) {
      await ensureInstalled();
      bin = await resolveAgyBinary();
    }
    if (!bin) {
      throw new AntigravitlyError(
        "UPSTREAM_ERROR",
        "Could not auto-install Antigravity CLI (agy) on the Paseo daemon host. Check network access and try again.",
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
        reject(
          new AntigravitlyError(
            "UPSTREAM_ERROR",
            "Antigravity login exited before producing a Google sign-in URL.",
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
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "Antigravity rejected the authorization code or callback URL. Start sign-in again and paste the full callback URL.",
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

    usageCache.delete(accountId);
    const usage = await getUsage(
      { id: accountId, email: pending.expectedEmail },
      { force: true },
    ).catch(() => null);

    return { signedInEmail, usage };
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

  async function replaceSymlinkOrEmptyDir(source: string, dest: string): Promise<void> {
    const existing = await lstat(dest).catch(() => null);
    if (existing) {
      if (existing.isSymbolicLink()) {
        const currentTarget = await readlink(dest).catch(() => "");
        if (currentTarget === source) return;
        await unlink(dest);
      } else if (existing.isDirectory()) {
        const entries = await readdir(dest).catch(() => null);
        // agy login creates empty brain/ and conversations/ dirs before first launch.
        if (!entries || entries.length > 0) return;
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
        await replaceSymlinkOrEmptyDir(source, dest);
      } catch {
        // Skip optional host directories that do not exist.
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

    const isoGemini = join(isolatedHome, ".gemini");
    const hostGemini = join(homedir(), ".gemini");
    const configSource =
      existingGeminiDir && existingGeminiDir !== sessionGemini
        ? join(existingGeminiDir, "config")
        : join(hostGemini, "config");

    const entries: Array<[string, string]> = [
      [join(isoGemini, "antigravity-cli"), join(sessionGemini, "antigravity-cli")],
      [join(isoGemini, "antigravity-unified-session"), join(sessionGemini, "antigravity-unified-session")],
      [configSource, join(sessionGemini, "config")],
      [join(hostGemini, "antigravity"), join(sessionGemini, "antigravity")],
      [join(hostGemini, "sandbox"), join(sessionGemini, "sandbox")],
    ];

    for (const [source, dest] of entries) {
      try {
        await access(source, constants.R_OK);
        await replaceSymlinkOrEmptyDir(source, dest);
      } catch {
        // Skip optional entries that do not exist on this host.
      }
    }

    return sessionGemini;
  }

  const WRAP_LAUNCHER_SOURCE = `#!/usr/bin/env node
// Antigravitly cooperative launcher wrapper for isolated Antigravity (agy) accounts.
// Preserves sibling plugins' PASEO_AGY_GEMINI_DIR config (e.g. SKILLsly skills) while binding
// antigravity-cli OAuth auth to the selected isolated account.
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
      ? []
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
  replaceLink(configSource, path.join(mergedDir, "config"));
  replaceLink(path.join(hostGeminiDir, "antigravity"), path.join(mergedDir, "antigravity"));
  replaceLink(path.join(hostGeminiDir, "sandbox"), path.join(mergedDir, "sandbox"));
  return mergedDir;
}

const command = resolveCommand(rawCommand);
const args = process.argv.slice(cmdIndex + 1);
const baseName = path.basename(command).replace(/\\.exe$/i, "");
const effectiveGeminiDir = buildEffectiveGeminiDir();

if (authGeminiDir) {
  // Keep file-based token storage active in isolated sessions so macOS Keychain never prompts.
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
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
  }
}

const child = spawn(command, args, { stdio: "inherit" });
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
    return { nodeBin: process.execPath, wrapScript };
  }

  function mergedSessionGeminiDirPath(agentId: string): string {
    const safeAgentId = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(dataRoot, "agy-sessions", safeAgentId, "gemini");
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
    await Promise.allSettled([...pendingLogins.keys()].map((id) => cancelLogin(id)));
  }

  return {
    checkHealth,
    ensureInstalled,
    resolveLinkForAccount,
    getSystemSignedInEmail,
    startLogin,
    completeLogin,
    cancelLogin,
    disconnectAccount,
    getUsage,
    refreshLogin,
    getIsolatedHomeIfActive,
    prepareSessionGeminiDir,
    ensureAgyWrapLauncher,
    mergedSessionGeminiDirPath,
    cleanupSessionGeminiDir,
    isolatedHomeForAccount,
    close,
  };
}

export type AntigravityManager = ReturnType<typeof createAntigravityManager>;
