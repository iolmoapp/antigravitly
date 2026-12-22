import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix, win32 } from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { PiHealth } from "../shared/contracts";

const PI_INSTALL_SH_URL = "https://pi.dev/install.sh";
const PI_INSTALL_PS1_URL = "https://pi.dev/install.ps1";
const PI_NPM_PACKAGE = "@earendil-works/pi-coding-agent";

let piInstallInFlight: Promise<PiHealth> | null = null;
let piAutoInstalled = false;

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

export function getPiCandidatePaths(options: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
} = {}): string[] {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const candidates: string[] = [];
  const seen = new Set<string>();

  const push = (p: string) => {
    const trimmed = p.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  const piAgentDir = env.PI_CODING_AGENT_DIR?.trim() || joinForPlatform(platform, home, ".pi", "agent");

  if (platform === "win32") {
    const userProfile = env.USERPROFILE?.trim() || home;
    const appData = env.APPDATA?.trim() || joinForPlatform(platform, userProfile, "AppData", "Roaming");
    const dirs = [
      joinForPlatform(platform, userProfile, ".local", "bin"),
      joinForPlatform(platform, piAgentDir, "bin"),
      joinForPlatform(platform, appData, "npm"),
    ];
    for (const dir of dirs) {
      for (const name of ["pi.cmd", "pi.exe", "pi.bat"]) {
        push(joinForPlatform(platform, dir, name));
      }
    }
  } else {
    const dirs = [
      joinForPlatform(platform, home, ".local", "bin"),
      joinForPlatform(platform, piAgentDir, "bin"),
      ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
      "/usr/local/bin",
      joinForPlatform(platform, home, "bin"),
    ];
    for (const dir of dirs) {
      push(joinForPlatform(platform, dir, "pi"));
    }
  }

  const rawPath = env.PATH ?? env.Path ?? "";
  for (const rawDir of rawPath.split(platform === "win32" ? ";" : delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    if (platform === "win32") {
      for (const name of ["pi.cmd", "pi.exe", "pi.bat"]) {
        push(joinForPlatform(platform, dir, name));
      }
    } else {
      push(joinForPlatform(platform, dir, "pi"));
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

export async function resolvePiBinary(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}): Promise<string | null> {
  const platform = options?.platform ?? process.platform;
  for (const candidate of getPiCandidatePaths(options)) {
    if (await isRunnableFile(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

function runSubprocess(
  file: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawnProcess(file, args, {
      cwd: homedir(),
      env,
      stdio: "pipe",
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      void terminateProcess(child).catch(() => {});
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 16 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 16 * 1024) stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end();
  });
}

function buildPiInstallEnv(): NodeJS.ProcessEnv {
  const home = homedir();
  const extraDirs =
    process.platform === "win32"
      ? [join(home, ".local", "bin")]
      : [
          join(home, ".local", "bin"),
          join(home, ".pi", "agent", "bin"),
          ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
          "/usr/local/bin",
        ];
  const currentPath = process.env.PATH ?? "";
  return {
    ...process.env,
    PATH: [...extraDirs, currentPath].filter(Boolean).join(delimiter),
  };
}

export async function checkPiHealth(): Promise<PiHealth> {
  const bin = await resolvePiBinary();
  if (!bin) {
    return {
      available: false,
      version: null,
      resolvedPath: null,
      autoInstalled: false,
      installing: Boolean(piInstallInFlight),
      error: piInstallInFlight
        ? "Installing Pi coding agent (pi) automatically..."
        : "Pi coding agent (pi) is not installed yet.",
    };
  }

  const verRes = await runSubprocess(bin, ["--version"], 6_000, buildPiInstallEnv()).catch(() => ({
    ok: false,
    stdout: "",
    stderr: "",
  }));
  const version = verRes.ok ? verRes.stdout.trim().split(/\r?\n/)[0] || null : null;
  return {
    available: true,
    version,
    resolvedPath: bin,
    autoInstalled: piAutoInstalled,
    installing: false,
    error: null,
  };
}

/**
 * Auto-installs Pi (`@earendil-works/pi-coding-agent` via pi.dev/install.sh or install.ps1,
 * falling back to npm global install) when missing on the daemon host so the default Gemini
 * custom harness engine is ready out of the box.
 */
export async function ensurePiInstalled(): Promise<PiHealth> {
  const existing = await resolvePiBinary();
  if (existing) {
    return checkPiHealth();
  }
  if (piInstallInFlight) return piInstallInFlight;

  piInstallInFlight = (async () => {
    const env = buildPiInstallEnv();
    const cmd =
      process.platform === "win32"
        ? {
            file: "powershell.exe",
            args: [
              "-NoProfile",
              "-ExecutionPolicy",
              "Bypass",
              "-Command",
              `irm ${PI_INSTALL_PS1_URL} | iex`,
            ],
          }
        : {
            file: "/bin/sh",
            args: ["-c", `curl -fsSL ${PI_INSTALL_SH_URL} | sh`],
          };

    let res = await runSubprocess(cmd.file, cmd.args, 120_000, env);
    let installedBin = await resolvePiBinary();

    // Fallback to global npm install (without lifecycle scripts) if the installer script fails.
    if (!installedBin) {
      const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
      res = await runSubprocess(
        npmBin,
        ["install", "-g", "--ignore-scripts", PI_NPM_PACKAGE],
        120_000,
        env,
      );
      installedBin = await resolvePiBinary();
    }

    if (installedBin) {
      piAutoInstalled = true;
      return checkPiHealth();
    }

    return {
      available: false,
      version: null,
      resolvedPath: null,
      autoInstalled: false,
      installing: false,
      error: res.stderr.trim()
        ? `Automatic Pi CLI install failed: ${res.stderr.trim().slice(0, 220)}`
        : "Automatic Pi CLI install did not produce a pi binary. Check network access and retry.",
    };
  })().finally(() => {
    piInstallInFlight = null;
  });

  return piInstallInFlight;
}
