import { createHash } from "node:crypto";
import https from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { z } from "zod";
import type { WebUsageSummary } from "../shared/contracts";
import { canonicalizeGoogleEmail, googleEmailsMatch } from "../shared/email";
import { AntigravitlyError } from "./errors";

const GEMINI_ORIGIN = "https://gemini.google.com";
export const GEM_DEFAULT_PA_HOST = "https://geminiweb-pa.clients6.google.com";
const GSTATIC_ASSETS_BASE = "https://www.gstatic.com/bg3/boq-bard-web/islands/assets/";
const CHROME_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

// Google's gemini.google.com/app responses routinely exceed undici's 16 KB header limit
// due to large CSP and Set-Cookie headers. Using node:https with a 256 KB cap avoids
// UND_ERR_HEADERS_OVERFLOW across macOS, Linux, and Windows with zero curl dependency.
const MAX_RESPONSE_HEADER_BYTES = 256 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;

const USAGE_WINDOWS = {
  GXU_FIVE_HOURLY: { kind: "fiveHours", label: "5-Hour Window" },
  GXU_WEEKLY: { kind: "weekly", label: "Weekly Window" },
} as const;

const USAGE_QUERY_VARIABLES = {
  includeUsageLimits: true,
  g1Request: {
    entrypoints: [
      "GEMINI_USAGE_SETTINGS_UPGRADE_BANNER",
      "GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD",
      "GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER",
    ],
  },
  workspaceRequest: {
    recommendationsForSurfaceRequests: [
      {
        recommendationSurface: {
          rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL",
          version: "1",
        },
        maxRecommendationCount: 1,
      },
    ],
  },
};

const emailSchema = z.email();

export interface NodeHttpsResponse {
  status: number;
  headers: {
    get(name: string): string | null;
    getSetCookie?(): string[];
  };
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: "manual" | "follow" | "error";
    signal?: AbortSignal;
  },
) => Promise<NodeHttpsResponse>;

export interface GeminiAccountPageInfo {
  page: string;
  email: string;
  reportedSlot: string | undefined;
  prefix: string;
  authuser: string;
  headers: Record<string, string>;
}

export interface ProbedSlotAccount {
  email: string;
  canonicalEmail: string;
  slot: string;
}

/**
 * Pure-Node HTTPS GET transport with generous header buffer (256 KB) and transparent
 * gzip/brotli/deflate decoding. Works identically on macOS, Linux, and Windows.
 */
export function nodeHttpsFetch(
  urlStr: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: "manual" | "follow" | "error";
    signal?: AbortSignal;
  },
): Promise<NodeHttpsResponse> {
  return new Promise((resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(new Error("Request aborted"));
      return;
    }

    const body = init?.body;
    const req = https.request(
      urlStr,
      {
        method: init?.method ?? "GET",
        headers: {
          "Accept-Encoding": "gzip, deflate, br",
          ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body, "utf8")) } : {}),
          ...(init?.headers ?? {}),
        },
        maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const rawHeaders = res.headers;
        const headerAccessor = {
          get(name: string): string | null {
            const val = rawHeaders[name.toLowerCase()];
            if (Array.isArray(val)) return val.join(", ");
            return typeof val === "string" ? val : null;
          },
          getSetCookie(): string[] {
            const val = rawHeaders["set-cookie"];
            if (Array.isArray(val)) return val;
            return typeof val === "string" ? [val] : [];
          },
        };

        // Do not read body on redirect responses; let caller inspect Location cleanly.
        if (status >= 300 && status < 400) {
          res.resume();
          cleanup();
          resolve({
            status,
            headers: headerAccessor,
            text: async () => "",
          });
          return;
        }

        const encoding = (headerAccessor.get("content-encoding") ?? "").toLowerCase().trim();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === "gzip") {
          stream = res.pipe(createGunzip());
        } else if (encoding === "br") {
          stream = res.pipe(createBrotliDecompress());
        } else if (encoding === "deflate") {
          stream = res.pipe(createInflate());
        }

        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        // Attach error handler to res as well; pipe() does not propagate source errors to zlib streams.
        if (stream !== res) {
          res.on("error", fail);
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        stream.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes <= MAX_RESPONSE_BODY_BYTES) {
            chunks.push(chunk);
          }
        });

        stream.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          const bodyText = Buffer.concat(chunks).toString("utf8");
          resolve({
            status,
            headers: headerAccessor,
            text: async () => bodyText,
          });
        });

        stream.on("error", fail);
      },
    );

    const onAbort = () => {
      req.destroy(new Error("Request aborted"));
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      cleanup();
      reject(err);
    });

    if (body !== undefined) {
      req.write(body, "utf8");
    }
    req.end();
  });
}

/**
 * Extracts an explicit Google authuser slot from a pasted cURL command, PowerShell snippet,
 * or URL (e.g. `https://gemini.google.com/u/2/app` or `?authuser=2`). Returns null if absent.
 */
export function extractAuthuserFromRawInput(raw: string): string | null {
  if (!raw.trim()) return null;
  const pathMatch = /https?:\/\/gemini\.google\.com\/u\/(\d+)(?:\/|[?#\s"'`]|$)/i.exec(raw);
  if (pathMatch) return String(Number(pathMatch[1]));
  const headerMatch = /x-goog-authuser\s*:\s*(\d+)/i.exec(raw);
  if (headerMatch) return String(Number(headerMatch[1]));
  const queryMatch = /[?&]authuser=(\d+)\b/i.exec(raw);
  if (queryMatch) return String(Number(queryMatch[1]));
  return null;
}

/**
 * Parses `window.WIZ_global_data` from Gemini Web HTML to extract account email (`oPEP7c`)
 * and Google's confirmed authuser slot index (`QrtxK`).
 */
export function parseWizGlobalData(html: string): {
  email: string;
  reportedSlot: string | undefined;
} {
  const wiz = /window\.WIZ_global_data\s*=\s*([\s\S]*?)<\/script>/i.exec(html)?.[1] ?? "";
  if (!wiz) return { email: "", reportedSlot: undefined };

  let email = "";
  const rawEmail = /"oPEP7c"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(wiz)?.[1];
  if (rawEmail) {
    try {
      const parsed: unknown = JSON.parse(rawEmail);
      if (typeof parsed === "string") email = parsed.trim();
    } catch {
      email = "";
    }
  }

  const reportedSlot = /"QrtxK"\s*:\s*"?(\d+)"?(?=\s*[,}])/.exec(wiz)?.[1];
  return { email, reportedSlot };
}

export interface WizSessionTokens {
  snlm0e: string;
  bl: string;
  fSid: string;
}

/**
 * Extracts `SNlM0e` (CSRF token), `cfb2h` (`bl`), and `FdrFJe` (`f.sid`) from
 * Gemini Web's `window.WIZ_global_data` script for `batchexecute` RPCs.
 */
export function parseWizSessionTokens(html: string): WizSessionTokens {
  const wiz = /window\.WIZ_global_data\s*=\s*([\s\S]*?)<\/script>/i.exec(html)?.[1] ?? "";
  if (!wiz) return { snlm0e: "", bl: "", fSid: "" };

  const readJsonStr = (key: string): string => {
    const raw = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(wiz)?.[1];
    if (!raw) return "";
    try {
      const parsed: unknown = JSON.parse(raw);
      return typeof parsed === "string" ? parsed.trim() : "";
    } catch {
      return "";
    }
  };

  const fSidRaw = /"FdrFJe"\s*:\s*"?(-?\d+)"?(?=\s*[,}])/.exec(wiz)?.[1] ?? "";
  return {
    snlm0e: readJsonStr("SNlM0e"),
    bl: readJsonStr("cfb2h"),
    fSid: fSidRaw || readJsonStr("FdrFJe"),
  };
}

export interface GeminiWebConversationEntry {
  id: string;
  title: string;
  pinned: boolean;
}

async function callGeminiBatchExecute(params: {
  rpcId: string;
  innerPayload: string;
  cookie: string;
  slot: string;
  snlm0e: string;
  bl?: string;
  fSid?: string;
  rpcPrefix?: string;
  sourcePath?: string;
  signal: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{ status: number; entries: unknown[][] }> {
  const fetchImpl = params.fetchImpl ?? nodeHttpsFetch;
  const authuser = String(Number(params.slot));
  const defaultPrefix = authuser === "0" ? "" : `/u/${authuser}`;
  const rawPrefix = (params.rpcPrefix ?? "").trim();
  const rpcPrefix = rawPrefix || `${defaultPrefix}/_/BardChatUi`;
  const reqid = String((Date.now() % 900_000) + 100_000);
  const sourcePath = params.sourcePath?.trim() || "/app";

  const query = new URLSearchParams({
    rpcids: params.rpcId,
    "source-path": sourcePath,
    hl: "en-US",
    _reqid: reqid,
    rt: "c",
  });
  if (params.bl?.trim()) query.set("bl", params.bl.trim());
  if (params.fSid?.trim()) query.set("f.sid", params.fSid.trim());

  const url = `${GEMINI_ORIGIN}${rpcPrefix}/data/batchexecute?${query.toString()}`;
  const fReq = JSON.stringify([[[params.rpcId, params.innerPayload, null, "generic"]]]);
  const form = new URLSearchParams({ "f.req": fReq });
  if (params.snlm0e.trim()) form.set("at", params.snlm0e.trim());

  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "User-Agent": CHROME_USER_AGENT,
      Cookie: validateHeaderValue(params.cookie),
      "X-Goog-AuthUser": authuser,
      Origin: GEMINI_ORIGIN,
      Referer: `${GEMINI_ORIGIN}${defaultPrefix}${sourcePath}`,
      "X-Same-Domain": "1",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: form.toString(),
    redirect: "manual",
    signal: params.signal,
  });

  if (res.status < 200 || res.status >= 300) {
    return { status: res.status, entries: [] };
  }

  const text = (await res.text()).replace(/^\s*\)\]\}'\s*/, "");
  const entries: unknown[][] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (Array.isArray(item) && item.length >= 3) {
            entries.push(item);
          }
        }
      }
    } catch {
      // Skip length-prefix or non-JSON framing lines.
    }
  }
  return { status: res.status, entries };
}

function collectMaziqcConversations(
  node: unknown,
  out: GeminiWebConversationEntry[],
  seen: Set<string>,
  depth = 0,
): void {
  if (depth > 10 || !Array.isArray(node)) return;
  if (
    node.length >= 2 &&
    typeof node[0] === "string" &&
    /^c_[0-9a-f]{8,}$/i.test(node[0].trim())
  ) {
    const id = node[0].trim();
    if (!seen.has(id)) {
      seen.add(id);
      const title = typeof node[1] === "string" ? node[1].trim() : "";
      const pinned = node.some((el) => el === true);
      out.push({ id, title, pinned });
    }
    return;
  }
  for (const child of node) {
    if (Array.isArray(child)) {
      collectMaziqcConversations(child, out, seen, depth + 1);
    }
  }
}

export async function listGeminiWebConversations(params: {
  cookie: string;
  slot: string;
  snlm0e: string;
  bl?: string;
  fSid?: string;
  rpcPrefix?: string;
  limit?: number;
  signal: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{ ok: boolean; conversations: GeminiWebConversationEntry[] }> {
  const limit = Math.max(1, Math.min(params.limit ?? 15, 50));
  const filterObj = [null, null, 1, null, null, null, null, null, null, 1];
  const innerPayload = JSON.stringify([limit, null, filterObj]);
  const res = await callGeminiBatchExecute({
    rpcId: "MaZiqc",
    innerPayload,
    cookie: params.cookie,
    slot: params.slot,
    snlm0e: params.snlm0e,
    bl: params.bl,
    fSid: params.fSid,
    rpcPrefix: params.rpcPrefix,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });

  if (res.status !== 200) return { ok: false, conversations: [] };

  const conversations: GeminiWebConversationEntry[] = [];
  const seen = new Set<string>();
  let sawValid = false;
  for (const entry of res.entries) {
    if (entry[0] === "wrb.fr" && entry[1] === "MaZiqc" && typeof entry[2] === "string") {
      sawValid = true;
      try {
        collectMaziqcConversations(JSON.parse(entry[2]), conversations, seen);
      } catch {
        // Ignore malformed inner JSON.
      }
    }
  }
  return { ok: sawValid, conversations };
}

/**
 * Deletes a Gemini Web conversation via the `GzXR5e` batchexecute RPC so automated
 * agentic requests do not clutter the user's Gemini app chat history.
 */
export async function deleteGeminiWebConversation(params: {
  conversationId: string;
  cookie: string;
  slot: string;
  snlm0e: string;
  bl?: string;
  fSid?: string;
  rpcPrefix?: string;
  sourcePath?: string;
  signal: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<boolean> {
  const cleanId = params.conversationId.trim();
  if (!/^c_[0-9a-f]{8,}$/i.test(cleanId)) return false;

  const res = await callGeminiBatchExecute({
    rpcId: "GzXR5e",
    innerPayload: JSON.stringify([cleanId]),
    cookie: params.cookie,
    slot: params.slot,
    snlm0e: params.snlm0e,
    bl: params.bl,
    fSid: params.fSid,
    rpcPrefix: params.rpcPrefix,
    sourcePath: params.sourcePath,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });

  if (res.status !== 200) return false;
  const hasError = res.entries.some((entry) => entry[0] === "er");
  const hasOk = res.entries.some((entry) => entry[0] === "wrb.fr" && entry[1] === "GzXR5e");
  return hasOk && !hasError;
}

/**
 * Merges `Set-Cookie` headers into an existing `Cookie` header string, preserving
 * untouched cookies while updating rotated values such as `__Secure-1PSIDTS`.
 */
export function mergeCookieHeader(
  existingCookie: string,
  setCookieHeaders: readonly string[],
): { cookie: string; changed: boolean } {
  const jar = new Map<string, string>();
  for (const part of existingCookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) jar.set(name, val);
  }

  let changed = false;
  for (const raw of setCookieHeaders) {
    const firstPair = raw.split(";")[0]?.trim() ?? "";
    const eq = firstPair.indexOf("=");
    if (eq <= 0) continue;
    const name = firstPair.slice(0, eq).trim();
    const val = firstPair.slice(eq + 1).trim();
    if (!name || !val) continue;
    if (jar.get(name) !== val) {
      jar.set(name, val);
      changed = true;
    }
  }

  const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  return { cookie, changed };
}

/**
 * Calls Google's `RotateCookies` endpoint to proactively refresh short-lived
 * `__Secure-1PSIDTS` / `__Secure-3PSIDTS` tokens before Google invalidates them.
 */
export async function rotateGoogleCookies(
  cookie: string,
  signal: AbortSignal,
  fetchImpl: FetchLike = nodeHttpsFetch,
): Promise<{ ok: boolean; cookie: string; changed: boolean; status: number }> {
  try {
    const res = await fetchImpl("https://accounts.google.com/RotateCookies", {
      method: "POST",
      headers: {
        "User-Agent": CHROME_USER_AGENT,
        Cookie: validateHeaderValue(cookie),
        "Content-Type": "application/json",
        Origin: "https://accounts.google.com",
        Referer: "https://accounts.google.com/",
      },
      body: '[000,"-000000000000000000"]',
      redirect: "manual",
      signal,
    });
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, cookie, changed: false, status: res.status };
    }
    const setCookies = res.headers.getSetCookie?.() ?? [];
    const merged = mergeCookieHeader(cookie, setCookies);
    return { ok: true, cookie: merged.cookie, changed: merged.changed, status: res.status };
  } catch {
    return { ok: false, cookie, changed: false, status: 0 };
  }
}

export function buildSapisidAuthorizationHeader(
  cookie: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const jar = new Map<string, string>();
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }

  const pairs: Array<[string, string | undefined]> = [
    ["SAPISIDHASH", jar.get("SAPISID") || jar.get("__Secure-3PAPISID")],
    ["SAPISID1PHASH", jar.get("__Secure-1PAPISID")],
    ["SAPISID3PHASH", jar.get("__Secure-3PAPISID")],
  ];

  return pairs
    .flatMap(([scheme, secret]) =>
      secret
        ? [
            `${scheme} ${nowSec}_${createHash("sha1")
              .update(`${nowSec} ${secret} ${GEMINI_ORIGIN}`)
              .digest("hex")}`,
          ]
        : [],
    )
    .join(" ");
}

function validateHeaderValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new AntigravitlyError(
      "INVALID_CURL_OR_COOKIE",
      "Session cookie contains invalid control characters. Reconnect or re-import cookies.",
    );
  }
  return value;
}

async function fetchGeminiText(
  url: URL,
  signal: AbortSignal,
  headers: Record<string, string> | undefined,
  options: { allowSameHostRedirects?: boolean; fetchImpl?: FetchLike } = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? nodeHttpsFetch;
  let currentUrl = url;

  for (let hop = 0; hop < 3; hop++) {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(currentUrl.href, {
        method: "GET",
        headers: {
          "User-Agent": CHROME_USER_AGENT,
          ...headers,
        },
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (signal.aborted) {
        throw new AntigravitlyError(
          "TIMEOUT",
          "The request to gemini.google.com timed out or was canceled.",
        );
      }
      throw new AntigravitlyError(
        "NETWORK_ERROR",
        "Could not reach gemini.google.com from the Paseo daemon host. Check your network connection or proxy settings.",
        { cause: error },
      );
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (options.allowSameHostRedirects && location) {
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.origin === GEMINI_ORIGIN && nextUrl.href !== currentUrl.href) {
          currentUrl = nextUrl;
          continue;
        }
      }
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "Google redirected the session to sign-in. Click Reconnect on this account card.",
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        `Gemini Web rejected this session (HTTP ${response.status}). Click Reconnect to refresh your sign-in.`,
      );
    }

    if (response.status === 429) {
      throw new AntigravitlyError(
        "RATE_LIMITED",
        "Gemini Web temporarily rate-limited quota checks (HTTP 429). Try refreshing in a few minutes.",
      );
    }

    if (response.status < 200 || response.status >= 300) {
      throw new AntigravitlyError(
        "USAGE_UNAVAILABLE",
        `Gemini Web returned an unexpected HTTP ${response.status} status.`,
      );
    }

    return await response.text();
  }

  throw new AntigravitlyError(
    "SESSION_EXPIRED",
    "Gemini Web returned too many redirects. Click Reconnect to refresh your session.",
  );
}

export async function readGeminiAccountPage(
  cookie: string,
  slot: string,
  signal: AbortSignal,
  fetchImpl?: FetchLike,
): Promise<GeminiAccountPageInfo> {
  const authuser = String(Number(slot));
  const prefix = authuser === "0" ? "" : `/u/${authuser}`;
  const headers: Record<string, string> = {
    Cookie: validateHeaderValue(cookie),
    "X-Goog-AuthUser": authuser,
  };
  const page = await fetchGeminiText(new URL(`${prefix}/app`, GEMINI_ORIGIN), signal, headers, {
    allowSameHostRedirects: true,
    fetchImpl,
  });
  const { email, reportedSlot } = parseWizGlobalData(page);
  return { page, email, reportedSlot, prefix, authuser, headers };
}

/**
 * Probes Google multi-account `authuser` slots (`0` through `maxSlots - 1`) without ever
 * silently falling back to `u/0`. Any slot whose confirmed `QrtxK` index does not match the
 * requested slot index is rejected.
 */
export async function probeSignedInSlots(
  cookie: string,
  signal: AbortSignal,
  options: { maxSlots?: number; fetchImpl?: FetchLike; preferredSlot?: string | null } = {},
): Promise<ProbedSlotAccount[]> {
  const maxSlots = Math.max(1, Math.min(options.maxSlots ?? 10, 15));
  const slotList = Array.from({ length: maxSlots }, (_, index) => String(index));
  if (
    options.preferredSlot &&
    /^\d{1,3}$/.test(options.preferredSlot) &&
    !slotList.includes(String(Number(options.preferredSlot)))
  ) {
    slotList.push(String(Number(options.preferredSlot)));
  }

  const found: ProbedSlotAccount[] = [];
  const seenCanonical = new Set<string>();

  const batchSize = 5;
  for (let offset = 0; offset < slotList.length; offset += batchSize) {
    const batch = slotList.slice(offset, offset + batchSize);
    const settled = await Promise.allSettled(
      batch.map(async (slot) => {
        const controller = new AbortController();
        const onParentAbort = () => controller.abort();
        signal.addEventListener("abort", onParentAbort, { once: true });
        if (signal.aborted) controller.abort();
        const timer = setTimeout(() => controller.abort(), 14_000);
        try {
          const info = await readGeminiAccountPage(
            cookie,
            slot,
            controller.signal,
            options.fetchImpl,
          );
          const parsedEmail = emailSchema.safeParse(info.email);
          if (!parsedEmail.success) return null;

          // Strictly reject silent fallbacks where /u/N serves u/0 instead of slot N.
          if (info.reportedSlot !== undefined) {
            if (Number(info.reportedSlot) !== Number(slot)) return null;
          } else if (Number(slot) !== 0) {
            return null;
          }

          return {
            email: parsedEmail.data,
            canonicalEmail: canonicalizeGoogleEmail(parsedEmail.data),
            slot: String(Number(slot)),
          };
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", onParentAbort);
        }
      }),
    );

    let batchFoundAny = false;
    for (const outcome of settled) {
      if (outcome.status !== "fulfilled" || !outcome.value) continue;
      batchFoundAny = true;
      const account = outcome.value;
      if (seenCanonical.has(account.canonicalEmail)) continue;
      seenCanonical.add(account.canonicalEmail);
      found.push(account);
    }

    if (offset >= 5 && !batchFoundAny) break;
  }

  return found.sort((a, b) => Number(a.slot) - Number(b.slot));
}

function findUniqueMatches(source: string, pattern: RegExp): string[] {
  return [...new Set(Array.from(source.matchAll(pattern), (match) => match[1]))];
}

async function discoverUsageQuerySignature(
  html: string,
  signal: AbortSignal,
  fetchImpl?: FetchLike,
): Promise<string> {
  const assetCache = new Map<string, Promise<string>>();
  const loadAsset = (fileName: string) => {
    const existing = assetCache.get(fileName);
    if (existing) return existing;
    const pending = fetchGeminiText(new URL(fileName, GSTATIC_ASSETS_BASE), signal, undefined, {
      fetchImpl,
    }).catch(() => "");
    assetCache.set(fileName, pending);
    return pending;
  };

  const extractSignature = (script: string) =>
    /\bid:\s*["'`]([\w./+=-]+)["'`]\s*,\s*metadata:\s*\{[^}]*\}\s*,\s*name:\s*["'`]UsagePageQuery["'`]/.exec(
      script,
    )?.[1];

  const usageFiles = findUniqueMatches(html, /\/assets\/(UsagePage(?:Surface|Loading)?-[\w-]+\.js)/g);
  for (const file of usageFiles.slice(0, 4)) {
    const signature = extractSignature(await loadAsset(file));
    if (signature) return signature;
  }

  const entryFiles = findUniqueMatches(html, /\/assets\/(islands-[\w-]+\.js)/g);
  for (const entry of entryFiles.slice(0, 2)) {
    const routes = findUniqueMatches(await loadAsset(entry), /\.\/(usage-[\w-]+\.js)/g);
    for (const route of routes.slice(0, 2)) {
      const routeScript = await loadAsset(route);
      const directId = extractSignature(routeScript);
      if (directId) return directId;
      const chunks = findUniqueMatches(routeScript, /\.\/((?:UsagePage[\w]*|shared)-[\w-]+\.js)/g);
      const bodies = await Promise.all(chunks.slice(0, 16).map(loadAsset));
      const foundId = bodies.map(extractSignature).find(Boolean);
      if (foundId) return foundId;
    }
  }

  throw new AntigravitlyError(
    "USAGE_UNAVAILABLE",
    "Could not locate the Gemini Web usage query signature. Google may have updated its web assets.",
  );
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function collectUsageInfoNodes(value: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (depth >= 16 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectUsageInfoNodes(item, out, depth + 1);
    }
    return;
  }
  const node = value as Record<string, unknown>;
  const info = asRecord(node.getUsageInfo);
  if (info && Array.isArray(info.pools) && info.pools.length > 0) {
    out.push(info);
  }
  for (const child of Object.values(node)) {
    collectUsageInfoNodes(child, out, depth + 1);
  }
}

function formatSubscriptionTier(rawTier: unknown): string | null {
  if (typeof rawTier !== "string") return null;
  const upper = rawTier.trim().toUpperCase();
  if (upper === "TIER1" || upper === "PRO") return "Google AI Pro";
  if (upper === "TIER2" || upper === "ULTRA") return "Google AI Ultra";
  if (upper === "HELIUM" || upper === "PLUS") return "Google AI Plus";
  if (upper === "FREE") return "Free";
  return upper ? rawTier.trim() : null;
}

export function parseWebUsagePayload(text: string): WebUsageSummary {
  const cleaned = text.replace(/^\s*\)\]\}'\s*/, "");
  let payload: unknown;
  try {
    payload = JSON.parse(cleaned);
  } catch (error) {
    throw new AntigravitlyError(
      "USAGE_UNAVAILABLE",
      "Gemini Web returned an unreadable usage payload. Try refreshing again.",
      { cause: error },
    );
  }

  const infoNodes: Record<string, unknown>[] = [];
  collectUsageInfoNodes(payload, infoNodes);

  let planLabel: string | null = null;
  const mergedByKind = new Map<
    "fiveHours" | "weekly",
    {
      kind: "fiveHours" | "weekly";
      label: string;
      fractionUsed: number | null;
      resetsAt: string | null;
    }
  >();

  for (const info of infoNodes) {
    if (!planLabel) {
      planLabel = formatSubscriptionTier(info.subscriptionTier);
    }
    const pools = Array.isArray(info.pools) ? info.pools : [];
    for (const entry of pools) {
      const pool = asRecord(entry);
      const poolType = pool?.poolType;
      if (poolType !== "GXU_FIVE_HOURLY" && poolType !== "GXU_WEEKLY") continue;

      const meta = USAGE_WINDOWS[poolType];
      const rawUsed = pool?.percentageUsed;
      let fractionUsed: number | null = null;
      if (typeof rawUsed === "number" && Number.isFinite(rawUsed) && rawUsed >= 0) {
        fractionUsed = rawUsed > 1 && rawUsed <= 100 ? rawUsed / 100 : Math.min(rawUsed, 1);
      }

      const rawReset = asRecord(pool?.gxu)?.windowRefreshesAt;
      const resetsAt =
        typeof rawReset === "string" && Number.isFinite(Date.parse(rawReset))
          ? new Date(rawReset).toISOString()
          : null;

      if (fractionUsed === null && resetsAt === null) continue;

      const existing = mergedByKind.get(meta.kind);
      if (!existing) {
        mergedByKind.set(meta.kind, {
          kind: meta.kind,
          label: meta.label,
          fractionUsed,
          resetsAt,
        });
      } else {
        mergedByKind.set(meta.kind, {
          kind: meta.kind,
          label: meta.label,
          fractionUsed: existing.fractionUsed ?? fractionUsed,
          resetsAt: existing.resetsAt ?? resetsAt,
        });
      }
    }
  }

  // Present 5-hour rolling window first, then weekly window.
  const windows: WebUsageSummary["windows"] = [];
  const fiveHourly = mergedByKind.get("fiveHours");
  const weekly = mergedByKind.get("weekly");
  if (fiveHourly) windows.push(fiveHourly);
  if (weekly) windows.push(weekly);

  if (windows.length === 0) {
    throw new AntigravitlyError(
      "USAGE_UNAVAILABLE",
      "Gemini Web did not report quota windows for this account. Free-tier or restricted Workspace accounts may not expose usage windows.",
    );
  }

  return {
    checkedAt: new Date().toISOString(),
    planLabel,
    windows,
  };
}

export function createGeminiUsageReader(fetchImpl?: FetchLike) {
  let cachedSignature: { id: string; expiresAt: number } | undefined;

  return async function readUsage(
    cookie: string,
    expectedEmail: string,
    slot: string,
    parentSignal: AbortSignal,
  ): Promise<WebUsageSummary> {
    const requestController = new AbortController();
    const onParentAbort = () => requestController.abort();
    const timer = setTimeout(() => requestController.abort(), 24_000);
    if (parentSignal.aborted) requestController.abort();
    parentSignal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const accountPage = await readGeminiAccountPage(
        cookie,
        slot,
        requestController.signal,
        fetchImpl,
      );

      if (!accountPage.email) {
        throw new AntigravitlyError(
          "SESSION_EXPIRED",
          "Gemini Web session expired (Google rotated the browser cookie). Click Reconnect to refresh this account.",
        );
      }

      if (!googleEmailsMatch(accountPage.email, expectedEmail)) {
        throw new AntigravitlyError(
          "EMAIL_MISMATCH",
          `Gemini Web returned ${accountPage.email} instead of ${expectedEmail}. Click Reconnect to re-bind the intended account.`,
        );
      }

      if (
        accountPage.reportedSlot !== undefined &&
        Number(accountPage.reportedSlot) !== Number(accountPage.authuser)
      ) {
        throw new AntigravitlyError(
          "SLOT_MISMATCH",
          `Expected sign-in slot u/${accountPage.authuser}, but Google returned slot u/${accountPage.reportedSlot}. Click Reconnect to update this account.`,
        );
      }

      const executeQuery = async (signatureId: string): Promise<WebUsageSummary> => {
        const queryUrl = new URL(
          `${accountPage.prefix}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery`,
          GEMINI_ORIGIN,
        );
        queryUrl.search = new URLSearchParams({
          query_signature: signatureId,
          variables: JSON.stringify(USAGE_QUERY_VARIABLES),
        }).toString();

        const baseHeaders = { ...accountPage.headers, Accept: "application/json" };
        let body: string;
        try {
          body = await fetchGeminiText(queryUrl, requestController.signal, baseHeaders, {
            fetchImpl,
          });
        } catch (error) {
          const authHeader = buildSapisidAuthorizationHeader(cookie);
          if (
            !(error instanceof AntigravitlyError) ||
            error.code !== "SESSION_EXPIRED" ||
            !authHeader ||
            requestController.signal.aborted
          ) {
            throw error;
          }
          body = await fetchGeminiText(
            queryUrl,
            requestController.signal,
            {
              ...baseHeaders,
              Authorization: authHeader,
              Origin: GEMINI_ORIGIN,
            },
            { fetchImpl },
          );
        }
        return parseWebUsagePayload(body);
      };

      const cachedId =
        cachedSignature && cachedSignature.expiresAt > Date.now() ? cachedSignature.id : undefined;
      if (cachedId) {
        try {
          return await executeQuery(cachedId);
        } catch (error) {
          if (
            (error instanceof AntigravitlyError &&
              (error.code === "SESSION_EXPIRED" || error.code === "RATE_LIMITED")) ||
            requestController.signal.aborted
          ) {
            throw error;
          }
        }
      }

      const freshId = await discoverUsageQuerySignature(
        accountPage.page,
        requestController.signal,
        fetchImpl,
      );
      const usage = await executeQuery(freshId);
      cachedSignature = { id: freshId, expiresAt: Date.now() + 6 * 60 * 60 * 1000 };
      return usage;
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  };
}
