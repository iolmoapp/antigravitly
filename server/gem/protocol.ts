import { createHash, randomUUID } from "node:crypto";
import https from "node:https";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { AntigravitlyError } from "../errors";
import {
  buildSapisidAuthorizationHeader,
  GEM_DEFAULT_PA_HOST,
  parseWizGlobalData,
  parseWizSessionTokens,
} from "../gemini-web";
import { GEM_CHROME_UA } from "./cookies";

export const GEM_ORIGIN = "https://gemini.google.com";
export const GEM_GQL_SUB_SIGNATURE = "2//jkyLeqbh5nmFyM/1TSaWdaQv9jYNtCq858xN60Xi+M=";
export const GEM_GQL_OPERATION_NAME = "graphqlSubscriptionChatTransportSubscription";
export const GEM_CLIENT_CAPABILITIES_IDS = [4, 33, 22, 6, 16, 19, 20, 38] as const;

// Persistent TLS keepalive agent shared across all Gem RPCs and BG3 WebChannel streams:
// eliminates repeated TCP + TLS handshakes to gemini.google.com & geminiweb-pa.clients6.google.com.
export const gemHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 24,
  maxFreeSockets: 8,
});

const MAX_RESPONSE_HEADER_BYTES = 256 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;

export interface GemModelRecord {
  id: string;
  title: string;
  description: string;
  mode_category: string;
}

export interface GemSessionState {
  logged_in: boolean;
  synced_at: string;
  email: string;
  authuser: string;
  bl: string;
  api_key: string;
  f_sid: string;
  snlm0e: string;
  server_token: string;
  page_path: string;
  agent_supported: boolean;
  account_locale: string;
  rpc_prefix: string;
  pa_host: string;
  gql_sub_signature?: string;
  available_models: GemModelRecord[];
  cookie_source?: {
    mode: string;
    browser?: string;
    profile_id?: string;
    authuser?: string;
    refreshed_at?: string;
  };
}

export const MODE_CATEGORY_SPECS: Record<string, readonly [enumName: string, protoNum: number]> = {
  auto: ["MODE_CATEGORY_AUTO", 4],
  fast: ["MODE_CATEGORY_FAST", 1],
  "fast-dynamic": ["MODE_CATEGORY_FAST_DYNAMIC_THINKING", 5],
  thinking: ["MODE_CATEGORY_THINKING", 2],
  pro: ["MODE_CATEGORY_PRO", 3],
  "flash-lite": ["MODE_CATEGORY_FLASH_LITE", 6],
  "flash-plus": ["MODE_CATEGORY_FLASH_PLUS", 7],
  ultra: ["MODE_CATEGORY_ULTRA", 8],
};

export const MODE_CATEGORY_INT_TO_ENUM: Record<number, string> = Object.fromEntries(
  Object.values(MODE_CATEGORY_SPECS).map(([enumName, num]) => [num, enumName]),
);

export const MODE_CATEGORY_ENUM_TO_INT: Record<string, number> = Object.fromEntries(
  Object.values(MODE_CATEGORY_SPECS),
);

export const EFFORT_SPECS: Record<string, readonly [enumName: string, protoNum: number]> = {
  auto: ["THINKING_LEVEL_UNSPECIFIED", 0],
  unspecified: ["THINKING_LEVEL_UNSPECIFIED", 0],
  low: ["THINKING_LEVEL_STANDARD", 1],
  standard: ["THINKING_LEVEL_STANDARD", 1],
  medium: ["THINKING_LEVEL_MEDIUM", 4],
  high: ["THINKING_LEVEL_EXTENDED", 2],
  extended: ["THINKING_LEVEL_EXTENDED", 2],
  xhigh: ["THINKING_LEVEL_EXTENDED", 2],
  max: ["THINKING_LEVEL_EXTENDED", 2],
  deep: ["THINKING_LEVEL_DEEP_THINK", 3],
};

export const FEATURE_MODE_ENUMS: Record<"remy" | "chat" | "janus" | "vesper", string> = {
  remy: "FEATURE_MODE_REMY",
  janus: "FEATURE_MODE_JANUS_REMY",
  vesper: "FEATURE_MODE_VESPER",
  chat: "",
};

// ---------------------------------------------------------------------------
// Minimal pure-TypeScript protobuf encoder for Google x-goog-ext-*-bin headers
// ---------------------------------------------------------------------------

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function pv(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function pb(field: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(data.length), data]);
}

function ps(field: number, value: string): Buffer {
  return pb(field, Buffer.from(value, "utf8"));
}

function pp(field: number, values: readonly number[]): Buffer {
  const inner = Buffer.concat(values.map((v) => encodeVarint(v)));
  return pb(field, inner);
}

export function buildGemExtHeaders(params: {
  bl: string;
  turnId: string;
  locale: string;
  timezone: string;
  modeCategoryNum: number;
  thinkingLevelNum: number;
  modeId: string;
  routingVariantId?: string;
}): Record<string, string> {
  const parts: Buffer[] = [pv(1, 1)];
  if (params.modeId) parts.push(ps(5, params.modeId));
  parts.push(ps(7, params.locale || "en"));
  parts.push(pp(9, GEM_CLIENT_CAPABILITIES_IDS));
  if (params.modeCategoryNum > 0) parts.push(pv(15, params.modeCategoryNum));
  if (params.thinkingLevelNum > 0) parts.push(pv(16, params.thinkingLevelNum));
  parts.push(ps(17, randomUUID()));
  parts.push(pb(18, ps(1, params.bl)));
  if (params.routingVariantId) parts.push(ps(26, params.routingVariantId));
  parts.push(ps(28, params.timezone || "UTC"));

  return {
    "x-goog-ext-525001261-bin": Buffer.concat(parts).toString("base64"),
    "x-goog-ext-73010989-bin": pv(1, 0).toString("base64"),
    "x-goog-ext-525005358-bin": Buffer.concat([ps(1, params.turnId), pv(2, 1)]).toString("base64"),
    "x-goog-ext-73010990-bin": Buffer.concat([pv(1, 0), pv(2, 0), pv(3, 0)]).toString("base64"),
  };
}

export function gemHttpRequest(
  urlStr: string,
  options: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Request aborted"));
      return;
    }

    const body = options.body;
    const req = https.request(
      urlStr,
      {
        agent: gemHttpsAgent,
        method: options.method ?? "GET",
        headers: {
          "User-Agent": GEM_CHROME_UA,
          "Accept-Encoding": "gzip, deflate, br",
          ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body, "utf8")) } : {}),
          ...(options.headers ?? {}),
        },
        maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const rawHeaders = res.headers;

        if (status >= 300 && status < 400) {
          res.resume();
          cleanup();
          resolve({ status, headers: rawHeaders, text: "" });
          return;
        }

        const encoding = String(rawHeaders["content-encoding"] ?? "").toLowerCase().trim();
        let stream: NodeJS.ReadableStream = res;
        if (encoding === "gzip") stream = res.pipe(createGunzip());
        else if (encoding === "br") stream = res.pipe(createBrotliDecompress());
        else if (encoding === "deflate") stream = res.pipe(createInflate());

        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        // Attach error handler to the raw response too; pipe() does not forward source errors.
        if (stream !== res) {
          res.on("error", fail);
        }

        const chunks: Buffer[] = [];
        let total = 0;
        stream.on("data", (c: Buffer) => {
          total += c.length;
          if (total <= MAX_RESPONSE_BODY_BYTES) chunks.push(c);
        });
        stream.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ status, headers: rawHeaders, text: Buffer.concat(chunks).toString("utf8") });
        });
        stream.on("error", fail);
      },
    );

    const onAbort = () => req.destroy(new Error("Request aborted"));
    const timer = options.timeoutMs
      ? setTimeout(() => req.destroy(new Error("Request timed out")), options.timeoutMs)
      : null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      cleanup();
      reject(err);
    });
    if (body !== undefined) req.write(body, "utf8");
    req.end();
  });
}

function readWizJsonString(wiz: string, key: string): string {
  const raw = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(wiz)?.[1];
  if (!raw) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed.trim() : "";
  } catch {
    return "";
  }
}

export function parseFullWizData(html: string): {
  email: string;
  reportedSlot: string | undefined;
  snlm0e: string;
  bl: string;
  fSid: string;
  apiKey: string;
  serverToken: string;
  paHost: string;
  locale: string;
} {
  const base = parseWizGlobalData(html);
  const tokens = parseWizSessionTokens(html);
  const wiz = /window\.WIZ_global_data\s*=\s*([\s\S]*?)<\/script>/i.exec(html)?.[1] ?? "";
  return {
    email: base.email,
    reportedSlot: base.reportedSlot,
    snlm0e: tokens.snlm0e,
    bl: tokens.bl,
    fSid: tokens.fSid,
    apiKey: readWizJsonString(wiz, "d2zJAe"),
    serverToken: readWizJsonString(wiz, "PI9WOb"),
    paHost: (readWizJsonString(wiz, "GK6dn") || GEM_DEFAULT_PA_HOST).replace(/\/+$/, ""),
    locale: readWizJsonString(wiz, "TuX5cc") || "en",
  };
}

export async function fetchGemAvailableModels(params: {
  cookie: string;
  slot: string;
  snlm0e: string;
  bl: string;
  fSid: string;
  rpcPrefix: string;
  sourcePath: string;
  signal?: AbortSignal;
}): Promise<GemModelRecord[]> {
  const authuser = String(Number(params.slot));
  const prefix = authuser === "0" ? "" : `/u/${authuser}`;
  const reqid = String((Date.now() % 900_000) + 100_000);
  const query = new URLSearchParams({
    rpcids: "otAQ7b",
    "source-path": params.sourcePath || "/app",
    hl: "en-US",
    _reqid: reqid,
    rt: "c",
  });
  if (params.bl) query.set("bl", params.bl);
  if (params.fSid) query.set("f.sid", params.fSid);

  const url = `${GEM_ORIGIN}${params.rpcPrefix}/data/batchexecute?${query.toString()}`;
  const form = new URLSearchParams({
    "f.req": JSON.stringify([[["otAQ7b", "[]", null, "generic"]]]),
  });
  if (params.snlm0e) form.set("at", params.snlm0e);

  const res = await gemHttpRequest(url, {
    method: "POST",
    headers: {
      Cookie: params.cookie,
      "X-Goog-AuthUser": authuser,
      Origin: GEM_ORIGIN,
      Referer: `${GEM_ORIGIN}${prefix}${params.sourcePath || "/app"}`,
      "X-Same-Domain": "1",
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body: form.toString(),
    signal: params.signal,
    timeoutMs: 15_000,
  });

  if (res.status < 200 || res.status >= 300) return [];
  const cleaned = res.text.replace(/^\s*\)\]\}'\s*/, "");
  const models: GemModelRecord[] = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("[")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry[0] !== "wrb.fr" || entry[1] !== "otAQ7b" || typeof entry[2] !== "string") {
        continue;
      }
      let data: unknown;
      try {
        data = JSON.parse(entry[2]);
      } catch {
        continue;
      }
      if (!Array.isArray(data) || !Array.isArray(data[15])) continue;
      for (const item of data[15]) {
        if (!Array.isArray(item) || item.length < 3) continue;
        const id = String(item[0] ?? "").trim();
        if (!id) continue;
        const catNum = typeof item[17] === "number" ? item[17] : -1;
        models.push({
          id,
          title: String(item[1] ?? "").trim(),
          description: String(item[2] ?? "").trim(),
          mode_category: MODE_CATEGORY_INT_TO_ENUM[catNum] ?? "",
        });
      }
    }
  }
  return models;
}

/**
 * Syncs live Gemini Web session state (WIZ tokens, API key, server token, and real account
 * models via `otAQ7b`) using persistent keepalive HTTPS connections in ~400ms.
 */
export async function syncGeminiSessionState(params: {
  cookie: string;
  slot: string;
  cookieSource?: GemSessionState["cookie_source"];
  signal?: AbortSignal;
}): Promise<GemSessionState> {
  const authuser = String(Number(params.slot));
  const prefix = authuser === "0" ? "" : `/u/${authuser}`;
  const rpcPrefix = `${prefix}/_/BardChatUi`;

  let html = "";
  let pagePath = "/agent";
  let agentSupported = true;

  for (const candidatePath of ["/agent", "/app"] as const) {
    let currentUrl = `${GEM_ORIGIN}${prefix}${candidatePath}`;
    let ok = false;
    for (let hop = 0; hop < 3; hop++) {
      const res = await gemHttpRequest(currentUrl, {
        method: "GET",
        headers: {
          Cookie: params.cookie,
          "X-Goog-AuthUser": authuser,
        },
        signal: params.signal,
        timeoutMs: 18_000,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = typeof res.headers.location === "string" ? res.headers.location : "";
        if (loc) {
          const next = new URL(loc, currentUrl);
          if (next.origin === GEM_ORIGIN && next.href !== currentUrl) {
            currentUrl = next.href;
            continue;
          }
        }
        break;
      }
      if (res.status >= 200 && res.status < 300 && res.text) {
        html = res.text;
        pagePath = candidatePath;
        ok = true;
      }
      break;
    }
    if (ok) {
      const parsed = parseFullWizData(html);
      if (parsed.email && parsed.snlm0e) break;
    }
    if (candidatePath === "/agent") agentSupported = false;
  }

  if (!html) {
    throw new AntigravitlyError(
      "SESSION_EXPIRED",
      "Gemini Web redirected to sign-in. Refresh or reconnect this Google account.",
    );
  }

  const wiz = parseFullWizData(html);
  if (!wiz.email || !wiz.snlm0e) {
    throw new AntigravitlyError(
      "SESSION_EXPIRED",
      "Gemini Web session expired or is not signed in. Click Reconnect on this account.",
    );
  }

  const confirmedSlot = wiz.reportedSlot !== undefined ? String(Number(wiz.reportedSlot)) : authuser;
  const availableModels = await fetchGemAvailableModels({
    cookie: params.cookie,
    slot: confirmedSlot,
    snlm0e: wiz.snlm0e,
    bl: wiz.bl,
    fSid: wiz.fSid,
    rpcPrefix,
    sourcePath: pagePath,
    signal: params.signal,
  }).catch(() => []);

  return {
    logged_in: true,
    synced_at: new Date().toISOString(),
    email: wiz.email.toLowerCase(),
    authuser: confirmedSlot,
    bl: wiz.bl,
    api_key: wiz.apiKey,
    f_sid: wiz.fSid,
    snlm0e: wiz.snlm0e,
    server_token: wiz.serverToken,
    page_path: pagePath,
    agent_supported: agentSupported,
    account_locale: wiz.locale || "en",
    rpc_prefix: rpcPrefix,
    pa_host: wiz.paHost || GEM_DEFAULT_PA_HOST,
    available_models: availableModels,
    ...(params.cookieSource ? { cookie_source: params.cookieSource } : {}),
  };
}

export function buildGemAuthHeaderLines(params: {
  cookie: string;
  authuser: string;
  apiKey: string;
  serverToken?: string;
}): string[] {
  const sapisid = buildSapisidAuthorizationHeader(params.cookie);
  const lines: string[] = [];
  if (sapisid) lines.push(`Authorization:${sapisid}`);
  lines.push(
    `X-Goog-AuthUser:${params.authuser}`,
    `X-Goog-Api-Key:${params.apiKey}`,
    "X-Client-Protocol:webchannel",
  );
  if (params.serverToken) lines.push(`X-Server-Token:${params.serverToken}`);
  return lines;
}

export function stableHashHex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
