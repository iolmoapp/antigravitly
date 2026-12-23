import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import type { GatewayModelInfo } from "../../shared/contracts";
import { AntigravitlyError } from "../errors";
import type { GemSessionState } from "./protocol";
import {
  compileAnthropicMessagesRequest,
  compileOpenAiChatRequest,
  compileOpenAiResponsesRequest,
  GemStreamingToolParser,
  type ParsedToolCall,
} from "./tool-bridge";
import { streamGemTurn } from "./transport";

export const GEM_GATEWAY_VERSION = "1.1.0";

export interface GemGatewayCredentials {
  accountId: string;
  email: string;
  cookie: string;
  state: GemSessionState;
}

export interface GemGatewayServerOptions {
  host: string;
  port: number;
  apiKey: string;
  attachmentsDir?: string;
  getCredentials: () => Promise<GemGatewayCredentials | null>;
  getModels: () => Promise<GatewayModelInfo[]>;
  onRecoverSession?: (accountId: string) => Promise<GemGatewayCredentials | null>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function sendSseEvent(res: http.ServerResponse, data: unknown, eventName?: string): void {
  if (res.writableEnded || res.destroyed) return;
  const prefix = eventName ? `event: ${eventName}\n` : "";
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  res.write(`${prefix}data: ${payload}\n\n`);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const MAX_BYTES = 16 * 1024 * 1024;
    req.on("data", (c: Buffer) => {
      bytes += c.length;
      if (bytes <= MAX_BYTES) chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function extractAuthToken(req: http.IncomingMessage, parsedUrl: URL): string {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m?.[1]) return m[1].trim();
  }
  const xApiKey = req.headers["x-api-key"] ?? req.headers["x-goog-api-key"];
  if (typeof xApiKey === "string" && xApiKey.trim()) return xApiKey.trim();
  return parsedUrl.searchParams.get("key")?.trim() ?? "";
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function createNativeGemGatewayServer(options: GemGatewayServerOptions) {
  let server: http.Server | null = null;
  let startedAt = Date.now();
  let activePort = options.port;
  let activeApiKey = options.apiKey;

  const saveBase64Image = (mimeType: string, base64Data: string): string | null => {
    if (!options.attachmentsDir) return null;
    try {
      const extMap: Record<string, string> = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/jpg": "jpg",
        "image/webp": "webp",
        "image/gif": "gif",
      };
      const ext = extMap[mimeType.split(";")[0]?.trim().toLowerCase() ?? ""] ?? "png";
      mkdirSync(options.attachmentsDir, { recursive: true, mode: 0o700 });
      const filePath = join(
        options.attachmentsDir,
        `gw-${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`,
      );
      writeFileSync(filePath, Buffer.from(base64Data, "base64"), { mode: 0o600 });
      return filePath;
    } catch {
      return null;
    }
  };

  async function executeWithAutoRecovery<T>(
    run: (creds: GemGatewayCredentials) => Promise<T>,
  ): Promise<T> {
    const creds = await options.getCredentials();
    if (!creds) {
      throw new AntigravitlyError(
        "SESSION_EXPIRED",
        "No connected Gemini Web account is available. Refresh or reconnect in Antigravitly.",
      );
    }
    try {
      return await run(creds);
    } catch (err) {
      if (
        err instanceof AntigravitlyError &&
        err.code === "SESSION_EXPIRED" &&
        options.onRecoverSession
      ) {
        const refreshed = await options.onRecoverSession(creds.accountId);
        if (refreshed) {
          return await run(refreshed);
        }
      }
      throw err;
    }
  }

  async function handleChatCompletions(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown>,
  ): Promise<void> {
    const rawModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "gemini-auto";
    const stream = body.stream === true;
    const headerEffort = typeof req.headers["x-gem-effort"] === "string"
      ? req.headers["x-gem-effort"]
      : typeof req.headers["x-agx-effort"] === "string"
        ? req.headers["x-agx-effort"]
        : undefined;
    const headerFeature = typeof req.headers["x-gem-feature-mode"] === "string"
      ? req.headers["x-gem-feature-mode"]
      : typeof req.headers["x-agx-feature-mode"] === "string"
        ? req.headers["x-agx-feature-mode"]
        : undefined;
    const featureMode =
      headerFeature === "remy" || headerFeature === "chat" ? headerFeature : "auto";

    const compiled = compileOpenAiChatRequest(body, { headerEffort, saveBase64Image });
    const completionId = `chatcmpl_${randomBytes(12).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });

    if (!stream) {
      const result = await executeWithAutoRecovery((creds) =>
        streamGemTurn({
          prompt: compiled.prompt,
          state: creds.state,
          cookie: creds.cookie,
          modelId: rawModel,
          effort: compiled.effort,
          featureMode,
          autoDelete: true,
          signal: abort.signal,
        }),
      );

      let contentText = result.text;
      let toolCalls: ParsedToolCall[] = [];
      if (compiled.toolNonce) {
        const parser = new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames);
        const a = parser.feed(result.text);
        const b = parser.flush();
        contentText = `${a.textDelta}${b.textDelta}`.trim();
        toolCalls = [...a.toolCalls, ...b.toolCalls];
      }

      const promptTokens = estimateTokens(compiled.prompt);
      const completionTokens = estimateTokens(result.text + result.thoughts);
      sendJson(res, 200, {
        id: completionId,
        object: "chat.completion",
        created,
        model: rawModel,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: toolCalls.length > 0 && !contentText ? null : contentText,
              ...(result.thoughts ? { reasoning_content: result.thoughts } : {}),
              ...(toolCalls.length > 0
                ? {
                    tool_calls: toolCalls.map((tc) => ({
                      id: tc.id,
                      type: "function",
                      function: { name: tc.name, arguments: tc.argumentsJson },
                    })),
                  }
                : {}),
            },
            finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
      return;
    }

    // Streaming SSE response
    let headersSent = false;
    const ensureSseHeaders = () => {
      if (headersSent) return;
      headersSent = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "*",
      });
      sendSseEvent(res, {
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: rawModel,
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
      });
    };

    const parser = compiled.toolNonce
      ? new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames)
      : null;
    let emittedThoughtsLen = 0;
    const collectedToolCalls: ParsedToolCall[] = [];

    const emitToolCalls = (calls: ParsedToolCall[]) => {
      for (const tc of calls) {
        const tcIndex = collectedToolCalls.length;
        collectedToolCalls.push(tc);
        ensureSseHeaders();
        sendSseEvent(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: rawModel,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: tcIndex,
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: tc.argumentsJson },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      }
    };

    const result = await executeWithAutoRecovery((creds) =>
      streamGemTurn({
        prompt: compiled.prompt,
        state: creds.state,
        cookie: creds.cookie,
        modelId: rawModel,
        effort: compiled.effort,
        featureMode,
        autoDelete: true,
        signal: abort.signal,
        onThought(fullThoughts) {
          if (fullThoughts.length <= emittedThoughtsLen) return;
          const delta = fullThoughts.slice(emittedThoughtsLen);
          emittedThoughtsLen = fullThoughts.length;
          ensureSseHeaders();
          sendSseEvent(res, {
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: rawModel,
            choices: [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }],
          });
        },
        onTextDelta(delta) {
          if (parser) {
            const parsed = parser.feed(delta);
            if (parsed.textDelta) {
              ensureSseHeaders();
              sendSseEvent(res, {
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: rawModel,
                choices: [{ index: 0, delta: { content: parsed.textDelta }, finish_reason: null }],
              });
            }
            if (parsed.toolCalls.length > 0) emitToolCalls(parsed.toolCalls);
          } else {
            ensureSseHeaders();
            sendSseEvent(res, {
              id: completionId,
              object: "chat.completion.chunk",
              created,
              model: rawModel,
              choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
            });
          }
        },
      }),
    );

    if (parser) {
      const tail = parser.flush();
      if (tail.textDelta) {
        ensureSseHeaders();
        sendSseEvent(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: rawModel,
          choices: [{ index: 0, delta: { content: tail.textDelta }, finish_reason: null }],
        });
      }
      if (tail.toolCalls.length > 0) emitToolCalls(tail.toolCalls);
    }

    ensureSseHeaders();
    const promptTokens = estimateTokens(compiled.prompt);
    const completionTokens = estimateTokens(result.text + result.thoughts);
    sendSseEvent(res, {
      id: completionId,
      object: "chat.completion.chunk",
      created,
      model: rawModel,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: collectedToolCalls.length > 0 ? "tool_calls" : "stop",
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    });
    sendSseEvent(res, "[DONE]");
    res.end();
  }

  async function handleResponses(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown>,
  ): Promise<void> {
    const rawModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "gemini-auto";
    const stream = body.stream === true;
    const headerEffort = typeof req.headers["x-gem-effort"] === "string"
      ? req.headers["x-gem-effort"]
      : typeof req.headers["x-agx-effort"] === "string"
        ? req.headers["x-agx-effort"]
        : undefined;
    const compiled = compileOpenAiResponsesRequest(body, { headerEffort, saveBase64Image });
    const responseId = `resp_${randomBytes(12).toString("hex")}`;
    const msgItemId = `msg_${randomBytes(10).toString("hex")}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });

    if (!stream) {
      const result = await executeWithAutoRecovery((creds) =>
        streamGemTurn({
          prompt: compiled.prompt,
          state: creds.state,
          cookie: creds.cookie,
          modelId: rawModel,
          effort: compiled.effort,
          featureMode: "auto",
          autoDelete: true,
          signal: abort.signal,
        }),
      );

      let outputText = result.text;
      let toolCalls: ParsedToolCall[] = [];
      if (compiled.toolNonce) {
        const parser = new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames);
        const a = parser.feed(result.text);
        const b = parser.flush();
        outputText = `${a.textDelta}${b.textDelta}`.trim();
        toolCalls = [...a.toolCalls, ...b.toolCalls];
      }

      const outputItems: unknown[] = [];
      if (outputText || toolCalls.length === 0) {
        outputItems.push({
          id: msgItemId,
          type: "message",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: outputText, annotations: [] }],
        });
      }
      for (const tc of toolCalls) {
        outputItems.push({
          id: `fc_${randomBytes(8).toString("hex")}`,
          type: "function_call",
          status: "completed",
          call_id: tc.id,
          name: tc.name,
          arguments: tc.argumentsJson,
        });
      }

      const inputTokens = estimateTokens(compiled.prompt);
      const outputTokens = estimateTokens(result.text + result.thoughts);
      sendJson(res, 200, {
        id: responseId,
        object: "response",
        created_at: createdAt,
        status: "completed",
        model: rawModel,
        output: outputItems,
        output_text: outputText,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
        },
      });
      return;
    }

    // Streaming OpenAI Responses SSE (used by Codex)
    let headersSent = false;
    let seq = 0;
    let messageItemOpened = false;
    let accumulatedText = "";
    const outputItems: unknown[] = [];

    const ensureHeaders = () => {
      if (headersSent) return;
      headersSent = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "*",
      });
      sendSseEvent(
        res,
        {
          type: "response.created",
          sequence_number: seq++,
          response: {
            id: responseId,
            object: "response",
            created_at: createdAt,
            status: "in_progress",
            model: rawModel,
            output: [],
          },
        },
        "response.created",
      );
    };

    const ensureMessageItem = () => {
      ensureHeaders();
      if (messageItemOpened) return;
      messageItemOpened = true;
      sendSseEvent(
        res,
        {
          type: "response.output_item.added",
          sequence_number: seq++,
          output_index: outputItems.length,
          item: {
            id: msgItemId,
            type: "message",
            status: "in_progress",
            role: "assistant",
            content: [],
          },
        },
        "response.output_item.added",
      );
      sendSseEvent(
        res,
        {
          type: "response.content_part.added",
          sequence_number: seq++,
          item_id: msgItemId,
          output_index: outputItems.length,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        },
        "response.content_part.added",
      );
    };

    const closeMessageItemIfOpen = () => {
      if (!messageItemOpened) return;
      messageItemOpened = false;
      const idx = outputItems.length;
      const doneItem = {
        id: msgItemId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: accumulatedText, annotations: [] }],
      };
      outputItems.push(doneItem);
      sendSseEvent(
        res,
        {
          type: "response.output_text.done",
          sequence_number: seq++,
          item_id: msgItemId,
          output_index: idx,
          content_index: 0,
          text: accumulatedText,
        },
        "response.output_text.done",
      );
      sendSseEvent(
        res,
        {
          type: "response.content_part.done",
          sequence_number: seq++,
          item_id: msgItemId,
          output_index: idx,
          content_index: 0,
          part: { type: "output_text", text: accumulatedText, annotations: [] },
        },
        "response.content_part.done",
      );
      sendSseEvent(
        res,
        {
          type: "response.output_item.done",
          sequence_number: seq++,
          output_index: idx,
          item: doneItem,
        },
        "response.output_item.done",
      );
    };

    const emitToolCalls = (calls: ParsedToolCall[]) => {
      for (const tc of calls) {
        closeMessageItemIfOpen();
        ensureHeaders();
        const idx = outputItems.length;
        const fcId = `fc_${randomBytes(8).toString("hex")}`;
        const fcItem = {
          id: fcId,
          type: "function_call",
          status: "completed",
          call_id: tc.id,
          name: tc.name,
          arguments: tc.argumentsJson,
        };
        outputItems.push(fcItem);
        sendSseEvent(
          res,
          {
            type: "response.output_item.added",
            sequence_number: seq++,
            output_index: idx,
            item: { ...fcItem, status: "in_progress", arguments: "" },
          },
          "response.output_item.added",
        );
        sendSseEvent(
          res,
          {
            type: "response.function_call_arguments.delta",
            sequence_number: seq++,
            item_id: fcId,
            output_index: idx,
            delta: tc.argumentsJson,
          },
          "response.function_call_arguments.delta",
        );
        sendSseEvent(
          res,
          {
            type: "response.function_call_arguments.done",
            sequence_number: seq++,
            item_id: fcId,
            output_index: idx,
            arguments: tc.argumentsJson,
          },
          "response.function_call_arguments.done",
        );
        sendSseEvent(
          res,
          {
            type: "response.output_item.done",
            sequence_number: seq++,
            output_index: idx,
            item: fcItem,
          },
          "response.output_item.done",
        );
      }
    };

    const parser = compiled.toolNonce
      ? new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames)
      : null;

    const emitText = (delta: string) => {
      if (!delta) return;
      ensureMessageItem();
      accumulatedText += delta;
      sendSseEvent(
        res,
        {
          type: "response.output_text.delta",
          sequence_number: seq++,
          item_id: msgItemId,
          output_index: outputItems.length,
          content_index: 0,
          delta,
        },
        "response.output_text.delta",
      );
    };

    const result = await executeWithAutoRecovery((creds) =>
      streamGemTurn({
        prompt: compiled.prompt,
        state: creds.state,
        cookie: creds.cookie,
        modelId: rawModel,
        effort: compiled.effort,
        featureMode: "auto",
        autoDelete: true,
        signal: abort.signal,
        onTextDelta(delta) {
          if (parser) {
            const parsed = parser.feed(delta);
            if (parsed.textDelta) emitText(parsed.textDelta);
            if (parsed.toolCalls.length > 0) emitToolCalls(parsed.toolCalls);
          } else {
            emitText(delta);
          }
        },
      }),
    );

    if (parser) {
      const tail = parser.flush();
      if (tail.textDelta) emitText(tail.textDelta);
      if (tail.toolCalls.length > 0) emitToolCalls(tail.toolCalls);
    }

    closeMessageItemIfOpen();
    ensureHeaders();
    const inputTokens = estimateTokens(compiled.prompt);
    const outputTokens = estimateTokens(result.text + result.thoughts);
    sendSseEvent(
      res,
      {
        type: "response.completed",
        sequence_number: seq++,
        response: {
          id: responseId,
          object: "response",
          created_at: createdAt,
          status: "completed",
          model: rawModel,
          output: outputItems,
          output_text: accumulatedText,
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          },
        },
      },
      "response.completed",
    );
    res.end();
  }

  async function handleAnthropicMessages(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: Record<string, unknown>,
  ): Promise<void> {
    const rawModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "gemini-auto";
    const compiled = compileAnthropicMessagesRequest(body, { saveBase64Image });
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });

    const result = await executeWithAutoRecovery((creds) =>
      streamGemTurn({
        prompt: compiled.prompt,
        state: creds.state,
        cookie: creds.cookie,
        modelId: rawModel,
        effort: compiled.effort,
        featureMode: "auto",
        autoDelete: true,
        signal: abort.signal,
      }),
    );

    let text = result.text;
    let toolCalls: ParsedToolCall[] = [];
    if (compiled.toolNonce) {
      const parser = new GemStreamingToolParser(compiled.toolNonce, compiled.allowedToolNames);
      const a = parser.feed(result.text);
      const b = parser.flush();
      text = `${a.textDelta}${b.textDelta}`.trim();
      toolCalls = [...a.toolCalls, ...b.toolCalls];
    }

    const contentBlocks: unknown[] = [];
    if (text) contentBlocks.push({ type: "text", text });
    for (const tc of toolCalls) {
      let inputObj: unknown = {};
      try {
        inputObj = JSON.parse(tc.argumentsJson);
      } catch {
        inputObj = {};
      }
      contentBlocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: inputObj });
    }
    if (contentBlocks.length === 0) contentBlocks.push({ type: "text", text: "" });

    sendJson(res, 200, {
      id: `msg_${randomBytes(12).toString("hex")}`,
      type: "message",
      role: "assistant",
      model: rawModel,
      content: contentBlocks,
      stop_reason: toolCalls.length > 0 ? "tool_use" : "end_turn",
      usage: {
        input_tokens: estimateTokens(compiled.prompt),
        output_tokens: estimateTokens(result.text),
      },
    });
  }

  async function routeRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Authorization, Content-Type, x-api-key, x-goog-api-key, x-gem-effort, x-gem-feature-mode, x-agx-effort, x-agx-feature-mode",
      });
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url || "/", `http://${options.host}:${activePort}`);
    const pathname = parsedUrl.pathname;

    if (req.method === "GET" && pathname === "/health") {
      const creds = await options.getCredentials().catch(() => null);
      sendJson(res, 200, {
        status: "ok",
        service: "gem-gateway",
        version: GEM_GATEWAY_VERSION,
        pid: process.pid,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
        baseUrl: `http://${options.host}:${activePort}`,
        openaiBaseUrl: `http://${options.host}:${activePort}/v1`,
        loggedIn: Boolean(creds),
      });
      return;
    }

    const token = extractAuthToken(req, parsedUrl);
    if (!token || token !== activeApiKey) {
      sendJson(res, 401, { error: { message: "Invalid or missing Gem gateway API key.", type: "auth_error" } });
      return;
    }

    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      const models = await options.getModels();
      const now = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: "list",
        data: models.map((m) => ({
          id: m.id,
          object: "model",
          created: now,
          owned_by: "gemini",
          displayName: m.label,
          reasoning: m.reasoning,
        })),
      });
      return;
    }

    if (req.method === "POST") {
      const rawBody = await readRequestBody(req);
      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(rawBody || "{}") as unknown;
        body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        sendJson(res, 400, { error: { message: "Invalid JSON request body." } });
        return;
      }

      if (pathname === "/v1/chat/completions" || pathname === "/chat/completions") {
        await handleChatCompletions(req, res, body);
        return;
      }
      if (pathname === "/v1/responses" || pathname === "/responses") {
        await handleResponses(req, res, body);
        return;
      }
      if (pathname === "/v1/messages" || pathname === "/messages") {
        await handleAnthropicMessages(req, res, body);
        return;
      }
    }

    sendJson(res, 404, { error: { message: `Unsupported route: ${req.method} ${pathname}` } });
  }

  return {
    async start(port = activePort, apiKey = activeApiKey): Promise<{ port: number }> {
      activePort = port;
      activeApiKey = apiKey;
      if (server) return { port: activePort };
      startedAt = Date.now();
      const srv = http.createServer((req, res) => {
        void routeRequest(req, res).catch((err: unknown) => {
          const status =
            err instanceof AntigravitlyError && err.code === "SESSION_EXPIRED"
              ? 401
              : err instanceof AntigravitlyError && err.code === "RATE_LIMITED"
                ? 429
                : err instanceof AntigravitlyError && err.code === "TIMEOUT"
                  ? 504
                  : 502;
          const message = err instanceof Error ? err.message : String(err);
          if (!res.headersSent) {
            sendJson(res, status, { error: { message, type: "gem_gateway_error" } });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
      });

      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(activePort, options.host, () => {
          srv.off("error", reject);
          resolve();
        });
      });
      server = srv;
      return { port: activePort };
    },

    async stop(): Promise<void> {
      const srv = server;
      server = null;
      if (!srv) return;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        setTimeout(resolve, 1500);
      });
    },

    isRunning(): boolean {
      return Boolean(server);
    },

    getPort(): number {
      return activePort;
    },

    getUptimeSeconds(): number | null {
      return server ? Math.floor((Date.now() - startedAt) / 1000) : null;
    },
  };
}
