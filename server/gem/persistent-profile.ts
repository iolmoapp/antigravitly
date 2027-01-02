import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { BrowserId } from "../../shared/contracts";
import {
  getBrowserExecutableCandidates,
  type BrowserDiscoveryEnv,
} from "../browsers";
import { AntigravitlyError } from "../errors";
import { ensurePrivateDir } from "../settings";
import { checkCookieHealth, GEM_CHROME_UA } from "./cookies";

export interface PersistentChromiumBinary {
  browser: BrowserId;
  browserName: string;
  executablePath: string;
}

export interface CdpCookieEntry {
  name: string;
  value: string;
  domain: string;
  expires?: number;
}

export interface PersistentProfileRefreshResult {
  cookie: string;
  email: string;
  slot: string;
}

const BROWSER_DISPLAY_NAMES: Record<BrowserId, string> = {
  chrome: "Google Chrome",
  canary: "Google Chrome Canary",
  brave: "Brave",
  arc: "Arc",
  edge: "Microsoft Edge",
  chromium: "Chromium",
  vivaldi: "Vivaldi",
};

// Arc does not support standard Chromium --user-data-dir / --headless=new isolation cleanly.
const PERSISTENT_BROWSER_ORDER: Record<"darwin" | "linux" | "win32", readonly BrowserId[]> = {
  darwin: ["chrome", "canary", "brave", "edge", "chromium", "vivaldi"],
  linux: ["chrome", "chromium", "brave", "edge", "vivaldi"],
  win32: ["chrome", "edge", "brave", "canary", "chromium", "vivaldi"],
};

const INTERACTIVE_SIGNIN_URL_RE =
  /^https:\/\/(?:accounts|consent)\.google\.com\/(?:v3\/signin|ServiceLogin|AccountChooser|InteractiveLogin|signin\/v2|signin\/rejected|challenge|m)\b/i;

const PASSIVE_REFRESH_URL =
  "https://accounts.google.com/ServiceLogin?passive=true&continue=https%3A%2F%2Fgemini.google.com%2Fapp";

function buildPersistentLoginUrl(email?: string): string {
  const continueUrl = "https://gemini.google.com/app";
  const cleanEmail = (email ?? "").trim();
  if (!cleanEmail) {
    return `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(continueUrl)}`;
  }
  return `https://accounts.google.com/ServiceLogin?Email=${encodeURIComponent(cleanEmail)}&continue=${encodeURIComponent(continueUrl)}`;
}

/**
 * Resolves the first installed Chromium binary capable of running an isolated `--user-data-dir`
 * and `--headless=new` CDP refresh on this host.
 */
export async function resolvePersistentChromiumBinary(
  preferredBrowser?: BrowserId | null,
  envOpts?: BrowserDiscoveryEnv,
): Promise<PersistentChromiumBinary | null> {
  const opts: BrowserDiscoveryEnv = envOpts ?? {
    platform: process.platform,
    homeDir: homedir(),
    env: process.env,
  };
  if (opts.platform !== "darwin" && opts.platform !== "linux" && opts.platform !== "win32") {
    return null;
  }

  const order = PERSISTENT_BROWSER_ORDER[opts.platform];
  const candidatesOrder: BrowserId[] =
    preferredBrowser && order.includes(preferredBrowser)
      ? [preferredBrowser, ...order.filter((b) => b !== preferredBrowser)]
      : [...order];
  const accessMode = opts.platform === "win32" ? constants.F_OK : constants.X_OK;

  for (const browser of candidatesOrder) {
    const paths = getBrowserExecutableCandidates(browser, opts);
    for (const exePath of paths) {
      try {
        await access(exePath, accessMode);
        return {
          browser,
          browserName: BROWSER_DISPLAY_NAMES[browser],
          executablePath: exePath,
        };
      } catch {
        // Try next candidate executable.
      }
    }
  }
  return null;
}

function cookieDomainPriority(domain: string): number {
  const clean = domain.trim().toLowerCase();
  if (clean === "gemini.google.com") return 0;
  if (clean === ".gemini.google.com") return 1;
  if (clean === ".google.com") return 2;
  if (clean === "google.com") return 3;
  return 99;
}

/**
 * Converts CDP `Storage.getCookies` entries into a clean Google `Cookie:` header scoped strictly
 * to `gemini.google.com` and `.google.com`, preserving domain precedence and filtering expired items.
 */
export function buildCookieHeaderFromCdpCookies(
  cookies: readonly CdpCookieEntry[],
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const eligible = cookies
    .filter((c) => {
      if (!c || typeof c.name !== "string" || typeof c.value !== "string") return false;
      if (!c.name.trim() || !c.value.trim()) return false;
      if (/[\r\n\0]/.test(c.name) || /[\r\n\0]/.test(c.value)) return false;
      if (cookieDomainPriority(c.domain) >= 99) return false;
      if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) return false;
      return true;
    })
    .sort((a, b) => cookieDomainPriority(a.domain) - cookieDomainPriority(b.domain));

  const jar = new Map<string, string>();
  for (const c of eligible) {
    if (!jar.has(c.name)) {
      jar.set(c.name, c.value.trim());
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * Launches a genuine stock Chromium app window (zero automation or debugging flags so Google
 * never triggers "This browser or app may not be secure") bound to an isolated `--user-data-dir`.
 */
export async function launchPersistentLoginWindow(options: {
  executablePath: string;
  userDataDir: string;
  email?: string;
}): Promise<ChildProcess> {
  await ensurePrivateDir(options.userDataDir);
  const loginUrl = buildPersistentLoginUrl(options.email);
  const args = [
    `--user-data-dir=${options.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    `--app=${loginUrl}`,
  ];
  const child = spawn(options.executablePath, args, {
    stdio: "ignore",
    detached: false,
  });
  return child;
}

export async function terminateBrowserGracefully(
  child: ChildProcess,
  timeoutMs = 3000,
): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolveDone) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone();
    };
    child.once("close", done);
    child.once("exit", done);
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failures on already-exited process.
      }
      done();
    }, timeoutMs);
    try {
      child.kill("SIGTERM");
    } catch {
      done();
    }
  });
}

// Serialize headless refreshes per userDataDir so Chromium never hits a SingletonLock collision.
const refreshLocks = new Map<string, Promise<PersistentProfileRefreshResult>>();

interface CdpClient {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): void;
}

async function connectCdpWebSocket(wsUrl: string, signal?: AbortSignal): Promise<CdpClient> {
  const WsCtor = globalThis.WebSocket;
  if (typeof WsCtor !== "function") {
    throw new AntigravitlyError(
      "UPSTREAM_ERROR",
      "Node.js WebSocket support (>=22) is required for headless persistent Gemini refresh.",
    );
  }

  const ws = new WsCtor(wsUrl);
  const pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  let nextId = 1;
  let closed = false;

  const failAll = (reason: string) => {
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  };

  ws.addEventListener("message", (ev) => {
    let msg: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      msg = JSON.parse(String(ev.data)) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const req = pending.get(msg.id);
    if (!req) return;
    pending.delete(msg.id);
    clearTimeout(req.timer);
    if (msg.error) {
      req.reject(new Error(msg.error.message || "CDP command failed"));
    } else {
      req.resolve(msg.result ?? {});
    }
  });
  ws.addEventListener("close", () => failAll("CDP connection closed"));
  ws.addEventListener("error", () => failAll("CDP connection error"));

  await new Promise<void>((res, rej) => {
    if (signal?.aborted) {
      rej(new Error("Request aborted"));
      return;
    }
    const timer = setTimeout(() => rej(new Error("Timed out connecting to Chromium CDP")), 8000);
    const onAbort = () => {
      clearTimeout(timer);
      rej(new Error("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        res();
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        rej(new Error("Failed to open CDP WebSocket"));
      },
      { once: true },
    );
  });

  return {
    send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) {
      if (closed) {
        return Promise.reject(new Error("CDP connection already closed"));
      }
      const id = nextId++;
      return new Promise<T>((res, rej) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`CDP ${method} timed out`));
        }, 12_000);
        pending.set(id, {
          resolve: (val) => res(val as T),
          reject: rej,
          timer,
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      if (!closed) {
        closed = true;
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
      }
      failAll("CDP client closed");
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    if (signal?.aborted) {
      rej(new Error("Aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      rej(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      res();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function fetchLoopbackJson<T>(urlStr: string, signal?: AbortSignal): Promise<T> {
  return new Promise((res, rej) => {
    if (signal?.aborted) {
      rej(new Error("Request aborted"));
      return;
    }
    const req = http.get(urlStr, (resp) => {
      const chunks: Buffer[] = [];
      resp.on("data", (c: Buffer) => chunks.push(c));
      resp.on("end", () => {
        cleanup();
        try {
          res(JSON.parse(Buffer.concat(chunks).toString("utf8")) as T);
        } catch (err) {
          rej(err);
        }
      });
      resp.on("error", (err) => {
        cleanup();
        rej(err);
      });
    });
    const onAbort = () => req.destroy(new Error("Request aborted"));
    const timer = setTimeout(() => req.destroy(new Error("Timed out reading CDP target list")), 6000);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      cleanup();
      rej(err);
    });
  });
}

async function runHeadlessCdpRefresh(options: {
  executablePath: string;
  userDataDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<PersistentProfileRefreshResult> {
  await ensurePrivateDir(options.userDataDir);

  const args = [
    "--headless=new",
    `--user-data-dir=${options.userDataDir}`,
    "--remote-debugging-port=0",
    "--disable-blink-features=AutomationControlled",
    `--user-agent=${GEM_CHROME_UA}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-default-apps",
    "--disable-component-update",
    "--mute-audio",
    "about:blank",
  ];

  const child = spawn(options.executablePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let pageCdp: CdpClient | null = null;
  let browserCdp: CdpClient | null = null;

  const onParentAbort = () => {
    void terminateBrowserGracefully(child, 1500);
  };
  options.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const browserWsUrl = await new Promise<string>((res, rej) => {
      let stderrBuf = "";
      let settled = false;
      const done = (err?: Error, url?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rej(err);
        else res(url!);
      };
      const timer = setTimeout(
        () => done(new AntigravitlyError("TIMEOUT", "Headless browser timed out starting CDP.")),
        12_000,
      );
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBuf.length < 32_768) stderrBuf += chunk.toString("utf8");
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m?.[1]) done(undefined, m[1]);
      });
      child.once("error", (err) =>
        done(new AntigravitlyError("UPSTREAM_ERROR", `Could not launch browser: ${err.message}`)),
      );
      child.once("close", (code) => {
        if (!settled) {
          done(
            new AntigravitlyError(
              "UPSTREAM_ERROR",
              `Headless browser exited unexpectedly (code ${code ?? "null"}).`,
            ),
          );
        }
      });
    });

    const httpBase = browserWsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/.*$/, "");
    const targets = await fetchLoopbackJson<
      Array<{ type?: string; webSocketDebuggerUrl?: string }>
    >(`${httpBase}/json/list`, options.signal);
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new AntigravitlyError("UPSTREAM_ERROR", "Headless browser had no debuggable page target.");
    }

    pageCdp = await connectCdpWebSocket(pageTarget.webSocketDebuggerUrl, options.signal);
    await pageCdp.send("Page.enable");
    // Use Google's passive ServiceLogin redirect so accounts.google.com always evaluates the
    // profile's 400-day LSID + DBSC key and mints fresh __Secure-1PSIDTS before landing on /app.
    await pageCdp.send("Page.navigate", { url: PASSIVE_REFRESH_URL });

    const deadline = Date.now() + options.timeoutMs;
    let interactiveGateSince: number | null = null;
    let resolvedEmail = "";
    let resolvedSlot = "0";

    while (Date.now() < deadline) {
      await sleep(350, options.signal);
      let probe: {
        href?: string;
        readyState?: string;
        hasWizObj?: boolean;
        hasWiz?: boolean;
        email?: string;
        slot?: string;
      } = {};
      try {
        const evalRes = await pageCdp.send<{ result?: { value?: typeof probe } }>(
          "Runtime.evaluate",
          {
            expression: `(() => {
              const wiz = window.WIZ_global_data;
              const email = wiz && typeof wiz.oPEP7c === "string" ? wiz.oPEP7c.trim() : "";
              const slot = wiz && wiz.QrtxK !== undefined ? String(wiz.QrtxK) : "";
              return {
                href: String(location.href || ""),
                readyState: String(document.readyState || ""),
                hasWizObj: Boolean(wiz),
                hasWiz: Boolean(email && wiz && typeof wiz.SNlM0e === "string" && wiz.SNlM0e),
                email,
                slot
              };
            })()`,
            returnByValue: true,
          },
        );
        probe = evalRes.result?.value ?? {};
      } catch {
        // Page is mid-navigation (e.g., CheckCookie -> gemini.google.com/app); retry next tick.
        continue;
      }

      const href = probe.href ?? "";
      if (href.startsWith("https://gemini.google.com/") && probe.hasWiz && probe.email) {
        resolvedEmail = probe.email.toLowerCase();
        resolvedSlot = probe.slot && /^\d+$/.test(probe.slot) ? String(Number(probe.slot)) : "0";
        // Allow trailing Set-Cookie / RotateCookies responses to settle before snapshotting cookies.
        await sleep(350, options.signal);
        break;
      }

      const isSignedOutGeminiLanding =
        href.startsWith("https://gemini.google.com/") &&
        probe.readyState === "complete" &&
        probe.hasWizObj === true &&
        !probe.email;
      const isInteractiveAuthGate =
        INTERACTIVE_SIGNIN_URL_RE.test(href) && probe.readyState === "complete";

      if (isInteractiveAuthGate || isSignedOutGeminiLanding) {
        if (interactiveGateSince === null) {
          interactiveGateSince = Date.now();
        } else if (Date.now() - interactiveGateSince >= 2200) {
          throw new AntigravitlyError(
            "SESSION_EXPIRED",
            "Google requires interactive sign-in for this Gemini account. Click Connect Gemini to sign in again.",
          );
        }
      } else {
        interactiveGateSince = null;
      }
    }

    if (!resolvedEmail) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "Timed out refreshing persistent Gemini session. Click Connect Gemini to sign in again.",
      );
    }

    const cookieRes = await pageCdp.send<{ cookies?: CdpCookieEntry[] }>("Storage.getCookies");
    const cookie = buildCookieHeaderFromCdpCookies(cookieRes.cookies ?? []);
    if (!cookie || !checkCookieHealth(cookie).signingOk) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "Persistent Gemini profile did not return active Google signing cookies.",
      );
    }

    // Ask Chromium to close cleanly via CDP so updated Cookies WAL & DBSC keys flush to disk.
    browserCdp = await connectCdpWebSocket(browserWsUrl, options.signal).catch(() => null);
    if (browserCdp) {
      await browserCdp.send("Browser.close").catch(() => {});
    }

    return { cookie, email: resolvedEmail, slot: resolvedSlot };
  } finally {
    options.signal?.removeEventListener("abort", onParentAbort);
    pageCdp?.close();
    browserCdp?.close();
    await terminateBrowserGracefully(child, 2500);
  }
}

/**
 * Silently launches headless Chromium against an account's isolated `gemini-profile`, lets
 * Chromium complete Google's native CheckCookie / DBSC / RotateCookies refresh using the
 * profile's 400-day LSID + DBSC key, extracts decrypted cookies over CDP, and exits immediately.
 */
export async function refreshPersistentProfileCookies(options: {
  userDataDir: string;
  preferredBrowser?: BrowserId | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<PersistentProfileRefreshResult> {
  const key = resolve(options.userDataDir);
  const inFlight = refreshLocks.get(key);
  if (inFlight) return inFlight;

  const bin = await resolvePersistentChromiumBinary(options.preferredBrowser);
  if (!bin) {
    throw new AntigravitlyError(
      "BROWSER_COOKIE_BLOCKED",
      "No Chromium browser (Chrome, Brave, Edge, or Chromium) was found on this host to refresh the persistent Gemini session.",
    );
  }

  const job = runHeadlessCdpRefresh({
    executablePath: bin.executablePath,
    userDataDir: options.userDataDir,
    timeoutMs: options.timeoutMs ?? 20_000,
    signal: options.signal,
  }).finally(() => {
    if (refreshLocks.get(key) === job) {
      refreshLocks.delete(key);
    }
  });

  refreshLocks.set(key, job);
  return job;
}
