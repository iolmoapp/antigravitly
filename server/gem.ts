import { access, chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { GemHealth } from "../shared/contracts";
import { normalizeHostPlatform } from "./browsers";
import { AntigravitlyError } from "./errors";
import { GEM_GATEWAY_VERSION } from "./gem/gateway-server";
import { resolvePersistentChromiumBinary } from "./gem/persistent-profile";

export const GEM_VERSION = GEM_GATEWAY_VERSION;
export const GEM_GITHUB_REPO = "iolmoapp/gem";
const GEM_INSTALL_SH_URL = `https://raw.githubusercontent.com/${GEM_GITHUB_REPO}/main/install.sh`;
const GEM_INSTALL_PS1_URL = `https://raw.githubusercontent.com/${GEM_GITHUB_REPO}/main/install.ps1`;
let gemGithubInstallInFlight: Promise<boolean> | null = null;

export type GemCandidateSource = "embedded" | "setting" | "env" | "standard" | "path";

export interface GemCandidate {
  path: string;
  source: GemCandidateSource;
}

export interface GemDiscoveryEnv {
  platform: NodeJS.Platform;
  homeDir: string;
  env: Record<string, string | undefined>;
  customBinaryPath?: string;
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

function isAbsoluteForPlatform(platform: NodeJS.Platform, value: string): boolean {
  return platform === "win32" ? win32.isAbsolute(value) : isAbsolute(value);
}

function expandLeadingTilde(value: string, homeDir: string, platform: NodeJS.Platform): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return joinForPlatform(platform, homeDir, value.slice(2));
  }
  return value;
}

export function getGemCandidatePaths(options: GemDiscoveryEnv): GemCandidate[] {
  const { platform, homeDir, env } = options;
  const candidates: GemCandidate[] = [];
  const seen = new Set<string>();

  const push = (candidatePath: string, source: GemCandidateSource) => {
    const trimmed = candidatePath.trim();
    if (!trimmed) return;
    const expanded = expandLeadingTilde(trimmed, homeDir, platform);
    const dedupeKey = platform === "win32" ? expanded.toLowerCase() : expanded;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    candidates.push({ path: expanded, source });
  };

  if (options.customBinaryPath?.trim()) {
    push(options.customBinaryPath, "setting");
  }

  for (const envKey of ["ANTIGRAVITLY_GEM_BIN", "PASEO_GEM_BIN"] as const) {
    const val = env[envKey]?.trim();
    if (val) push(val, "env");
  }

  if (platform === "win32") {
    const userProfile = env.USERPROFILE?.trim() || homeDir;
    const winDir = joinForPlatform(platform, userProfile, ".local", "bin");
    for (const name of ["gem.cmd", "gem.exe", "gem.bat"]) {
      push(joinForPlatform(platform, winDir, name), "standard");
    }
  } else {
    const dirs = [
      joinForPlatform(platform, homeDir, ".local", "bin"),
      ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
      "/usr/local/bin",
      joinForPlatform(platform, homeDir, "bin"),
    ];
    for (const dir of dirs) {
      push(joinForPlatform(platform, dir, "gem"), "standard");
    }
  }

  return candidates;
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

/**
 * Synchronously resolves an installed `gem` executable path for Paseo's static provider
 * `command` declaration so Electron GUI daemons without `~/.local/bin` on PATH still resolve it.
 */
export function resolveGemCommandSync(
  envOptions: Omit<GemDiscoveryEnv, "customBinaryPath"> = {
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
  },
): [string, ...string[]] {
  for (const candidate of getGemCandidatePaths({ ...envOptions, customBinaryPath: "" })) {
    try {
      const info = statSync(candidate.path);
      if (!info.isFile()) continue;
      if (envOptions.platform === "win32" || (info.mode & 0o111) !== 0) {
        return [candidate.path];
      }
    } catch {
      // Try next candidate.
    }
  }
  return ["gem"];
}

export async function resolveGemBinary(
  customBinaryPath?: string,
  envOptions: Omit<GemDiscoveryEnv, "customBinaryPath"> = {
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
  },
): Promise<{ path: string; source: GemCandidateSource } | null> {
  const trimmedCustom = customBinaryPath?.trim() ?? "";
  if (trimmedCustom) {
    const expanded = expandLeadingTilde(trimmedCustom, envOptions.homeDir, envOptions.platform);
    if (!isAbsoluteForPlatform(envOptions.platform, expanded)) {
      throw new AntigravitlyError(
        "GEM_INVALID_PATH",
        "Custom gem binary path must be an absolute path.",
      );
    }
    if (await isRunnableFile(expanded, envOptions.platform)) {
      return { path: expanded, source: "setting" };
    }
    throw new AntigravitlyError(
      "GEM_NOT_FOUND",
      `Custom gem binary path does not exist or is not executable: ${expanded}`,
    );
  }

  for (const candidate of getGemCandidatePaths({ ...envOptions, customBinaryPath: "" })) {
    if (await isRunnableFile(candidate.path, envOptions.platform)) {
      return { path: candidate.path, source: candidate.source };
    }
  }
  return null;
}

async function installGemFromGithub(platform: NodeJS.Platform, home: string): Promise<boolean> {
  if (gemGithubInstallInFlight) return gemGithubInstallInFlight;
  gemGithubInstallInFlight = (async () => {
    const cmd =
      platform === "win32"
        ? {
            file: "powershell.exe",
            args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm ${GEM_INSTALL_PS1_URL} | iex`],
          }
        : {
            file: "/bin/bash",
            args: ["-lc", `curl -fsSL ${GEM_INSTALL_SH_URL} | bash`],
          };

    const ok = await new Promise<boolean>((resolve) => {
      const child = spawnProcess(cmd.file, cmd.args, {
        cwd: home,
        env: {
          ...process.env,
          GEM_REPO: GEM_GITHUB_REPO,
          GEM_NODE_FALLBACK: process.execPath,
        },
        stdio: "pipe",
      });
      let settled = false;
      const timer = setTimeout(() => {
        void terminateProcess(child).catch(() => {});
      }, 45_000);
      child.on("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(code === 0);
      });
      child.stdin.on("error", () => {});
      child.stdin.end();
    });
    return ok;
  })().finally(() => {
    gemGithubInstallInFlight = null;
  });
  return gemGithubInstallInFlight;
}

/**
 * Installs the standalone `gem` CLI from https://github.com/iolmoapp/gem into
 * `~/.local/bin/gem` (or `%USERPROFILE%\.local\bin\gem.cmd` on Windows) ONLY after explicit
 * user approval. Falls back to the bundled launcher if offline.
 */
export async function ensureGemInstalled(
  dataRoot: string,
  options: { homeDir?: string; platform?: NodeJS.Platform } = {},
): Promise<{ installedPath: string; autoInstalled: boolean }> {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const binDir = join(home, ".local", "bin");
  await mkdir(binDir, { recursive: true, mode: 0o755 }).catch(() => {});

  const targetCliPath = platform === "win32" ? join(binDir, "gem.cmd") : join(binDir, "gem");
  const shareEntry =
    platform === "win32"
      ? join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "gem", "bin", "gem.mjs")
      : join(home, ".local", "share", "gem", "bin", "gem.mjs");

  const alreadyHasCli = await isRunnableFile(targetCliPath, platform);
  const alreadyHasGithubPkg = await isRunnableFile(shareEntry, platform);
  if (alreadyHasCli && alreadyHasGithubPkg) {
    return { installedPath: targetCliPath, autoInstalled: false };
  }

  // Prefer installing the standalone MIT `gem` package from https://github.com/iolmoapp/gem.
  const installedFromGithub = await installGemFromGithub(platform, home).catch(() => false);
  if (installedFromGithub && (await isRunnableFile(targetCliPath, platform))) {
    return { installedPath: targetCliPath, autoInstalled: true };
  }

  // Offline fallback: install bundled launcher talking to Antigravitly's embedded Gem gateway.
  const gatewayUrlPath = join(dataRoot, "gateway", "gateway_config.json");
  const apiKeyPath = join(dataRoot, "gateway", "api-key");
  const binDataDir = join(dataRoot, "bin");
  const jsPath = join(binDataDir, "gem-cli.mjs");
  await mkdir(binDataDir, { recursive: true, mode: 0o755 }).catch(() => {});
  await writeFile(jsPath, buildGemCliSource(gatewayUrlPath, apiKeyPath), { encoding: "utf8", mode: 0o755 });

  if (platform === "win32") {
    const cmdPath = join(binDir, "gem.cmd");
    const wrapper = [
      "@echo off",
      "rem antigravitly-gem-cli",
      `where node >nul 2>nul && (node "${jsPath}" %* & exit /b %errorlevel%)`,
      `set ELECTRON_RUN_AS_NODE=1`,
      `"${process.execPath}" "${jsPath}" %*`,
      "",
    ].join("\r\n");
    await writeFile(cmdPath, wrapper, "utf8");
    return { installedPath: cmdPath, autoInstalled: true };
  }

  const cliPath = join(binDir, "gem");
  const alreadyExists = await isRunnableFile(cliPath, platform);
  const quoteSh = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const wrapper = [
    "#!/bin/sh",
    `# antigravitly-gem-cli v${GEM_VERSION} (MIT)`,
    "if command -v node >/dev/null 2>&1; then",
    `  exec node ${quoteSh(jsPath)} "$@"`,
    "fi",
    `exec env ELECTRON_RUN_AS_NODE=1 ${quoteSh(process.execPath)} ${quoteSh(jsPath)} "$@"`,
    "",
  ].join("\n");

  if (!alreadyExists) {
    await writeFile(cliPath, wrapper, { encoding: "utf8", mode: 0o755 });
    await chmod(cliPath, 0o755).catch(() => {});
    return { installedPath: cliPath, autoInstalled: true };
  }

  try {
    const existing = await readFile(cliPath, "utf8");
    if (existing.includes("antigravitly-gem-cli") && existing !== wrapper) {
      await writeFile(cliPath, wrapper, { encoding: "utf8", mode: 0o755 });
      await chmod(cliPath, 0o755).catch(() => {});
    }
  } catch {
    // Keep existing binary untouched if unreadable.
  }

  return { installedPath: cliPath, autoInstalled: false };
}

function buildGemCliSource(gatewayConfigPath: string, apiKeyPath: string): string {
  return `// antigravitly-gem-cli v${GEM_VERSION} (MIT)
// Fast CLI frontend talking to Antigravitly's embedded Gem gateway.
import { readFileSync } from "node:fs";
import http from "node:http";

const VERSION = ${JSON.stringify(GEM_VERSION)};
const CFG_PATH = ${JSON.stringify(gatewayConfigPath)};
const KEY_PATH = ${JSON.stringify(apiKeyPath)};
const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  console.log(\`gem \${VERSION} (embedded native TypeScript runtime)\`);
  process.exit(0);
}

if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
  console.log(\`gem \${VERSION} — Fast Gemini Web CLI & Gateway\\n\\nUsage:\\n  gem --version\\n  gem status\\n  gem models\\n  gem chat [-m <model>] [-e <low|medium|high>] <prompt>\`);
  process.exit(0);
}

function loadGatewayTarget() {
  let port = 18081;
  try {
    const cfg = JSON.parse(readFileSync(CFG_PATH, "utf8"));
    if (typeof cfg.port === "number" && cfg.port > 0) port = cfg.port;
  } catch {}
  let apiKey = "";
  try {
    apiKey = readFileSync(KEY_PATH, "utf8").trim();
  } catch {}
  return { port, apiKey };
}

function requestJson(port, path, method, apiKey, bodyObj) {
  return new Promise((resolve, reject) => {
    const body = bodyObj ? JSON.stringify(bodyObj) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(apiKey ? { Authorization: \`Bearer \${apiKey}\` } : {}),
          ...(body ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const { port, apiKey } = loadGatewayTarget();
const cmd = args[0];

if (cmd === "status") {
  const res = await requestJson(port, "/health", "GET", apiKey);
  console.log(res.body);
  process.exit(res.status === 200 ? 0 : 1);
}

if (cmd === "models") {
  const res = await requestJson(port, "/v1/models", "GET", apiKey);
  console.log(res.body);
  process.exit(res.status === 200 ? 0 : 1);
}

if (cmd === "chat") {
  let model = "gemini-neon";
  let effort = "high";
  const promptParts = [];
  for (let i = 1; i < args.length; i++) {
    if ((args[i] === "-m" || args[i] === "--model") && args[i + 1]) {
      model = args[++i];
    } else if ((args[i] === "-e" || args[i] === "--effort") && args[i + 1]) {
      effort = args[++i];
    } else {
      promptParts.push(args[i]);
    }
  }
  const prompt = promptParts.join(" ").trim();
  if (!prompt) {
    console.error("Usage: gem chat [-m model] [-e effort] <prompt>");
    process.exit(2);
  }
  const res = await requestJson(port, "/v1/chat/completions", "POST", apiKey, {
    model,
    reasoning_effort: effort,
    stream: false,
    messages: [{ role: "user", content: prompt }],
  });
  if (res.status !== 200) {
    console.error(res.body);
    process.exit(1);
  }
  const parsed = JSON.parse(res.body);
  console.log(parsed.choices?.[0]?.message?.content ?? "");
  process.exit(0);
}

console.error(\`Unknown gem subcommand: \${cmd}\`);
process.exit(2);
`;
}

/**
 * Strictly read-only probe of an installed `gem` CLI binary's actual version (`gem --version`),
 * so Settings always reflects the real installed CLI version after `gem update` or Update All.
 */
async function readInstalledGemVersion(binaryPath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawnProcess(binaryPath, ["--version"], {
      cwd: homedir(),
      env: { ...process.env, NO_COLOR: "1" },
      stdio: "pipe",
    });
    let out = "";
    let settled = false;
    const timer = setTimeout(() => {
      void terminateProcess(child).catch(() => {});
    }, 4_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (out.length < 4096) out += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (out.length < 4096) out += chunk;
    });
    child.on("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      const line = out
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (!line) {
        resolve(null);
        return;
      }
      const semver = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(line);
      resolve(semver ? `gem ${semver[1]}` : line.slice(0, 60));
    });
    child.stdin.on("error", () => {});
    child.stdin.end();
  });
}

/**
 * Read-only health check for the embedded Gem runtime and optional standalone `gem` CLI.
 * Never downloads, writes, or runs installers on the daemon host.
 */
export async function checkGemHealth(
  _dataRoot: string,
  customBinaryPath?: string,
  envOptions?: Omit<GemDiscoveryEnv, "customBinaryPath">,
): Promise<GemHealth> {
  const platform = normalizeHostPlatform(envOptions?.platform ?? process.platform);
  const persistentBin = await resolvePersistentChromiumBinary(
    null,
    envOptions
      ? { platform: envOptions.platform, homeDir: envOptions.homeDir, env: envOptions.env }
      : undefined,
  ).catch(() => null);
  try {
    const resolved = await resolveGemBinary(customBinaryPath, envOptions);
    const liveVersion =
      resolved && (!envOptions?.platform || envOptions.platform === process.platform)
        ? await readInstalledGemVersion(resolved.path).catch(() => null)
        : null;
    return {
      available: true,
      embedded: true,
      cliInstalled: Boolean(resolved),
      version: liveVersion ?? `gem ${GEM_VERSION} (native)`,
      resolvedPath: resolved?.path ?? null,
      source: resolved?.source ?? "embedded",
      platform,
      autoInstalled: false,
      persistentLoginSupported: Boolean(persistentBin),
      persistentBrowserName: persistentBin?.browserName ?? null,
      error: null,
    };
  } catch (error) {
    return {
      available: true,
      embedded: true,
      cliInstalled: false,
      version: `gem ${GEM_VERSION} (native)`,
      resolvedPath: null,
      source: "embedded",
      platform,
      autoInstalled: false,
      persistentLoginSupported: Boolean(persistentBin),
      persistentBrowserName: persistentBin?.browserName ?? null,
      error: error instanceof Error ? error.message : null,
    };
  }
}
