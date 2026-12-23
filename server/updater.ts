import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, posix, win32 } from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  CliToolHealth,
  ToolUpdateResult,
  UpdatableToolId,
} from "../shared/contracts";
import { resolveAgyBinary } from "./antigravity";
import { resolveGemBinary } from "./gem";
import { resolvePiBinary } from "./pi";

export interface CliDiscoveryEnv {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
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

export function getCliCandidatePaths(
  binaryName: "opencode" | "codex",
  options: CliDiscoveryEnv = {},
): string[] {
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

  const names =
    platform === "win32"
      ? [`${binaryName}.exe`, `${binaryName}.cmd`, `${binaryName}.bat`]
      : [binaryName];

  const dirs =
    platform === "win32"
      ? [
          joinForPlatform(platform, env.USERPROFILE?.trim() || home, ".local", "bin"),
          joinForPlatform(platform, env.USERPROFILE?.trim() || home, ".opencode", "bin"),
          joinForPlatform(
            platform,
            env.APPDATA?.trim() || joinForPlatform(platform, home, "AppData", "Roaming"),
            "npm",
          ),
        ]
      : [
          joinForPlatform(platform, home, ".local", "bin"),
          joinForPlatform(platform, home, ".opencode", "bin"),
          ...(platform === "darwin" ? ["/opt/homebrew/bin"] : []),
          "/usr/local/bin",
          joinForPlatform(platform, home, "bin"),
        ];

  const rawPath = env.PATH ?? env.Path ?? "";
  for (const rawDir of rawPath.split(platform === "win32" ? ";" : delimiter)) {
    const clean = rawDir.trim().replace(/^"|"$/g, "");
    if (clean) dirs.push(clean);
  }

  for (const dir of dirs) {
    for (const name of names) {
      push(joinForPlatform(platform, dir, name));
    }
  }
  return candidates;
}

export async function resolveHarnessCliBinary(
  binaryName: "opencode" | "codex",
  options?: CliDiscoveryEnv,
): Promise<string | null> {
  const platform = options?.platform ?? process.platform;
  for (const candidate of getCliCandidatePaths(binaryName, options)) {
    if (await isRunnableFile(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

function buildToolEnv(): NodeJS.ProcessEnv {
  const home = homedir();
  const extraDirs =
    process.platform === "win32"
      ? [join(home, ".local", "bin"), join(home, ".opencode", "bin")]
      : [
          join(home, ".local", "bin"),
          join(home, ".opencode", "bin"),
          join(home, ".pi", "agent", "bin"),
          ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
          "/usr/local/bin",
        ];
  const currentPath = process.env.PATH ?? "";
  return {
    ...process.env,
    NO_COLOR: "1",
    CI: "1",
    PATH: [...extraDirs, currentPath].filter(Boolean).join(delimiter),
  };
}

function runCliCommand(
  binaryPath: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawnProcess(binaryPath, args, {
      cwd: homedir(),
      env: buildToolEnv(),
      stdio: "pipe",
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcess(child).catch(() => {});
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 32 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 32 * 1024) stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, exitCode: 1, stdout, stderr: err.message, timedOut });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, exitCode: code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end();
  });
}

function parseFirstLineVersion(stdout: string, stderr = ""): string | null {
  const combined = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!combined) return null;
  const gemMatch = /^gem\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/i.exec(combined);
  if (gemMatch?.[1]) return gemMatch[1];
  return combined.slice(0, 80);
}

/**
 * Strictly read-only version probe for installed harness CLIs (`opencode`, `codex`).
 */
export async function checkHarnessCliHealth(
  binaryName: "opencode" | "codex",
  options?: CliDiscoveryEnv,
): Promise<CliToolHealth> {
  const bin = await resolveHarnessCliBinary(binaryName, options);
  if (!bin) {
    return { available: false, version: null, resolvedPath: null };
  }
  const ver = await runCliCommand(bin, ["--version"], 5_000).catch(() => ({
    ok: false,
    exitCode: 1,
    stdout: "",
    stderr: "",
    timedOut: false,
  }));
  return {
    available: true,
    version: ver.ok ? parseFirstLineVersion(ver.stdout, ver.stderr) : null,
    resolvedPath: bin,
  };
}

interface UpdateToolSpec {
  label: string;
  commandLabel: string;
  updateArgs: string[];
  versionArgs: string[];
  resolveBin: (customGemBinaryPath?: string) => Promise<string | null>;
}

const UPDATE_SPECS: Record<UpdatableToolId, UpdateToolSpec> = {
  agy: {
    label: "Antigravity (agy)",
    commandLabel: "agy update",
    updateArgs: ["update"],
    versionArgs: ["--no-server", "--version"],
    resolveBin: () => resolveAgyBinary(),
  },
  gem: {
    label: "Gem CLI (gem)",
    commandLabel: "gem update",
    updateArgs: ["update"],
    versionArgs: ["--version"],
    resolveBin: async (customPath) => {
      const resolved = await resolveGemBinary(customPath).catch(() => null);
      return resolved?.path ?? null;
    },
  },
  pi: {
    label: "Pi (pi)",
    commandLabel: "pi update",
    updateArgs: ["update"],
    versionArgs: ["--version"],
    resolveBin: () => resolvePiBinary(),
  },
  opencode: {
    label: "OpenCode (opencode)",
    commandLabel: "opencode upgrade",
    updateArgs: ["upgrade"],
    versionArgs: ["--version"],
    resolveBin: () => resolveHarnessCliBinary("opencode"),
  },
  codex: {
    label: "Codex (codex)",
    commandLabel: "codex update",
    updateArgs: ["update"],
    versionArgs: ["--version"],
    resolveBin: () => resolveHarnessCliBinary("codex"),
  },
};

export interface ToolUpdaterDeps {
  resolveBin?: (tool: UpdatableToolId, customGemBinaryPath?: string) => Promise<string | null>;
  runCommand?: typeof runCliCommand;
}

/**
 * Updates already-installed CLIs (`agy`, `gem`, `pi`, `opencode`, `codex`) using each tool's
 * own built-in updater command. Never downloads or installs missing/uninstalled CLIs.
 */
export async function updateInstalledCliTools(
  tools: readonly UpdatableToolId[],
  options: { customGemBinaryPath?: string; deps?: ToolUpdaterDeps } = {},
): Promise<ToolUpdateResult[]> {
  const uniqueTools = [...new Set(tools)];
  const runCmd = options.deps?.runCommand ?? runCliCommand;

  return Promise.all(
    uniqueTools.map(async (tool): Promise<ToolUpdateResult> => {
      const spec = UPDATE_SPECS[tool];
      const bin = options.deps?.resolveBin
        ? await options.deps.resolveBin(tool, options.customGemBinaryPath)
        : await spec.resolveBin(options.customGemBinaryPath);

      if (!bin) {
        return {
          tool,
          label: spec.label,
          command: spec.commandLabel,
          status: "not_installed",
          previousVersion: null,
          currentVersion: null,
          message: `${spec.label} is not installed (left uninstalled).`,
        };
      }

      const beforeRes = await runCmd(bin, spec.versionArgs, 6_000).catch(() => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
      }));
      const previousVersion = beforeRes.ok ? parseFirstLineVersion(beforeRes.stdout, beforeRes.stderr) : null;

      const updateRes = await runCmd(bin, spec.updateArgs, 120_000).catch((err: unknown) => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      }));

      const afterRes = await runCmd(bin, spec.versionArgs, 6_000).catch(() => ({
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
      }));
      const currentVersion = afterRes.ok
        ? parseFirstLineVersion(afterRes.stdout, afterRes.stderr)
        : previousVersion;

      if (!updateRes.ok) {
        const rawErr =
          (updateRes.stderr || updateRes.stdout).trim().split(/\r?\n/).find(Boolean) ??
          (updateRes.timedOut ? "Timed out while updating." : `Exited with code ${updateRes.exitCode ?? 1}.`);
        return {
          tool,
          label: spec.label,
          command: spec.commandLabel,
          status: "failed",
          previousVersion,
          currentVersion,
          message: rawErr.slice(0, 220),
        };
      }

      const combinedOut = `${updateRes.stdout}\n${updateRes.stderr}`.toLowerCase();
      const versionChanged = Boolean(
        previousVersion && currentVersion && previousVersion !== currentVersion,
      );
      const saysUpToDate =
        !versionChanged &&
        /already (?:at )?(?:the )?latest|already up to date|up to date|no update|nothing to update/i.test(
          combinedOut,
        );

      if (versionChanged) {
        return {
          tool,
          label: spec.label,
          command: spec.commandLabel,
          status: "updated",
          previousVersion,
          currentVersion,
          message: `Updated ${previousVersion} -> ${currentVersion}`,
        };
      }

      if (saysUpToDate || (previousVersion && currentVersion === previousVersion)) {
        return {
          tool,
          label: spec.label,
          command: spec.commandLabel,
          status: "up_to_date",
          previousVersion,
          currentVersion,
          message: currentVersion ? `Already up to date (${currentVersion})` : "Already up to date.",
        };
      }

      const summaryLine =
        `${updateRes.stdout}\n${updateRes.stderr}`
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean) ?? "Update completed.";

      return {
        tool,
        label: spec.label,
        command: spec.commandLabel,
        status: "updated",
        previousVersion,
        currentVersion,
        message: summaryLine.slice(0, 200),
      };
    }),
  );
}
