import { randomBytes } from "node:crypto";

export interface NormalizedToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ParsedToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface CompiledGatewayRequest {
  prompt: string;
  toolNonce: string | null;
  allowedToolNames: Set<string>;
  effort: string;
}

export interface CompileGatewayOptions {
  headerEffort?: string;
  /** Saves a base64 image to disk and returns its absolute local file path for text-only Gem transport. */
  saveBase64Image?: (mimeType: string, base64Data: string) => string | null;
}

function formatImagePlaceholder(
  urlOrData: string,
  mimeHint: string | undefined,
  saveBase64Image?: CompileGatewayOptions["saveBase64Image"],
): string {
  const trimmed = urlOrData.trim();
  const dataUriMatch = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (dataUriMatch) {
    const mimeType = dataUriMatch[1]!.trim();
    const base64 = dataUriMatch[2]!.trim();
    const savedPath = saveBase64Image?.(mimeType, base64);
    if (savedPath) {
      return `[Attached image saved at ${savedPath} (${mimeType}). Gemini Web text transport cannot inspect raw pixels directly; use local or MCP tools on this path if needed.]`;
    }
    return `[Attached image (${mimeType})]`;
  }
  if (mimeHint && !trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    const savedPath = saveBase64Image?.(mimeHint, trimmed);
    if (savedPath) {
      return `[Attached image saved at ${savedPath} (${mimeHint}). Gemini Web text transport cannot inspect raw pixels directly; use local or MCP tools on this path if needed.]`;
    }
    return `[Attached image (${mimeHint})]`;
  }
  return trimmed ? `[Attached image URL: ${trimmed}]` : "[Attached image]";
}

function stringifyContent(
  content: unknown,
  saveBase64Image?: CompileGatewayOptions["saveBase64Image"],
): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const obj = block as Record<string, unknown>;
    if (typeof obj.text === "string") {
      parts.push(obj.text);
    } else if (obj.type === "input_text" && typeof obj.text === "string") {
      parts.push(obj.text);
    } else if (obj.type === "output_text" && typeof obj.text === "string") {
      parts.push(obj.text);
    } else if (obj.type === "image_url") {
      const img = obj.image_url;
      const url =
        typeof img === "string"
          ? img
          : img && typeof img === "object" && typeof (img as Record<string, unknown>).url === "string"
            ? String((img as Record<string, unknown>).url)
            : "";
      parts.push(formatImagePlaceholder(url, undefined, saveBase64Image));
    } else if (obj.type === "input_image") {
      const url = typeof obj.image_url === "string" ? obj.image_url : "";
      parts.push(formatImagePlaceholder(url, undefined, saveBase64Image));
    } else if (obj.type === "image") {
      const source =
        obj.source && typeof obj.source === "object"
          ? (obj.source as Record<string, unknown>)
          : null;
      if (source && typeof source.data === "string") {
        const mime = typeof source.media_type === "string" ? source.media_type : "image/png";
        parts.push(formatImagePlaceholder(source.data, mime, saveBase64Image));
      } else if (typeof obj.data === "string") {
        const mime = typeof obj.mimeType === "string" ? obj.mimeType : "image/png";
        parts.push(formatImagePlaceholder(obj.data, mime, saveBase64Image));
      } else {
        parts.push("[Attached image]");
      }
    } else if (obj.type === "tool_result") {
      const inner = stringifyContent(obj.content, saveBase64Image);
      parts.push(`[Tool result ${String(obj.tool_use_id ?? "")}]\n${inner}`);
    } else if (obj.type === "tool_use") {
      parts.push(
        `[Tool call ${String(obj.name ?? "")} (${String(obj.id ?? "")})]\n${JSON.stringify(obj.input ?? {})}`,
      );
    }
  }
  return parts.join("\n").trim();
}

export function normalizeToolsList(rawTools: unknown): NormalizedToolDef[] {
  if (!Array.isArray(rawTools)) return [];
  const out: NormalizedToolDef[] = [];
  const seen = new Set<string>();
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const fn =
      obj.function && typeof obj.function === "object"
        ? (obj.function as Record<string, unknown>)
        : obj;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof fn.description === "string" ? fn.description.trim() : "";
    const params =
      (fn.parameters && typeof fn.parameters === "object"
        ? (fn.parameters as Record<string, unknown>)
        : fn.input_schema && typeof fn.input_schema === "object"
          ? (fn.input_schema as Record<string, unknown>)
          : { type: "object", properties: {} });
    out.push({ name, description, parameters: params });
  }
  return out;
}

export function makeToolTags(nonce: string): { open: string; close: string } {
  return {
    open: `<gem_tool_call_${nonce}>`,
    close: `</gem_tool_call_${nonce}>`,
  };
}

export function buildToolSystemInstruction(
  tools: readonly NormalizedToolDef[],
  nonce: string,
  toolChoice?: unknown,
  options: { cwd?: string } = {},
): string {
  const { open, close } = makeToolTags(nonce);
  const decls = tools
    .map((t) =>
      JSON.stringify({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.parameters,
      }),
    )
    .join("\n");

  const forcedName =
    toolChoice &&
    typeof toolChoice === "object" &&
    typeof (toolChoice as Record<string, unknown>).function === "object" &&
    typeof ((toolChoice as Record<string, unknown>).function as Record<string, unknown>).name === "string"
      ? String(((toolChoice as Record<string, unknown>).function as Record<string, unknown>).name)
      : typeof toolChoice === "object" &&
          toolChoice !== null &&
          typeof (toolChoice as Record<string, unknown>).name === "string"
        ? String((toolChoice as Record<string, unknown>).name)
        : null;

  const choiceRule =
    toolChoice === "required"
      ? "You MUST invoke at least one tool using the exact XML tag below."
      : forcedName
        ? `You MUST invoke the tool "${forcedName}" using the exact XML tag below.`
        : "When you need to read/edit files, search, or run commands, emit one or more tool call blocks using the exact XML tag below.";

  return [
    "=== CLIENT TOOLS (LOCAL DESKTOP HOST) ===",
    `ENVIRONMENT OVERRIDE: You are running inside a local desktop coding agent${options.cwd ? ` (working directory: ${options.cwd})` : ""}.`,
    "You HAVE direct access to the user's local computer, files, and shell exclusively through the client tools below.",
    "NEVER claim you cannot access or edit files on the user's computer, NEVER tell the user to upload files or edit them manually, and NEVER search Google Drive for local file paths.",
    choiceRule,
    `Format EVERY tool call strictly as: ${open}{"name":"<tool_name>","arguments":{...}}${close}`,
    "Rules:",
    "- Never execute built-in Python/code sandbox or fabricate tool results; emit the tool call block and stop immediately so the host executes it and returns [Tool Output].",
    "- Arguments MUST be valid JSON matching the tool schema.",
    "- Do NOT wrap tool call blocks inside markdown code fences.",
    "Available tools:",
    decls,
    "=== END CLIENT TOOLS ===",
  ].join("\n");
}

export const GEM_MAX_PROMPT_CHARS = 190_000;

export function compactTextMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 64) return text.slice(0, Math.max(1, maxChars));
  const omitted = text.length - maxChars;
  const marker = `\n...[truncated ${omitted} chars to fit Gemini 200,000-character limit]...\n`;
  const avail = Math.max(16, maxChars - marker.length);
  const head = Math.ceil(avail * 0.6);
  const tail = avail - head;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

/**
 * Fits an ordered list of prompt sections strictly within `maxChars` (default 190,000, safely
 * below Gemini Web's 200,000-character hard limit). Keeps `pinnedPrefixCount` leading sections
 * (e.g. tool XML protocol + nonce) intact and preserves the most recent trailing messages/outputs.
 */
export function fitPromptSectionsWithinLimit(
  sections: readonly string[],
  maxChars = GEM_MAX_PROMPT_CHARS,
  pinnedPrefixCount = 0,
): string {
  const clean = sections.map((s) => s.trim()).filter(Boolean);
  if (clean.length === 0) return "Hello";
  const joined = clean.join("\n\n");
  if (joined.length <= maxChars) return joined;

  const pinned = clean.slice(0, Math.min(pinnedPrefixCount, clean.length));
  const rest = clean.slice(pinned.length);
  const pinnedText = pinned.join("\n\n");
  const sepOverhead = pinnedText ? 2 : 0;
  let remaining = maxChars - pinnedText.length - sepOverhead;

  if (remaining <= 512 || rest.length === 0) {
    return compactTextMiddle(joined, maxChars);
  }

  const keptTail: string[] = [];
  let omittedCount = 0;
  const noticeReserve = 90;

  for (let i = rest.length - 1; i >= 0; i--) {
    const item = rest[i]!;
    const sep = keptTail.length > 0 ? 2 : 0;
    const reserveForNotice = i > 0 ? noticeReserve : 0;
    if (item.length + sep <= remaining - reserveForNotice) {
      keptTail.unshift(item);
      remaining -= item.length + sep;
    } else if (keptTail.length === 0) {
      // Always keep at least the newest message/output by middle-truncating it to fit.
      const budget = Math.max(256, remaining - reserveForNotice);
      keptTail.unshift(compactTextMiddle(item, budget));
      remaining = 0;
      omittedCount += i;
      break;
    } else {
      omittedCount += i + 1;
      break;
    }
  }

  const assembled = [
    ...pinned,
    ...(omittedCount > 0
      ? [`[...${omittedCount} earlier context block(s) omitted to stay within Gemini's 200,000-character limit...]`]
      : []),
    ...keptTail,
  ];
  const candidate = assembled.join("\n\n").trim() || "Hello";
  return candidate.length <= maxChars ? candidate : compactTextMiddle(candidate, maxChars);
}

function normalizeGatewayEffort(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "low" || lower === "medium" || lower === "high") return lower;
  if (lower === "xhigh" || lower === "max" || lower === "extra" || lower === "extended") {
    return "high";
  }
  return "high";
}

export function extractEffortFromBody(body: Record<string, unknown>, headerEffort?: string): string {
  if (headerEffort?.trim()) return normalizeGatewayEffort(headerEffort);
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort.trim()) {
    return normalizeGatewayEffort(body.reasoning_effort);
  }
  const reasoning = body.reasoning;
  if (reasoning && typeof reasoning === "object") {
    const eff = (reasoning as Record<string, unknown>).effort;
    if (typeof eff === "string" && eff.trim()) return normalizeGatewayEffort(eff);
  }
  const thinking = body.thinking;
  if (thinking && typeof thinking === "object") {
    const type = (thinking as Record<string, unknown>).type;
    if (type === "disabled") return "low";
  }
  return "high";
}

export function compileOpenAiChatRequest(
  body: Record<string, unknown>,
  effortOrOptions?: string | CompileGatewayOptions,
): CompiledGatewayRequest {
  const opts: CompileGatewayOptions =
    typeof effortOrOptions === "string"
      ? { headerEffort: effortOrOptions }
      : (effortOrOptions ?? {});
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = body.tool_choice === "none" ? [] : normalizeToolsList(body.tools);
  const nonce = tools.length > 0 ? randomBytes(4).toString("hex") : null;
  const allowedToolNames = new Set(tools.map((t) => t.name));

  const sections: string[] = [];
  if (nonce) {
    sections.push(buildToolSystemInstruction(tools, nonce, body.tool_choice));
  }

  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    const role = String(m.role ?? "user").trim().toLowerCase();
    const text = stringifyContent(m.content, opts.saveBase64Image);

    if (role === "system" || role === "developer") {
      if (text) sections.push(`[System]\n${text}`);
    } else if (role === "user") {
      if (text) sections.push(`[User]\n${text}`);
    } else if (role === "assistant") {
      const parts: string[] = [];
      if (text) parts.push(text);
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const tcObj = tc as Record<string, unknown>;
          const fn = (tcObj.function && typeof tcObj.function === "object"
            ? tcObj.function
            : tcObj) as Record<string, unknown>;
          const name = String(fn.name ?? "");
          const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          parts.push(`[Called tool ${name} (${String(tcObj.id ?? "")})]: ${args}`);
        }
      }
      if (parts.length > 0) sections.push(`[Assistant]\n${parts.join("\n")}`);
    } else if (role === "tool") {
      const callId = String(m.tool_call_id ?? "");
      const name = String(m.name ?? "");
      sections.push(`[Tool Output${name ? ` ${name}` : ""}${callId ? ` (${callId})` : ""}]\n${text}`);
    }
  }

  const prompt = fitPromptSectionsWithinLimit(sections, GEM_MAX_PROMPT_CHARS, nonce ? 1 : 0);
  return {
    prompt,
    toolNonce: nonce,
    allowedToolNames,
    effort: extractEffortFromBody(body, opts.headerEffort),
  };
}

export function compileOpenAiResponsesRequest(
  body: Record<string, unknown>,
  effortOrOptions?: string | CompileGatewayOptions,
): CompiledGatewayRequest {
  const opts: CompileGatewayOptions =
    typeof effortOrOptions === "string"
      ? { headerEffort: effortOrOptions }
      : (effortOrOptions ?? {});
  const tools = body.tool_choice === "none" ? [] : normalizeToolsList(body.tools);
  const nonce = tools.length > 0 ? randomBytes(4).toString("hex") : null;
  const allowedToolNames = new Set(tools.map((t) => t.name));

  const sections: string[] = [];
  if (nonce) {
    sections.push(buildToolSystemInstruction(tools, nonce, body.tool_choice));
  }
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    sections.push(`[System]\n${body.instructions.trim()}`);
  }

  const input = body.input;
  if (typeof input === "string") {
    sections.push(`[User]\n${input}`);
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        sections.push(`[User]\n${item}`);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const type = String(obj.type ?? "");
      if (type === "function_call") {
        sections.push(
          `[Assistant]\n[Called tool ${String(obj.name ?? "")} (${String(obj.call_id ?? obj.id ?? "")})]: ${String(obj.arguments ?? "{}")}`,
        );
      } else if (type === "function_call_output") {
        const outStr = typeof obj.output === "string" ? obj.output : JSON.stringify(obj.output ?? "");
        sections.push(`[Tool Output (${String(obj.call_id ?? "")})]\n${outStr}`);
      } else {
        const role = String(obj.role ?? "user").toLowerCase();
        const text = stringifyContent(obj.content, opts.saveBase64Image);
        if (!text) continue;
        const tag =
          role === "system" || role === "developer"
            ? "System"
            : role === "assistant"
              ? "Assistant"
              : "User";
        sections.push(`[${tag}]\n${text}`);
      }
    }
  }

  const prompt = fitPromptSectionsWithinLimit(sections, GEM_MAX_PROMPT_CHARS, nonce ? 1 : 0);
  return {
    prompt,
    toolNonce: nonce,
    allowedToolNames,
    effort: extractEffortFromBody(body, opts.headerEffort),
  };
}

export function compileAnthropicMessagesRequest(
  body: Record<string, unknown>,
  effortOrOptions?: string | CompileGatewayOptions,
): CompiledGatewayRequest {
  const opts: CompileGatewayOptions =
    typeof effortOrOptions === "string"
      ? { headerEffort: effortOrOptions }
      : (effortOrOptions ?? {});
  const tools = normalizeToolsList(body.tools);
  const nonce = tools.length > 0 ? randomBytes(4).toString("hex") : null;
  const allowedToolNames = new Set(tools.map((t) => t.name));

  const sections: string[] = [];
  if (nonce) {
    sections.push(buildToolSystemInstruction(tools, nonce, body.tool_choice));
  }
  const sysText = stringifyContent(body.system, opts.saveBase64Image);
  if (sysText) sections.push(`[System]\n${sysText}`);

  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (const raw of messages) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    const role = String(m.role ?? "user").toLowerCase();
    const text = stringifyContent(m.content, opts.saveBase64Image);
    if (text) {
      sections.push(`[${role === "assistant" ? "Assistant" : "User"}]\n${text}`);
    }
  }

  return {
    prompt: fitPromptSectionsWithinLimit(sections, GEM_MAX_PROMPT_CHARS, nonce ? 1 : 0),
    toolNonce: nonce,
    allowedToolNames,
    effort: extractEffortFromBody(body, opts.headerEffort),
  };
}

/**
 * Streaming parser that cleanly separates prose tokens from `<gem_tool_call_NONCE>...</gem_tool_call_NONCE>`
 * blocks with zero lag on normal prose and exact JSON extraction on tool calls.
 */
export class GemStreamingToolParser {
  private readonly openTag: string;
  private readonly closeTag: string;
  private readonly allowedNames: ReadonlySet<string>;
  private buffer = "";
  private insideCall = false;

  constructor(nonce: string, allowedNames: ReadonlySet<string>) {
    const tags = makeToolTags(nonce);
    this.openTag = tags.open;
    this.closeTag = tags.close;
    this.allowedNames = allowedNames;
  }

  private parseCallPayload(raw: string): ParsedToolCall | null {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    if (!cleaned) return null;
    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
      if (!name) return null;
      if (this.allowedNames.size > 0 && !this.allowedNames.has(name)) return null;
      const argsVal = parsed.arguments ?? parsed.input ?? {};
      const argumentsJson =
        typeof argsVal === "string" ? argsVal : JSON.stringify(argsVal ?? {});
      return {
        id: `call_${randomBytes(12).toString("hex")}`,
        name,
        argumentsJson,
      };
    } catch {
      return null;
    }
  }

  feed(chunk: string): { textDelta: string; toolCalls: ParsedToolCall[] } {
    if (!chunk) return { textDelta: "", toolCalls: [] };
    this.buffer += chunk;
    let textOut = "";
    const calls: ParsedToolCall[] = [];

    while (this.buffer.length > 0) {
      if (!this.insideCall) {
        const idx = this.buffer.indexOf(this.openTag);
        if (idx !== -1) {
          textOut += this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + this.openTag.length);
          this.insideCall = true;
          continue;
        }
        // Keep a short tail in case the opening tag is split across chunk boundaries.
        const keep = this.openTag.length - 1;
        if (this.buffer.length > keep) {
          const safeLen = this.buffer.length - keep;
          textOut += this.buffer.slice(0, safeLen);
          this.buffer = this.buffer.slice(safeLen);
        }
        break;
      } else {
        const idx = this.buffer.indexOf(this.closeTag);
        if (idx === -1) break;
        const inner = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + this.closeTag.length);
        this.insideCall = false;
        const call = this.parseCallPayload(inner);
        if (call) calls.push(call);
      }
    }

    return { textDelta: textOut, toolCalls: calls };
  }

  flush(): { textDelta: string; toolCalls: ParsedToolCall[] } {
    if (!this.buffer) return { textDelta: "", toolCalls: [] };
    if (this.insideCall) {
      const maybe = this.parseCallPayload(this.buffer);
      this.buffer = "";
      this.insideCall = false;
      return { textDelta: "", toolCalls: maybe ? [maybe] : [] };
    }
    const rest = this.buffer;
    this.buffer = "";
    return { textDelta: rest, toolCalls: [] };
  }
}
