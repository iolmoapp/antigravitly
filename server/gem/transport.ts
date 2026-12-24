import { randomUUID } from "node:crypto";
import https from "node:https";
import { AntigravitlyError } from "../errors";
import { deleteGeminiWebConversation, GEM_DEFAULT_PA_HOST } from "../gemini-web";
import { GEM_CHROME_UA } from "./cookies";
import {
  buildGemAuthHeaderLines,
  buildGemExtHeaders,
  EFFORT_SPECS,
  FEATURE_MODE_ENUMS,
  GEM_GQL_OPERATION_NAME,
  GEM_GQL_SUB_SIGNATURE,
  gemHttpRequest,
  gemHttpsAgent,
  GEM_ORIGIN,
  MODE_CATEGORY_ENUM_TO_INT,
  MODE_CATEGORY_SPECS,
  type GemModelRecord,
  type GemSessionState,
} from "./protocol";

const TERMINAL_PHASES = new Set([
  "COMPLETED",
  "FAILED",
  "STOPPED",
  "HANDED_OFF",
  "REQUIRES_CLIENT_ACTION",
]);

const LEADING_CANNED_BOILERPLATE_RE =
  /^\s*(?:I['’]m having a hard time fulfilling your request\.\s*Can I help you with something else instead\?|I seem to be encountering an error\.\s*Can I try something else for you\?|I encountered an error doing what you asked\.\s*Could you try again\?(?:\s*I['’]ll need your permission to turn on the Workspace app\.)?|I['’]ll need your permission to turn on the Workspace app\.)\s*/i;

export interface GemFrameSnapshot {
  phase: string;
  isResponseComplete: boolean;
  errors: Array<Record<string, unknown>>;
  conversationId: string;
  requestId: string;
  responseId: string;
  modelAttributionName: string;
  resolvedModeCategory: string;
  thinkingLevel: string;
  text: string;
  thoughts: string[];
  sawCodeExecution: boolean;
  sawCannedError: boolean;
}

export interface GemStreamTurnOptions {
  prompt: string;
  state: GemSessionState;
  cookie: string;
  modelId?: string;
  effort?: string;
  featureMode?: "auto" | "remy" | "chat";
  idleTimeoutMs?: number;
  autoDelete?: boolean;
  /** When true, awaits the initial GzXR5e delete before returning (useful for short-lived CLI commands). */
  awaitDelete?: boolean;
  signal?: AbortSignal;
  onThought?: (fullThoughts: string) => void;
  onTextDelta?: (delta: string, accumulated: string) => void;
  onFrame?: (snapshot: GemFrameSnapshot) => void;
}

export interface GemStreamTurnResult {
  ok: boolean;
  httpStatus: number;
  text: string;
  thoughts: string;
  conversationId: string;
  requestId: string;
  responseId: string;
  modelDisplay: string;
  resolvedModeCategory: string;
  thinkingLevel: string;
  elapsedSeconds: number;
  sawCodeExecution: boolean;
  sawCannedError: boolean;
  errors: Array<Record<string, unknown>>;
}

function resolveModelRouting(
  requestedModel: string | undefined,
  state: GemSessionState,
): { modeId: string; modeCatEnum: string; modeCatNum: number; displayName: string } {
  const models = state.available_models ?? [];
  const raw = (requestedModel ?? "").trim();
  const lower = raw.toLowerCase().replace(/^(?:gemini|antigravitly)[/:]/, "").replace(/^gemini-/, "");

  const pickRecord = (rec: GemModelRecord) => {
    const catEnum = rec.mode_category || "MODE_CATEGORY_AUTO";
    const catNum = MODE_CATEGORY_ENUM_TO_INT[catEnum] ?? 4;
    return {
      modeId: /^[a-f0-9]{16}$/i.test(rec.id) ? rec.id : "",
      modeCatEnum: catEnum,
      modeCatNum: catNum,
      displayName: rec.title || rec.description || raw || "Gemini",
    };
  };

  if (raw && /^[a-f0-9]{16}$/i.test(raw)) {
    const exact = models.find((m) => m.id.toLowerCase() === raw.toLowerCase());
    if (exact) return pickRecord(exact);
    return { modeId: raw, modeCatEnum: "MODE_CATEGORY_PRO", modeCatNum: 3, displayName: raw };
  }

  if (lower) {
    const byTitle = models.find(
      (m) =>
        m.title.toLowerCase() === lower ||
        m.title.toLowerCase().includes(lower) ||
        lower.includes(m.title.toLowerCase()),
    );
    if (byTitle) return pickRecord(byTitle);

    const spec = MODE_CATEGORY_SPECS[lower];
    if (spec) {
      const byCat = models.find((m) => m.mode_category === spec[0]);
      if (byCat) return pickRecord(byCat);
      return { modeId: "", modeCatEnum: spec[0], modeCatNum: spec[1], displayName: raw };
    }
  }

  if (models.length > 0) return pickRecord(models[0]!);
  return { modeId: "", modeCatEnum: "MODE_CATEGORY_AUTO", modeCatNum: 4, displayName: "Auto" };
}

/**
 * Selects the fastest reliable Gemini Web feature mode:
 * - When the account supports `/agent` (BG3 Remy), ALWAYS use `remy` across all models
 *   (Neon ~7.4s, Helium ~6.5s, Auto ~6.0s; avoids BG3 `chat` stalls after ROUTED when
 *   paired with an `/agent` session token).
 * - Falls back to `chat` only when explicitly requested or when `/agent` is unsupported.
 */
export function resolveOptimalGemFeatureMode(
  requested: "auto" | "remy" | "chat" | undefined,
  _modelDisplay: string,
  _modeCatEnum: string,
  agentSupported: boolean,
): "remy" | "chat" {
  if (requested === "remy") return agentSupported ? "remy" : "chat";
  if (requested === "chat") return "chat";
  return agentSupported ? "remy" : "chat";
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function stripLeadingCannedBoilerplate(text: string): { text: string; had: boolean } {
  let cur = text;
  let had = false;
  while (true) {
    const m = LEADING_CANNED_BOILERPLATE_RE.exec(cur);
    if (!m) break;
    had = true;
    cur = cur.slice(m[0].length);
  }
  return { text: cur, had };
}

function hasBuiltinCodeExecution(node: unknown, depth = 0): boolean {
  if (depth > 12 || !node || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((it) => hasBuiltinCodeExecution(it, depth + 1));
  }
  const obj = node as Record<string, unknown>;
  const ce = asRecord(obj.codeExecution);
  if (ce && typeof ce.executedCode === "string" && ce.executedCode.trim()) return true;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "__typename" || k === "markdownResponse" || k === "textResponse" || k === "selectedParsedResponse") {
      continue;
    }
    if (v && typeof v === "object" && hasBuiltinCodeExecution(v, depth + 1)) return true;
  }
  return false;
}

function extractThoughtTexts(node: unknown, out: string[], depth = 0): void {
  if (depth > 14 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) extractThoughtTexts(item, out, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  const bodyKeys = [
    "thoughtBody",
    "thoughtSnippet",
    "markdownResponse",
    "markdown",
    "summary",
    "modelThoughtSummary",
    "displayText",
    "text",
  ];
  for (const key of bodyKeys) {
    const val = obj[key];
    if (typeof val === "string") {
      const s = val.trim();
      if (s && !out.includes(s)) out.push(s);
    } else if (val && typeof val === "object") {
      extractThoughtTexts(val, out, depth + 1);
    }
  }
  const skipKeys = new Set([
    "__typename",
    "id",
    "statusUpdateResponses",
    "toolIconUrl",
    "thoughtHeader",
    "thoughtToolHeader",
    "toolThoughtHeader",
    "header",
    "title",
    ...bodyKeys,
  ]);
  for (const [k, v] of Object.entries(obj)) {
    if (skipKeys.has(k)) continue;
    if (v && typeof v === "object") extractThoughtTexts(v, out, depth + 1);
  }
}

function extractAstText(nodes: unknown, out: string[], depth = 0): void {
  if (depth > 16 || !Array.isArray(nodes)) return;
  for (const raw of nodes) {
    const n = asRecord(raw);
    if (!n) continue;
    if (typeof n.text === "string") out.push(n.text);
    if (typeof n.code === "string") out.push(n.code);
    if (Array.isArray(n.constrainedChildren)) extractAstText(n.constrainedChildren, out, depth + 1);
    if (Array.isArray(n.children)) extractAstText(n.children, out, depth + 1);
  }
}

export function extractGemFrameSnapshot(item: Record<string, unknown>): GemFrameSnapshot {
  const snap: GemFrameSnapshot = {
    phase: "",
    isResponseComplete: false,
    errors: [],
    conversationId: "",
    requestId: "",
    responseId: "",
    modelAttributionName: "",
    resolvedModeCategory: "",
    thinkingLevel: "",
    text: "",
    thoughts: [],
    sawCodeExecution: false,
    sawCannedError: false,
  };

  if (Array.isArray(item.errors)) {
    for (const e of item.errors) {
      if (asRecord(e)) snap.errors.push(e as Record<string, unknown>);
      else if (typeof e === "string" && e.trim()) snap.errors.push({ message: e.trim() });
    }
  }
  if (asRecord(item.error)) snap.errors.push(item.error as Record<string, unknown>);
  else if (typeof item.error === "string" && item.error.trim()) {
    snap.errors.push({ message: item.error.trim() });
  }

  const data = asRecord(item.data);
  const gen = asRecord(data?.generate);
  if (!gen) return snap;

  if (typeof gen.phase === "string") snap.phase = gen.phase;
  if (asRecord(gen.error)) snap.errors.push(gen.error as Record<string, unknown>);
  if (typeof gen.conversationId === "string" && gen.conversationId) snap.conversationId = gen.conversationId;
  if (typeof gen.requestId === "string" && gen.requestId) snap.requestId = gen.requestId;

  const conv = asRecord(gen.conversation);
  if (conv && !snap.conversationId) {
    const cid = conv.conversationId ?? conv.id;
    if (typeof cid === "string" && cid) snap.conversationId = cid;
  }

  const turn = asRecord(gen.turn);
  if (!turn) return snap;

  const cti = asRecord(turn.currentTurnIdentifiers);
  if (cti) {
    if (typeof cti.conversationId === "string" && cti.conversationId) snap.conversationId = cti.conversationId;
    if (typeof cti.requestId === "string" && cti.requestId) snap.requestId = cti.requestId;
    if (typeof cti.responseId === "string" && cti.responseId) snap.responseId = cti.responseId;
  }
  if (!snap.conversationId && typeof turn.conversationId === "string") snap.conversationId = turn.conversationId;
  if (!snap.requestId && typeof turn.requestId === "string") snap.requestId = turn.requestId;
  if (!snap.responseId && typeof turn.responseId === "string") snap.responseId = turn.responseId;

  const resp = asRecord(turn.response) ?? turn;
  if (typeof resp.selectedResponseId === "string" && resp.selectedResponseId) {
    snap.responseId = resp.selectedResponseId;
  } else if (!snap.responseId && typeof resp.responseId === "string") {
    snap.responseId = resp.responseId;
  }

  if (typeof resp.modelAttributionName === "string") snap.modelAttributionName = resp.modelAttributionName.trim();
  if (typeof resp.resolvedModeCategory === "string") snap.resolvedModeCategory = resp.resolvedModeCategory.trim();
  if (typeof resp.thinkingLevel === "string") snap.thinkingLevel = resp.thinkingLevel.trim();

  const mrList = Array.isArray(resp.modelResponses) ? resp.modelResponses : [];
  let chosen: Record<string, unknown> | null = null;
  if (mrList.length > 0) {
    const selId = typeof resp.selectedResponseId === "string" ? resp.selectedResponseId : "";
    if (selId) {
      chosen =
        (mrList.find((m) => asRecord(m)?.responseId === selId) as Record<string, unknown> | undefined) ??
        null;
    }
    if (!chosen) chosen = asRecord(mrList[0]);
  }

  if (chosen) {
    if (!snap.responseId && typeof chosen.responseId === "string") snap.responseId = chosen.responseId;
    if (hasBuiltinCodeExecution(chosen)) snap.sawCodeExecution = true;
    const completeness = asRecord(chosen.completeness);
    if (completeness && completeness.state === "STATE_COMPLETE") {
      snap.isResponseComplete = true;
    }

    const mdResp = chosen.markdownResponse;
    const mdRec = asRecord(mdResp);
    let rawText = "";
    if (typeof mdResp === "string" && mdResp.trim()) {
      rawText = mdResp;
    } else if (mdRec && typeof mdRec.text === "string" && mdRec.text.trim()) {
      rawText = mdRec.text;
    } else {
      const tr = chosen.textResponse;
      const trRec = asRecord(tr);
      if (typeof tr === "string" && tr.trim()) rawText = tr;
      else if (trRec && typeof trRec.text === "string" && trRec.text.trim()) rawText = trRec.text;
    }

    if (rawText) {
      const cleaned = stripLeadingCannedBoilerplate(rawText);
      if (cleaned.had) snap.sawCannedError = true;
      snap.text = cleaned.text;
    }

    for (const tkey of [
      "thinkingState",
      "thoughtSteps",
      "thoughtBlocks",
      "thoughts",
      "structuredThought",
      "structuredThoughtSteps",
    ]) {
      if (chosen[tkey]) extractThoughtTexts(chosen[tkey], snap.thoughts);
    }
  }

  for (const tkey of ["thinkingState", "thoughtSteps", "thoughtBlocks"]) {
    if (resp[tkey]) extractThoughtTexts(resp[tkey], snap.thoughts);
  }

  if (!snap.text) {
    const spr = asRecord(resp.selectedParsedResponse);
    if (spr && Array.isArray(spr.constrainedChildren)) {
      const parts: string[] = [];
      extractAstText(spr.constrainedChildren, parts);
      const joined = parts.join("").trim();
      if (joined) {
        const cleaned = stripLeadingCannedBoilerplate(joined);
        if (cleaned.had) snap.sawCannedError = true;
        snap.text = cleaned.text;
      }
    }
  }

  return snap;
}

/**
 * Incremental parser for Google Closure WebChannel length-prefixed JSON array frames.
 */
export function parseWebChannelFrames(buf: string): { frames: unknown[]; remainder: string } {
  const frames: unknown[] = [];
  let pos = 0;
  const n = buf.length;

  while (pos < n) {
    while (pos < n && (buf[pos] === " " || buf[pos] === "\t" || buf[pos] === "\r" || buf[pos] === "\n")) {
      pos++;
    }
    if (pos >= n) break;

    if (buf[pos]! >= "0" && buf[pos]! <= "9") {
      const nl = buf.indexOf("\n", pos);
      if (nl === -1) break;
      const line = buf.slice(pos, nl).trim();
      if (/^\d+$/.test(line)) {
        pos = nl + 1;
        continue;
      }
    }

    if (buf[pos] !== "[") {
      const nl = buf.indexOf("\n", pos);
      if (nl === -1) break;
      pos = nl + 1;
      continue;
    }

    // Find the matching closing bracket for this JSON array frame while respecting strings/escapes.
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = pos; i < n; i++) {
      const ch = buf[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '"') inString = true;
        else if (ch === "[") depth++;
        else if (ch === "]") {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
    }

    if (end === -1) break;
    try {
      frames.push(JSON.parse(buf.slice(pos, end)));
    } catch {
      // Skip malformed frame.
    }
    pos = end;
  }

  return { frames, remainder: buf.slice(pos) };
}

/**
 * Executes a single streaming Gemini Web turn directly over Node's persistent keepalive
 * HTTPS pool via BG3 WebChannel v8 (`/v1/executeGraphqlStream`), then auto-deletes the
 * exact created conversation via `GzXR5e` with zero latency impact.
 */
export async function streamGemTurn(options: GemStreamTurnOptions): Promise<GemStreamTurnResult> {
  const startedAt = Date.now();
  const { state, cookie, prompt, signal } = options;
  const authuser = String(Number(state.authuser || "0"));
  const paHost = (state.pa_host || GEM_DEFAULT_PA_HOST).replace(/\/+$/, "");
  const endpoint = `${paHost}/v1/executeGraphqlStream`;
  const authuserQs = authuser !== "0" ? `&authuser=${encodeURIComponent(authuser)}` : "";

  const modelInfo = resolveModelRouting(options.modelId, state);
  const effortKey = (options.effort ?? "high").trim().toLowerCase();
  const [thinkingEnum, thinkingNum] = EFFORT_SPECS[effortKey] ?? EFFORT_SPECS.high!;
  const featureKey = resolveOptimalGemFeatureMode(
    options.featureMode,
    modelInfo.displayName,
    modelInfo.modeCatEnum,
    state.agent_supported !== false,
  );
  const featureEnum = FEATURE_MODE_ENUMS[featureKey];
  const turnId = randomUUID();
  const locale = state.account_locale || "en";
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const extHeaders = buildGemExtHeaders({
    bl: state.bl,
    turnId,
    locale,
    timezone,
    modeCategoryNum: modelInfo.modeCatNum,
    thinkingLevelNum: thinkingNum,
    modeId: modelInfo.modeId,
  });
  const authHdrLines = buildGemAuthHeaderLines({
    cookie,
    authuser,
    apiKey: state.api_key,
    serverToken: state.server_token,
  });
  const initHdrLines = [
    ...authHdrLines,
    "X-WebChannel-Content-Type:application/json",
    ...Object.entries(extHeaders).map(([k, v]) => `${k}:${v}`),
  ];

  const encodedAuthHdrs = encodeURIComponent(authHdrLines.map((l) => `${l}\r\n`).join(""));
  const encodedInitHdrs = encodeURIComponent(initHdrLines.map((l) => `${l}\r\n`).join(""));

  const reqObj: Record<string, unknown> = {
    query: { text: prompt, isZeroStatePrompt: false },
    enableTokenStreaming: true,
    disableQuiz: false,
    clientCapabilities: ["AST", "MULTI_MODE_PICKER"],
    isAgentChat: Boolean(featureEnum),
    clientTurnId: turnId,
    identifiers: {},
  };
  if (featureEnum) reqObj.userSelectedFeatureMode = featureEnum;
  if (modelInfo.modeId) reqObj.requestedModeId = modelInfo.modeId;
  if (modelInfo.modeCatEnum && modelInfo.modeCatEnum !== "MODE_CATEGORY_UNSPECIFIED") {
    reqObj.requestedModeCategory = modelInfo.modeCatEnum;
  }
  if (thinkingEnum && thinkingEnum !== "THINKING_LEVEL_UNSPECIFIED") {
    reqObj.requestedThinkingLevel = thinkingEnum;
  }

  const clientMetadata: Record<string, unknown> = {
    locale,
    requestSource: "SOURCE_UNSPECIFIED",
    turnId,
    ...(modelInfo.modeId ? { modeId: modelInfo.modeId } : {}),
  };

  const req0 = JSON.stringify({
    sessionRequest: {
      initialRequest: {
        clientSessionTimeUsec: "0",
        clientMetadata,
        sessionStart: {
          bard: {
            requestTemplate: reqObj,
            interactionMode: "BARD_INTERACTION_MODE_CLASSIC",
          },
        },
      },
    },
  });

  const variables = {
    input: { request: reqObj, clientTurnId: turnId },
    turnConnections: [],
    sidebarConnections: [],
    isAgentDirectMessage: false,
  };

  const req1 = JSON.stringify({
    start: {
      subscriptionId: "1",
      persistedQueryId: state.gql_sub_signature || GEM_GQL_SUB_SIGNATURE,
      operationName: GEM_GQL_OPERATION_NAME,
      variablesJson: JSON.stringify(variables),
    },
  });

  const baseRid = 10_000 + Math.floor(Math.random() * 79_000);
  const handshakeUrl = `${endpoint}?VER=8&RID=${baseRid}&CVER=22&X-HTTP-Session-Id=gsessionid&%24httpHeaders=${encodedInitHdrs}&t=1${authuserQs}`;

  const baseHeaders: Record<string, string> = {
    Origin: GEM_ORIGIN,
    Referer: `${GEM_ORIGIN}/`,
    Cookie: cookie,
  };
  const formHeaders: Record<string, string> = {
    ...baseHeaders,
    "Content-Type": "application/x-www-form-urlencoded",
  };

  // Step 1: WebChannel SID handshake on persistent TLS keepalive socket.
  const hs = await gemHttpRequest(handshakeUrl, {
    method: "POST",
    headers: formHeaders,
    body: "count=0",
    signal,
    timeoutMs: 25_000,
  });

  const gsidRaw = hs.headers["x-http-session-id"];
  const gsid = (Array.isArray(gsidRaw) ? gsidRaw[0] : gsidRaw)?.trim() ?? "";
  const sidMatch = /"c","([^"]+)"/.exec(hs.text);
  const sid = sidMatch?.[1] ?? "";

  if (hs.status === 401 || hs.status === 403) {
    throw new AntigravitlyError(
      "SESSION_EXPIRED",
      `Gemini Web rejected authentication (HTTP ${hs.status}). Refreshing login.`,
    );
  }
  if (!gsid || !sid) {
    throw new AntigravitlyError(
      "UPSTREAM_ERROR",
      `Gemini WebChannel handshake failed (HTTP ${hs.status}).`,
    );
  }

  let bestText = "";
  let emittedTextLen = 0;
  const allThoughts: string[] = [];
  let conversationId = "";
  let requestId = "";
  let responseId = "";
  let modelDisplay = modelInfo.displayName;
  let resolvedModeCategory = modelInfo.modeCatEnum;
  let thinkingLevel = thinkingEnum;
  let sawCodeExecution = false;
  let sawCannedError = false;
  const allErrors: Array<Record<string, unknown>> = [];
  let sawTerminal = false;
  let sawResponseComplete = false;
  let sawAuthError = false;

  const inspectWebChannelStatusError = (obj: Record<string, unknown>) => {
    const sm = asRecord(obj.__sm__);
    if (!sm) return false;
    const statusList = sm.status;
    const walkErrors = (node: unknown) => {
      if (Array.isArray(node)) {
        for (const item of node) walkErrors(item);
        return;
      }
      const rec = asRecord(node);
      if (!rec) return;
      const errObj = asRecord(rec.error);
      if (errObj) {
        allErrors.push(errObj);
        const code = Number(errObj.code ?? 0);
        if (code === 401 || code === 403 || code === 1061) sawAuthError = true;
        sawTerminal = true;
      }
    };
    walkErrors(statusList);
    return true;
  };

  const consumeFrames = (frames: unknown[]) => {
    for (const frame of frames) {
      if (!Array.isArray(frame)) continue;
      for (const entry of frame) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const payload = entry[1];
        // Handle object-shaped WebChannel control frames like `[[2, {"__sm__": {"status": ...}}]]`.
        const payloadObj = asRecord(payload);
        if (payloadObj) {
          inspectWebChannelStatusError(payloadObj);
          continue;
        }
        if (!Array.isArray(payload)) continue;
        if (payload.length === 1 && payload[0] === "close") {
          sawTerminal = true;
          continue;
        }
        for (const msg of payload) {
          const obj = asRecord(msg);
          if (!obj) continue;
          if (inspectWebChannelStatusError(obj)) continue;
          if ("complete" in obj) sawTerminal = true;
          const sr = asRecord(obj.sessionResponse);
          if (sr && (sr.disconnectConfirmed !== undefined || sr.reconnect !== undefined)) {
            sawTerminal = true;
          }
          const ev = asRecord(obj.event);
          if (!ev || typeof ev.payloadJson !== "string") continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(ev.payloadJson);
          } catch {
            continue;
          }
          const parsedObj = asRecord(parsed);
          if (!parsedObj) continue;
          const snap = extractGemFrameSnapshot(parsedObj);
          if (snap.conversationId) conversationId = snap.conversationId;
          if (snap.requestId) requestId = snap.requestId;
          if (snap.responseId) responseId = snap.responseId;
          if (snap.modelAttributionName) modelDisplay = snap.modelAttributionName;
          if (snap.resolvedModeCategory) resolvedModeCategory = snap.resolvedModeCategory;
          if (snap.thinkingLevel) thinkingLevel = snap.thinkingLevel;
          if (snap.sawCodeExecution) sawCodeExecution = true;
          if (snap.sawCannedError) sawCannedError = true;
          if (snap.errors.length > 0) {
            allErrors.push(...snap.errors);
            for (const errRec of snap.errors) {
              const code = Number(errRec.code ?? 0);
              const msgStr = String(errRec.message ?? "").toLowerCase();
              if (
                code === 401 ||
                code === 403 ||
                code === 1061 ||
                msgStr.includes("does not have permission") ||
                msgStr.includes("unauthenticated")
              ) {
                sawAuthError = true;
              }
            }
            sawTerminal = true;
          }
          if (TERMINAL_PHASES.has(snap.phase)) {
            sawTerminal = true;
          }
          if (snap.isResponseComplete) {
            sawResponseComplete = true;
          } else if (snap.phase === "STREAMING" && snap.text.length > bestText.length) {
            // New streaming text after a prior partial/complete resets the quiet settle check.
            sawResponseComplete = false;
          }

          let thoughtsChanged = false;
          for (const t of snap.thoughts) {
            if (!allThoughts.includes(t)) {
              allThoughts.push(t);
              thoughtsChanged = true;
            }
          }
          if (thoughtsChanged && options.onThought) {
            options.onThought(allThoughts.join("\n\n"));
          }

          if (snap.text.length > bestText.length) {
            const delta = snap.text.startsWith(bestText)
              ? snap.text.slice(emittedTextLen)
              : snap.text;
            bestText = snap.text;
            emittedTextLen = bestText.length;
            if (delta && options.onTextDelta) {
              options.onTextDelta(delta, bestText);
            }
          }
          options.onFrame?.(snap);
        }
      }
    }
  };

  // Step 2 & 3: Open streaming backchannel GET and immediately push forward POST in parallel.
  const backUrl =
    `${endpoint}?gsessionid=${encodeURIComponent(gsid)}&VER=8&RID=rpc&SID=${encodeURIComponent(sid)}` +
    `&AID=0&CI=0&TYPE=xmlhttp&%24httpHeaders=${encodedAuthHdrs}&t=1${authuserQs}`;
  const fwdUrl =
    `${endpoint}?gsessionid=${encodeURIComponent(gsid)}&VER=8&SID=${encodeURIComponent(sid)}` +
    `&RID=${baseRid + 1}&AID=0&%24httpHeaders=${encodedAuthHdrs}&t=1${authuserQs}`;
  const fwdBody =
    `count=2&ofs=0&req0___data__=${encodeURIComponent(req0)}&req1___data__=${encodeURIComponent(req1)}`;

  const idleTimeoutMs = options.idleTimeoutMs ?? 300_000;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let buf = "";
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let terminalGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let completeSettleTimer: ReturnType<typeof setTimeout> | null = null;
      let fwdFallbackTimer: ReturnType<typeof setTimeout> | null = null;
      let fwdSent = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearTimeout(idleTimer);
        if (terminalGraceTimer) clearTimeout(terminalGraceTimer);
        if (completeSettleTimer) clearTimeout(completeSettleTimer);
        if (fwdFallbackTimer) clearTimeout(fwdFallbackTimer);
        signal?.removeEventListener("abort", onAbort);
        backReq.destroy();
        if (err) reject(err);
        else resolve();
      };

      const dispatchForward = () => {
        if (fwdSent || settled) return;
        fwdSent = true;
        void gemHttpRequest(fwdUrl, {
          method: "POST",
          headers: formHeaders,
          body: fwdBody,
          signal,
          timeoutMs: 30_000,
        })
          .then((fwdRes) => {
            if (settled) return;
            if (fwdRes.status === 401 || fwdRes.status === 403) {
              finish(
                new AntigravitlyError(
                  "SESSION_EXPIRED",
                  `Gemini Web rejected request authentication (HTTP ${fwdRes.status}).`,
                ),
              );
            } else if (fwdRes.status < 200 || fwdRes.status >= 300) {
              finish(
                new AntigravitlyError(
                  "UPSTREAM_ERROR",
                  `Gemini Web forward request failed (HTTP ${fwdRes.status}).`,
                ),
              );
            }
          })
          .catch((err: unknown) => {
            if (!settled) {
              finish(
                err instanceof Error ? err : new AntigravitlyError("NETWORK_ERROR", String(err)),
              );
            }
          });
      };

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          finish(new AntigravitlyError("TIMEOUT", "Gemini Web stream timed out waiting for output."));
        }, idleTimeoutMs);
      };

      const onAbort = () => finish(new AntigravitlyError("TIMEOUT", "Request was canceled."));
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }

      resetIdle();

      const backReq = https.request(
        backUrl,
        {
          agent: gemHttpsAgent,
          method: "GET",
          headers: {
            "User-Agent": GEM_CHROME_UA,
            ...baseHeaders,
          },
          maxHeaderSize: 256 * 1024,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status === 401 || status === 403) {
            res.resume();
            finish(
              new AntigravitlyError(
                "SESSION_EXPIRED",
                `Gemini Web rejected streaming session (HTTP ${status}).`,
              ),
            );
            return;
          }
          // Backchannel HTTP 200 headers arrived: Google's listener is active — push forward POST now.
          dispatchForward();
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            resetIdle();
            buf += chunk;
            const parsed = parseWebChannelFrames(buf);
            buf = parsed.remainder;
            if (parsed.frames.length > 0) {
              consumeFrames(parsed.frames);
              if (sawTerminal) {
                if (completeSettleTimer) {
                  clearTimeout(completeSettleTimer);
                  completeSettleTimer = null;
                }
                if (bestText.trim().length > 0 && sawResponseComplete) {
                  finish();
                } else if (!terminalGraceTimer) {
                  terminalGraceTimer = setTimeout(() => finish(), 80);
                }
              } else if (sawResponseComplete && bestText.trim().length > 0) {
                // Google's BG3 WebChannel keeps the backchannel open after STATE_COMPLETE;
                // debounce 250ms so any immediate title/tail frame settles, then finish fast.
                if (completeSettleTimer) clearTimeout(completeSettleTimer);
                completeSettleTimer = setTimeout(() => finish(), 250);
              } else if (completeSettleTimer) {
                clearTimeout(completeSettleTimer);
                completeSettleTimer = null;
              }
            }
          });
          res.on("end", () => {
            if (buf.trim()) {
              const parsed = parseWebChannelFrames(buf);
              consumeFrames(parsed.frames);
            }
            finish();
          });
          res.on("error", (err) => finish(err));
        },
      );

      backReq.on("error", (err) => {
        if (!settled) finish(err);
      });
      backReq.end();

      // Safety fallback if backchannel delays sending HTTP response headers until first push.
      fwdFallbackTimer = setTimeout(() => dispatchForward(), 200);
    });
  } finally {
    // Auto-delete the exact created conversation so ephemeral agentic turns never clutter the Gemini app.
    if (options.autoDelete !== false && conversationId) {
      const targetConvId = conversationId;
      const deleteSourcePath = featureKey === "remy" ? "/agent" : "/app";
      const deleteNow = () => {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 10_000);
        return deleteGeminiWebConversation({
          conversationId: targetConvId,
          cookie,
          slot: authuser,
          snlm0e: state.snlm0e,
          bl: state.bl,
          fSid: state.f_sid,
          rpcPrefix: state.rpc_prefix,
          sourcePath: deleteSourcePath,
          signal: ctrl.signal,
        })
          .catch(() => false)
          .finally(() => clearTimeout(t));
      };
      // Fire immediate GzXR5e delete plus idempotent 3.5s and 12s sweeps for late-committed Remy
      // sidebar entries (blue-dot async agent tasks that finalize a few seconds after COMPLETED).
      if (options.awaitDelete) {
        await deleteNow();
      } else {
        void deleteNow();
      }
      for (const delayMs of [3500, 12_000]) {
        const sweep = setTimeout(() => {
          void deleteNow();
        }, delayMs);
        (sweep as unknown as { unref?: () => void }).unref?.();
      }
    }
  }

  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  if (sawAuthError && !bestText.trim()) {
    throw new AntigravitlyError(
      "SESSION_EXPIRED",
      "Gemini Web rejected the session token (code 1061 / permission denied). Auto-recovering login.",
    );
  }
  const ok = allErrors.length === 0 && bestText.trim().length > 0;

  return {
    ok,
    httpStatus: ok ? 200 : 502,
    text: bestText,
    thoughts: allThoughts.join("\n\n"),
    conversationId,
    requestId,
    responseId,
    modelDisplay,
    resolvedModeCategory,
    thinkingLevel,
    elapsedSeconds,
    sawCodeExecution,
    sawCannedError,
    errors: allErrors,
  };
}
