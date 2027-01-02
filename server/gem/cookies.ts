import { execFile } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { BrowserId } from "../../shared/contracts";
import { AntigravitlyError } from "../errors";

const execFileAsync = promisify(execFile);

export const GEM_CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const CORE_COOKIES = ["__Secure-1PSID", "__Secure-3PSID", "__Secure-1PSIDTS", "__Secure-1PSIDCC"] as const;

interface MacBrowserKeychainSpec {
  userDataDir: string;
  keychainEntries: Array<[service: string, account: string]>;
}

function getMacBrowserSpec(browser: string, home: string): MacBrowserKeychainSpec | null {
  const appSupport = join(home, "Library", "Application Support");
  switch (browser) {
    case "chrome":
      return {
        userDataDir: join(appSupport, "Google", "Chrome"),
        keychainEntries: [["Chrome Safe Storage", "Chrome"]],
      };
    case "canary":
      return {
        userDataDir: join(appSupport, "Google", "Chrome Canary"),
        keychainEntries: [["Chrome Safe Storage", "Chrome"]],
      };
    case "chromium":
      return {
        userDataDir: join(appSupport, "Chromium"),
        keychainEntries: [["Chromium Safe Storage", "Chromium"]],
      };
    case "brave":
      return {
        userDataDir: join(appSupport, "BraveSoftware", "Brave-Browser"),
        keychainEntries: [["Brave Safe Storage", "Brave"]],
      };
    case "edge":
      return {
        userDataDir: join(appSupport, "Microsoft Edge"),
        keychainEntries: [["Microsoft Edge Safe Storage", "Microsoft Edge"]],
      };
    case "arc":
      return {
        userDataDir: join(appSupport, "Arc", "User Data"),
        keychainEntries: [["Arc Safe Storage", "Arc"]],
      };
    case "vivaldi":
      return {
        userDataDir: join(appSupport, "Vivaldi"),
        keychainEntries: [["Vivaldi Safe Storage", "Vivaldi"]],
      };
    case "opera":
      return {
        userDataDir: join(appSupport, "com.operasoftware.Opera"),
        keychainEntries: [["Opera Safe Storage", "Opera"]],
      };
    case "comet":
      return {
        userDataDir: join(appSupport, "Comet"),
        keychainEntries: [
          ["Comet Safe Storage", "Comet"],
          ["Chrome Safe Storage", "Chrome"],
        ],
      };
    default:
      return null;
  }
}

function getLinuxBrowserUserDataDir(browser: string, home: string): string | null {
  const cfg = process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  switch (browser) {
    case "chrome":
      return join(cfg, "google-chrome");
    case "chromium":
      return join(cfg, "chromium");
    case "brave":
      return join(cfg, "BraveSoftware", "Brave-Browser");
    case "edge":
      return join(cfg, "microsoft-edge");
    case "vivaldi":
      return join(cfg, "vivaldi");
    case "opera":
      return join(cfg, "opera");
    default:
      return null;
  }
}

// Cache derived AES-128 keys per browser in memory so repeated WAL cookie refreshes take <30ms
// without touching macOS Keychain again.
const derivedKeyCache = new Map<string, { v10?: Buffer; v11?: Buffer }>();

async function readMacKeychainPassword(service: string, account: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "security",
      ["find-generic-password", "-w", "-s", service, "-a", account],
      { timeout: 10_000 },
    );
    const trimmed = stdout.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

async function readLinuxSecretToolPassword(app: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "secret-tool",
      ["lookup", "application", app],
      { timeout: 6_000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function getDerivedChromiumKeys(browser: BrowserId): Promise<{ v10?: Buffer; v11?: Buffer }> {
  const cacheKey = `${process.platform}:${browser}`;
  const cached = derivedKeyCache.get(cacheKey);
  if (cached) return cached;

  const salt = Buffer.from("saltysalt", "utf8");
  if (process.platform === "darwin") {
    const spec = getMacBrowserSpec(browser, homedir());
    if (!spec) return {};
    for (const [service, account] of spec.keychainEntries) {
      const pw = await readMacKeychainPassword(service, account);
      if (pw) {
        const keys = { v10: pbkdf2Sync(pw, salt, 1003, 16, "sha1") };
        derivedKeyCache.set(cacheKey, keys);
        return keys;
      }
    }
    return {};
  }

  if (process.platform === "linux") {
    const v10 = pbkdf2Sync("peanuts", salt, 1, 16, "sha1");
    const appName = browser === "brave" ? "brave" : browser === "edge" ? "microsoft-edge" : "chrome";
    const pw = await readLinuxSecretToolPassword(appName);
    const keys: { v10?: Buffer; v11?: Buffer } = {
      v10,
      ...(pw ? { v11: pbkdf2Sync(pw, salt, 1, 16, "sha1") } : {}),
    };
    derivedKeyCache.set(cacheKey, keys);
    return keys;
  }

  return {};
}

export function decryptChromiumCookieValue(
  encryptedValue: Uint8Array | Buffer,
  hostKey: string,
  keys: { v10?: Buffer; v11?: Buffer },
): string | null {
  const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue);
  if (buf.length < 4) return null;

  const prefix = buf.subarray(0, 3).toString("ascii");
  const key = prefix === "v11" ? keys.v11 ?? keys.v10 : prefix === "v10" ? keys.v10 : undefined;
  if (!key) return null;

  try {
    const iv = Buffer.alloc(16, 0x20);
    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    const plain = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
    // Chromium cookie DB v24+ (Chrome 130+) prepends SHA-256(host_key) (32 bytes) before the value.
    let valueBuf = plain;
    if (plain.length > 32) {
      const expectedHash = createHash("sha256").update(hostKey, "utf8").digest();
      if (plain.subarray(0, 32).equals(expectedHash)) {
        valueBuf = plain.subarray(32);
      } else {
        // Fallback if host_key casing differed: detect non-printable leading 32-byte digest.
        const headNonAscii = plain.subarray(0, 32).some((b) => b < 0x20 || b > 0x7e);
        const tailAscii = plain.subarray(32).every((b) => b >= 0x20 && b <= 0x7e);
        if (headNonAscii && tailAscii) {
          valueBuf = plain.subarray(32);
        }
      }
    }
    const decoded = valueBuf.toString("utf8").trim();
    if (!decoded || /[\r\n\0]/.test(decoded)) return null;
    return decoded;
  } catch {
    return null;
  }
}

interface RawCookieRow {
  host_key: string;
  name: string;
  value: string;
  encrypted_value: Uint8Array;
}

async function queryCookieRowsSqlite(dbPath: string): Promise<RawCookieRow[]> {
  // Node 22.5+ bundles node:sqlite natively (zero native addons, <5ms query time).
  // Omit last_access_utc from SELECT: Chromium WebKit timestamps exceed Number.MAX_SAFE_INTEGER.
  const sqliteMod = (await import("node:sqlite" as string)) as {
    DatabaseSync: new (
      path: string,
      opts?: { readOnly?: boolean },
    ) => {
      prepare(sql: string): { all(): RawCookieRow[] };
      close(): void;
    };
  };
  const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(`
      SELECT host_key, name, value, encrypted_value
      FROM cookies
      WHERE host_key IN ('.google.com', 'google.com', 'gemini.google.com', '.gemini.google.com')
      ORDER BY
        CASE
          WHEN host_key = 'gemini.google.com' THEN 0
          WHEN host_key = '.gemini.google.com' THEN 1
          WHEN host_key = '.google.com' THEN 2
          ELSE 3
        END ASC,
        last_access_utc DESC
    `);
    return stmt.all();
  } finally {
    db.close();
  }
}

async function resolveCookiesDbInUserDataDir(
  userDataDir: string,
  profileDir: string,
): Promise<string | null> {
  const candidates = [
    join(userDataDir, profileDir, "Cookies"),
    join(userDataDir, profileDir, "Network", "Cookies"),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.R_OK);
      return candidate;
    } catch {
      // Try next candidate path.
    }
  }
  return null;
}

async function resolveBrowserCookiesDbPath(
  browser: BrowserId,
  profileDir: string,
): Promise<string | null> {
  const home = homedir();
  const userDataDir =
    process.platform === "darwin"
      ? getMacBrowserSpec(browser, home)?.userDataDir ?? null
      : process.platform === "linux"
        ? getLinuxBrowserUserDataDir(browser, home)
        : null;
  if (!userDataDir) return null;
  return resolveCookiesDbInUserDataDir(userDataDir, profileDir);
}

/**
 * Extracts Google session cookies from an arbitrary Chromium `--user-data-dir` (such as an
 * isolated persistent Gemini profile) on macOS/Linux without touching or locking the browser.
 */
export async function extractChromiumCookiesFromUserDataDir(
  browser: BrowserId,
  userDataDir: string,
  profileDir = "Default",
): Promise<{ cookie: string; health: CookieHealthSummary }> {
  if (process.platform === "win32") {
    throw new AntigravitlyError(
      "APP_BOUND_ENCRYPTION",
      "Direct SQLite cookie decryption is unavailable on Windows.",
    );
  }

  const dbPath = await resolveCookiesDbInUserDataDir(userDataDir, profileDir);
  if (!dbPath) {
    throw new AntigravitlyError(
      "BROWSER_PROFILE_MISMATCH",
      `Cookies database not found in profile "${profileDir}".`,
    );
  }

  const keys = await getDerivedChromiumKeys(browser);
  if (!keys.v10 && !keys.v11) {
    throw new AntigravitlyError(
      "BROWSER_COOKIE_BLOCKED",
      `Could not unlock ${browser}'s Safe Storage key from the OS keychain.`,
    );
  }

  const tempDir = await mkdtemp(join(tmpdir(), "gem-cookies-"));
  try {
    const tempDb = join(tempDir, "Cookies");
    await copyFile(dbPath, tempDb);
    await copyFile(`${dbPath}-wal`, `${tempDb}-wal`).catch(() => {});
    await copyFile(`${dbPath}-shm`, `${tempDb}-shm`).catch(() => {});

    const rows = await queryCookieRowsSqlite(tempDb);
    const jar = new Map<string, string>();
    for (const row of rows) {
      if (!row.name || jar.has(row.name)) continue;
      let val = typeof row.value === "string" && row.value.trim() ? row.value.trim() : "";
      if (!val && row.encrypted_value && row.encrypted_value.length > 0) {
        val = decryptChromiumCookieValue(row.encrypted_value, row.host_key, keys) ?? "";
      }
      if (val && !/[\r\n\0]/.test(val)) {
        jar.set(row.name, val);
      }
    }

    const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const health = checkCookieHealth(cookie);
    if (!cookie || !health.signingOk) {
      throw new AntigravitlyError(
        "NO_SIGNED_IN_ACCOUNTS",
        "No active Google session cookies were found in this profile yet.",
      );
    }

    return { cookie, health };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface CookieHealthSummary {
  totalKeys: number;
  coreOk: boolean;
  missingCore: string[];
  signingOk: boolean;
}

export function parseCookieHeader(cookieHeader: string): Map<string, string> {
  const jar = new Map<string, string>();
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name && val) jar.set(name, val);
  }
  return jar;
}

export function checkCookieHealth(cookieHeader: string): CookieHealthSummary {
  const jar = parseCookieHeader(cookieHeader);
  const missingCore = CORE_COOKIES.filter((k) => !jar.has(k));
  const signingOk = Boolean(
    jar.get("SAPISID") || jar.get("__Secure-3PAPISID") || jar.get("__Secure-1PAPISID"),
  );
  return {
    totalKeys: jar.size,
    coreOk: missingCore.length === 0,
    missingCore,
    signingOk,
  };
}

/**
 * Extracts Google session cookies directly from a local Chromium browser profile's
 * SQLite DB + WAL without locking the running browser, in ~30ms after Keychain warmup.
 */
export async function extractChromiumGoogleCookies(
  browser: BrowserId,
  profileDir: string,
): Promise<{ cookie: string; health: CookieHealthSummary }> {
  if (process.platform === "win32") {
    throw new AntigravitlyError(
      "APP_BOUND_ENCRYPTION",
      "Automatic browser cookie extraction is blocked on Windows (Chrome v127+ App-Bound Encryption). Use Import via Copy as cURL instead.",
    );
  }

  const dbPath = await resolveBrowserCookiesDbPath(browser, profileDir);
  if (!dbPath) {
    throw new AntigravitlyError(
      "BROWSER_PROFILE_MISMATCH",
      `Could not locate the Cookies database for ${browser} profile "${profileDir}". Confirm you are signed in to gemini.google.com in this profile, or use Import via Copy as cURL.`,
    );
  }

  const keys = await getDerivedChromiumKeys(browser);
  if (!keys.v10 && !keys.v11) {
    throw new AntigravitlyError(
      "BROWSER_COOKIE_BLOCKED",
      `Could not unlock ${browser}'s Safe Storage key from the OS keychain. Allow Keychain access or use Import via Copy as cURL.`,
    );
  }

  // Copy Cookies + -wal + -shm to a private temp directory so we capture fresh WAL-rotated
  // __Secure-1PSIDTS tokens without ever blocking a running browser.
  const tempDir = await mkdtemp(join(tmpdir(), "gem-cookies-"));
  try {
    const tempDb = join(tempDir, "Cookies");
    await copyFile(dbPath, tempDb);
    await copyFile(`${dbPath}-wal`, `${tempDb}-wal`).catch(() => {});
    await copyFile(`${dbPath}-shm`, `${tempDb}-shm`).catch(() => {});

    const rows = await queryCookieRowsSqlite(tempDb);
    const jar = new Map<string, string>();
    for (const row of rows) {
      if (!row.name || jar.has(row.name)) continue;
      let val = typeof row.value === "string" && row.value.trim() ? row.value.trim() : "";
      if (!val && row.encrypted_value && row.encrypted_value.length > 0) {
        val = decryptChromiumCookieValue(row.encrypted_value, row.host_key, keys) ?? "";
      }
      if (val && !/[\r\n\0]/.test(val)) {
        jar.set(row.name, val);
      }
    }

    const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const health = checkCookieHealth(cookie);
    if (!cookie || !health.signingOk) {
      throw new AntigravitlyError(
        "NO_SIGNED_IN_ACCOUNTS",
        `No active Google session cookies were found in ${browser} profile "${profileDir}". Sign in at gemini.google.com in this profile and scan again.`,
      );
    }

    return { cookie, health };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
