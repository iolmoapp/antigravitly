import { access, readdir, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import type {
  BrowserId,
  BrowserProfileInfo,
  DiscoveredBrowser,
  HostPlatform,
} from "../shared/contracts";

export interface BrowserSpec {
  id: BrowserId;
  name: string;
  /** Browser identifier accepted by gem's native cookie extractor when auto-extraction is supported. */
  gemBrowserArg: string | null;
  /** Candidate user-data directories for the target OS. */
  userDataDirs: string[];
}

export interface BrowserDiscoveryEnv {
  platform: NodeJS.Platform;
  homeDir: string;
  env: Record<string, string | undefined>;
}

const PROFILE_DIR_PATTERN = /^(?:Default|Profile \d+)$/;

export function normalizeHostPlatform(platform: NodeJS.Platform): HostPlatform {
  if (platform === "darwin" || platform === "linux" || platform === "win32") {
    return platform;
  }
  return "other";
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  if (platform === "win32") return win32.join(...parts);
  if (platform === "darwin" || platform === "linux") return posix.join(...parts);
  return join(...parts);
}

/**
 * Returns the platform-specific Chromium browser descriptors and standard user-data paths.
 * Pure function of platform/home/env for deterministic cross-platform unit testing.
 */
export function getBrowserSpecsForPlatform(
  options: BrowserDiscoveryEnv = {
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
  },
): BrowserSpec[] {
  const { platform, homeDir, env } = options;

  if (platform === "darwin") {
    const appSupport = joinForPlatform(platform, homeDir, "Library", "Application Support");
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        gemBrowserArg: "chrome",
        userDataDirs: [joinForPlatform(platform, appSupport, "Google", "Chrome")],
      },
      {
        id: "canary",
        name: "Google Chrome Canary",
        gemBrowserArg: "canary",
        userDataDirs: [joinForPlatform(platform, appSupport, "Google", "Chrome Canary")],
      },
      {
        id: "brave",
        name: "Brave",
        gemBrowserArg: "brave",
        userDataDirs: [joinForPlatform(platform, appSupport, "BraveSoftware", "Brave-Browser")],
      },
      {
        id: "arc",
        name: "Arc",
        gemBrowserArg: "arc",
        userDataDirs: [joinForPlatform(platform, appSupport, "Arc", "User Data")],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        gemBrowserArg: "edge",
        userDataDirs: [joinForPlatform(platform, appSupport, "Microsoft Edge")],
      },
      {
        id: "chromium",
        name: "Chromium",
        gemBrowserArg: "chromium",
        userDataDirs: [joinForPlatform(platform, appSupport, "Chromium")],
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        gemBrowserArg: "vivaldi",
        userDataDirs: [joinForPlatform(platform, appSupport, "Vivaldi")],
      },
    ];
  }

  if (platform === "linux") {
    const configRoot =
      (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()) ||
      joinForPlatform(platform, homeDir, ".config");
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        gemBrowserArg: "chrome",
        userDataDirs: [joinForPlatform(platform, configRoot, "google-chrome")],
      },
      {
        id: "chromium",
        name: "Chromium",
        gemBrowserArg: "chromium",
        userDataDirs: [joinForPlatform(platform, configRoot, "chromium")],
      },
      {
        id: "brave",
        name: "Brave",
        gemBrowserArg: "brave",
        userDataDirs: [joinForPlatform(platform, configRoot, "BraveSoftware", "Brave-Browser")],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        gemBrowserArg: "edge",
        userDataDirs: [joinForPlatform(platform, configRoot, "microsoft-edge")],
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        gemBrowserArg: "vivaldi",
        userDataDirs: [joinForPlatform(platform, configRoot, "vivaldi")],
      },
    ];
  }

  if (platform === "win32") {
    const localAppData =
      (env.LOCALAPPDATA && env.LOCALAPPDATA.trim()) ||
      joinForPlatform(platform, homeDir, "AppData", "Local");
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        gemBrowserArg: null,
        userDataDirs: [joinForPlatform(platform, localAppData, "Google", "Chrome", "User Data")],
      },
      {
        id: "canary",
        name: "Google Chrome Canary",
        gemBrowserArg: null,
        userDataDirs: [joinForPlatform(platform, localAppData, "Google", "Chrome SxS", "User Data")],
      },
      {
        id: "brave",
        name: "Brave",
        gemBrowserArg: null,
        userDataDirs: [
          joinForPlatform(platform, localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
        ],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        gemBrowserArg: null,
        userDataDirs: [joinForPlatform(platform, localAppData, "Microsoft", "Edge", "User Data")],
      },
      {
        id: "arc",
        name: "Arc",
        gemBrowserArg: null,
        userDataDirs: [
          joinForPlatform(
            platform,
            localAppData,
            "Packages",
            "TheBrowserCompany.Arc_ttt1ap7aakyb4",
            "LocalCache",
            "Local",
            "Arc",
            "User Data",
          ),
          joinForPlatform(platform, localAppData, "Arc", "User Data"),
        ],
      },
      {
        id: "chromium",
        name: "Chromium",
        gemBrowserArg: null,
        userDataDirs: [joinForPlatform(platform, localAppData, "Chromium", "User Data")],
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        gemBrowserArg: null,
        userDataDirs: [joinForPlatform(platform, localAppData, "Vivaldi", "User Data")],
      },
    ];
  }

  return [];
}

export interface LocalStateProfileMeta {
  name: string;
  hintEmail: string | null;
}

/**
 * Parses a Chromium `Local State` JSON document into a map of profile directory -> metadata.
 */
export function parseLocalStateProfiles(rawJson: string): Map<string, LocalStateProfileMeta> {
  const result = new Map<string, LocalStateProfileMeta>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object") return result;
  const profileSection = (parsed as Record<string, unknown>).profile;
  if (!profileSection || typeof profileSection !== "object") return result;
  const infoCache = (profileSection as Record<string, unknown>).info_cache;
  if (!infoCache || typeof infoCache !== "object") return result;

  for (const [dirName, value] of Object.entries(infoCache as Record<string, unknown>)) {
    if (!PROFILE_DIR_PATTERN.test(dirName)) continue;
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const friendlyName =
      pickNonEmptyString(entry.name) ??
      pickNonEmptyString(entry.shortcut_name) ??
      pickNonEmptyString(entry.gaia_name) ??
      dirName;
    const hintEmail = pickNonEmptyString(entry.user_name);
    result.set(dirName, { name: friendlyName, hintEmail });
  }
  return result;
}

export function formatProfileDisplayLabel(profileDir: string, profileName: string): string {
  const trimmedName = profileName.trim();
  if (!trimmedName || trimmedName.toLowerCase() === profileDir.toLowerCase()) {
    return profileDir;
  }
  return `${trimmedName} (${profileDir})`;
}

export function getAutoExtractSupport(
  spec: BrowserSpec,
  platform: NodeJS.Platform,
): { supported: boolean; reason: string | null } {
  if (platform === "win32") {
    return {
      supported: false,
      reason:
        "Windows Chromium browsers use App-Bound Encryption (v127+). Use Import via Copy as cURL to connect.",
    };
  }
  if (!spec.gemBrowserArg) {
    return {
      supported: false,
      reason: `${spec.name} is not supported for automatic cookie decryption by gem. Use Import via Copy as cURL to connect.`,
    };
  }
  if (platform !== "darwin" && platform !== "linux") {
    return {
      supported: false,
      reason:
        "Automatic cookie extraction is only supported on macOS and Linux. Use Import via Copy as cURL.",
    };
  }
  return { supported: true, reason: null };
}

export function resolveGemBrowserArg(
  browser: BrowserId,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const specs = getBrowserSpecsForPlatform({
    platform,
    homeDir: homedir(),
    env: process.env,
  });
  const spec = specs.find((entry) => entry.id === browser);
  if (!spec) return null;
  const support = getAutoExtractSupport(spec, platform);
  return support.supported ? spec.gemBrowserArg : null;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function hasCookieDatabase(profilePath: string): Promise<boolean> {
  return (
    (await pathExists(join(profilePath, "Network", "Cookies"))) ||
    (await pathExists(join(profilePath, "Cookies")))
  );
}

function compareProfileDirNames(a: string, b: string): number {
  if (a === "Default") return -1;
  if (b === "Default") return 1;
  const numA = Number(a.replace(/^Profile\s+/, ""));
  const numB = Number(b.replace(/^Profile\s+/, ""));
  if (Number.isFinite(numA) && Number.isFinite(numB)) return numA - numB;
  return a.localeCompare(b);
}

/**
 * Discovers installed Chromium browsers and their human-friendly profiles from `Local State`.
 * Never reads or decrypts browser cookies and never triggers macOS Keychain prompts.
 */
export async function discoverInstalledBrowsers(
  options: BrowserDiscoveryEnv = {
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
  },
): Promise<DiscoveredBrowser[]> {
  const specs = getBrowserSpecsForPlatform(options);
  const discovered: DiscoveredBrowser[] = [];

  for (const spec of specs) {
    let existingRoot: string | null = null;
    for (const candidateDir of spec.userDataDirs) {
      if (await pathExists(candidateDir)) {
        existingRoot = candidateDir;
        break;
      }
    }
    if (!existingRoot) continue;

    let entries: string[] = [];
    try {
      const dirents = await readdir(existingRoot, { withFileTypes: true });
      entries = dirents
        .filter((entry) => entry.isDirectory() && PROFILE_DIR_PATTERN.test(entry.name))
        .map((entry) => entry.name)
        .sort(compareProfileDirNames);
    } catch {
      continue;
    }

    const localStateRaw = await readFile(join(existingRoot, "Local State"), "utf8").catch(
      () => "",
    );
    const localStateMap = parseLocalStateProfiles(localStateRaw);
    const autoExtract = getAutoExtractSupport(spec, options.platform);

    const profiles: BrowserProfileInfo[] = [];
    for (const dirName of entries) {
      const profilePath = join(existingRoot, dirName);
      if (!(await hasCookieDatabase(profilePath))) continue;
      const meta = localStateMap.get(dirName);
      const profileName = meta?.name ?? dirName;
      profiles.push({
        browser: spec.id,
        browserName: spec.name,
        profileDir: dirName,
        profileName,
        displayLabel: formatProfileDisplayLabel(dirName, profileName),
        hintEmail: meta?.hintEmail ?? null,
        autoExtractSupported: autoExtract.supported,
        autoExtractReason: autoExtract.reason,
      });
    }

    if (profiles.length > 0) {
      discovered.push({
        id: spec.id,
        name: spec.name,
        userDataDir: existingRoot,
        autoExtractSupported: autoExtract.supported,
        autoExtractReason: autoExtract.reason,
        profiles,
      });
    }
  }

  return discovered;
}

function pickNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
