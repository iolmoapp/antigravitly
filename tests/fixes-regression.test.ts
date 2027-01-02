import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { findSvgIconProblem } from "@getpaseo/plugin";
import {
  requireProviderCapabilities,
  type ProviderContent,
  type ProviderEvent,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccountManager, type AccountManagerDeps } from "../server/accounts";
import {
  createAntigravityManager,
  isUsableNodeBinary,
  resolveSystemNodeBin,
} from "../server/antigravity";
import {
  buildGeminiBrowserLoginUrl,
  getBrowserExecutableCandidates,
} from "../server/browsers";
import { AntigravitlyError } from "../server/errors";
import { resolveGemCommandSync } from "../server/gem";
import { checkCookieHealth } from "../server/gem/cookies";
import { buildCookieHeaderFromCdpCookies } from "../server/gem/persistent-profile";
import type { GemSessionState } from "../server/gem/protocol";
import {
  compileAnthropicMessagesRequest,
  compileOpenAiChatRequest,
  compileOpenAiResponsesRequest,
  GEM_MAX_PROMPT_CHARS,
} from "../server/gem/tool-bridge";
import { executeLocalTool } from "../server/gem/local-tools";
import { buildCodexModelCatalogJson } from "../server/harnesses";
import {
  applyOpenCodeModelNamingToJsonc,
  applyPiModelNamingToJson,
  buildOpenCodeModelNamingPluginSource,
  buildPiModelOrderExtensionSource,
  EXEMPT_EXACT_MODEL_NAMES,
  formatProviderModelName,
  pinExemptCodexCatalogModels,
} from "../server/model-naming";
import {
  createAntigravitlyProvider,
  MAX_AGENT_TOOL_ROUNDS,
  normalizeLegacyReplayMessageText,
  serializeProviderContent,
} from "../server/provider";
import { createSettingsStore } from "../server/settings";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function fakeExtractCookies(cookie = "__Secure-1PSID=ok; SAPISID=ok") {
  return vi.fn(async () => ({
    cookie,
    health: checkCookieHealth(cookie),
  }));
}

function makeGemState(email: string, slot: string): GemSessionState {
  return {
    logged_in: true,
    synced_at: new Date().toISOString(),
    email,
    authuser: slot,
    bl: "boq_test",
    api_key: "AIzaTest",
    f_sid: "123456",
    snlm0e: "SNlM0e_test",
    server_token: "tok_test",
    page_path: "/agent",
    agent_supported: true,
    account_locale: "en",
    rpc_prefix: slot === "0" ? "/_/BardChatUi" : `/u/${slot}/_/BardChatUi`,
    pa_host: "https://geminiweb-pa.clients6.google.com",
    available_models: [
      {
        id: "abcdef0123456789",
        title: "Neon",
        description: "Gemini Neon",
        mode_category: "MODE_CATEGORY_ULTRA",
      },
      {
        id: "1234567890abcdef",
        title: "Helium",
        description: "Gemini Helium",
        mode_category: "MODE_CATEGORY_PRO",
      },
    ],
  };
}

// Mirrors Attachly's & Forkly's exact `\n\n` boundary parser to guarantee cross-plugin compatibility.
const PROMPT_ATTACHMENT_BOUNDARY_RE =
  /(?:^|\n\n)(?=Workspace file: |Quoted from (?:assistant message|user message|conversation)(?: \(@quote-\d+\))?:\n)/g;

function extractLikeAttachlyAndForkly(
  displayText: string,
  providerPromptText: string,
): string[] {
  const clean = displayText.trim();
  const full = providerPromptText.trim();
  if (!full || full === clean) return [];
  const suffix = clean ? (full.startsWith(`${clean}\n\n`) ? full.slice(clean.length + 2) : "") : full;
  if (!suffix) return [];
  const starts: number[] = [];
  PROMPT_ATTACHMENT_BOUNDARY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROMPT_ATTACHMENT_BOUNDARY_RE.exec(suffix)) !== null) {
    const start = m.index + m[0].length;
    starts.push(start);
    PROMPT_ATTACHMENT_BOUNDARY_RE.lastIndex = start + 1;
  }
  if (starts.length === 0 || starts[0] !== 0) return [];
  return starts.map((s, idx) =>
    suffix.slice(s, idx + 1 < starts.length ? starts[idx + 1]! - 2 : suffix.length).trim(),
  );
}

describe("Node binary resolution & Antigravity wrap launcher", () => {
  it("rejects Electron / Paseo Helper binaries and resolves a standalone node binary", () => {
    expect(
      isUsableNodeBinary(
        "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)",
        "darwin",
      ),
    ).toBe(false);
    expect(isUsableNodeBinary("/Applications/Electron.app/Contents/MacOS/Electron", "darwin")).toBe(
      false,
    );

    const resolved = resolveSystemNodeBin({
      execPath:
        "/Applications/Paseo.app/Contents/Frameworks/Paseo Helper (Plugin).app/Contents/MacOS/Paseo Helper (Plugin)",
    });
    expect(resolved.toLowerCase()).not.toContain("paseo helper");
    expect(resolved.toLowerCase()).not.toContain("electron");
  });

  it("agy-wrap-launcher merges auth, SKILLsly config, MCPsly mcp_config.json, and restores real HOME", async () => {
    const root = await makeTempDir("antigravitly-wrap-");
    const dataRoot = join(root, "data");
    const realHome = join(root, "real-home");
    const isolatedHome = join(root, "iso-home");
    const authGeminiDir = join(isolatedHome, ".gemini");
    const skillslyGeminiDir = join(root, "skillsly-gemini");
    const mcpslyShadowDir = join(realHome, ".paseo", "plugin-data", "mcpsly", "shadow", "gemini", "config");
    const mergedDir = join(root, "merged-gemini");

    await mkdir(join(authGeminiDir, "antigravity-cli"), { recursive: true });
    await writeFile(join(authGeminiDir, "antigravity-cli", "oauth_creds.json"), '{"account":"iso"}\n');
    await mkdir(join(skillslyGeminiDir, "config", "skills", "demo"), { recursive: true });
    await writeFile(join(skillslyGeminiDir, "config", "skills", "demo", "SKILL.md"), "# Demo skill\n");
    await mkdir(mcpslyShadowDir, { recursive: true });
    await writeFile(join(mcpslyShadowDir, "mcp_config.json"), '{"mcpServers":{}}\n');
    // Enable mcpsly in a fake Paseo plugins config under realHome
    await mkdir(join(realHome, ".paseo"), { recursive: true });
    await writeFile(
      join(realHome, ".paseo", "config.json"),
      JSON.stringify({ plugins: { mcpsly: { enabled: true } } }),
    );

    const settingsStore = createSettingsStore(dataRoot);
    const agyManager = createAntigravityManager(dataRoot, settingsStore);
    const { nodeBin, wrapScript } = await agyManager.ensureAgyWrapLauncher();

    expect(nodeBin.toLowerCase()).not.toContain("paseo helper");

    // Fake `agy` command that dumps its resolved env + argv as JSON.
    const fakeAgy = join(root, "agy");
    await writeFile(
      fakeAgy,
      `#!/usr/bin/env node\nconsole.log(JSON.stringify({ argv: process.argv.slice(2), home: process.env.HOME, authToken: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE }));\n`,
      { mode: 0o755 },
    );
    await chmod(fakeAgy, 0o755);

    const { stdout } = await execFileAsync(
      nodeBin,
      [
        wrapScript,
        "--auth-gemini-dir",
        authGeminiDir,
        "--merged-dir",
        mergedDir,
        fakeAgy,
        "acp",
      ],
      {
        env: {
          ...process.env,
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
          PASEO_HOME: join(realHome, ".paseo"),
          PASEO_AGY_REAL_HOME: realHome,
          PASEO_AGY_GEMINI_DIR: skillslyGeminiDir,
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        },
      },
    );

    const report = JSON.parse(stdout.trim()) as {
      argv: string[];
      home: string;
      authToken: string;
    };

    // Child process received real HOME (so git/ssh/gh/MCPs work) AND --gemini-dir pointing at mergedDir.
    expect(report.home).toBe(realHome);
    expect(report.authToken).toBe("1");
    expect(report.argv).toEqual(["acp", "--gemini-dir", mergedDir]);

    // Merged dir contains auth token, SKILLsly skills, and MCPsly shadow mcp_config.json.
    const oauthContent = await readFile(join(mergedDir, "antigravity-cli", "oauth_creds.json"), "utf8");
    expect(oauthContent).toContain('"iso"');
    const skillContent = await readFile(join(mergedDir, "config", "skills", "demo", "SKILL.md"), "utf8");
    expect(skillContent).toContain("Demo skill");
    const mcpConfig = await readFile(join(mergedDir, "config", "mcp_config.json"), "utf8");
    expect(JSON.parse(mcpConfig)).toEqual({ mcpServers: {} });
  });
});

describe("prompt.image capability, local image materialization & Attachly/Forkly formatting", () => {
  it("formats text + Workspace file + Quote with \\n\\n and omits image/file tags from displayText", () => {
    const parts: ProviderContent[] = [
      { type: "text", text: "Please inspect these files and screenshot" },
      {
        type: "text",
        mimeType: "text/plain",
        title: "provider.ts",
        text: "Workspace file: server/provider.ts\nLines: 10-25",
      },
      {
        type: "text",
        mimeType: "text/plain",
        title: "Quote #1",
        text: "Quoted from assistant message (@quote-1):\nPrevious reasoning line",
      },
      {
        type: "image",
        mimeType: "image/png",
        data: Buffer.from("fake-png").toString("base64"),
      },
      {
        type: "uploaded_file",
        id: "f1",
        fileName: "notes.pdf",
        mimeType: "application/pdf",
        size: 1200,
        path: "/tmp/notes.pdf",
      },
    ];

    const savedImages = new Map([
      [3, { path: "/tmp/attachments/turn-1-image-1.png", bytes: 8, mimeType: "image/png" }],
    ]);

    const { displayText, promptText } = serializeProviderContent(parts, savedImages);

    // Clean `\n\n` separation matching Attachly & Forkly suffix parser, with NO trailing `[File: ...]` or `[Attached image]`
    expect(displayText).toBe(
      "Please inspect these files and screenshot\n\nWorkspace file: server/provider.ts\nLines: 10-25\n\nQuoted from assistant message (@quote-1):\nPrevious reasoning line",
    );
    expect(extractLikeAttachlyAndForkly("Please inspect these files and screenshot", displayText)).toEqual([
      "Workspace file: server/provider.ts\nLines: 10-25",
      "Quoted from assistant message (@quote-1):\nPrevious reasoning line",
    ]);

    // Model promptText carries exact local image path & uploaded file path + honest transport note
    expect(promptText).toContain("/tmp/attachments/turn-1-image-1.png");
    expect(promptText).toContain("/tmp/notes.pdf");
    expect(promptText).toContain("does not directly ingest raw image bytes");
  });

  it("normalizes legacy single-newline persisted Gemini sessions on replay", () => {
    const legacy =
      "hello there\nWorkspace file: /Users/test/Desktop/plugins.rtf\nQuoted from assistant message (@quote-1):\nfoo bar";
    const normalized = normalizeLegacyReplayMessageText(legacy);
    expect(normalized).toBe(
      "hello there\n\nWorkspace file: /Users/test/Desktop/plugins.rtf\n\nQuoted from assistant message (@quote-1):\nfoo bar",
    );
    expect(extractLikeAttachlyAndForkly("hello there", normalized)).toEqual([
      "Workspace file: /Users/test/Desktop/plugins.rtf",
      "Quoted from assistant message (@quote-1):\nfoo bar",
    ]);
  });

  it("handles image-only prompts without losing display text or throwing capability errors", async () => {
    const root = await makeTempDir("antigravitly-provider-");
    const dataRoot = join(root, "data");
    const sessionsDir = join(dataRoot, "sessions");
    const settingsStore = createSettingsStore(dataRoot);
    let capturedPrompt = "";

    const fakeDeps: Partial<AccountManagerDeps> = {
      extractChromiumGoogleCookies: fakeExtractCookies(),
      syncGeminiSessionState: vi.fn(async ({ slot }) => makeGemState("user@gmail.com", slot)),
      streamGemTurn: vi.fn(async (opts) => {
        capturedPrompt = opts.prompt;
        opts.onTextDelta?.("Seen the path.", "Seen the path.");
        return {
          ok: true,
          httpStatus: 200,
          text: "Seen the path.",
          thoughts: "",
          conversationId: "c_12345678",
          requestId: "r_12345678",
          responseId: "rc_12345678",
          modelDisplay: "Neon",
          resolvedModeCategory: "MODE_CATEGORY_ULTRA",
          thinkingLevel: "THINKING_LEVEL_EXTENDED",
          elapsedSeconds: 0.2,
          sawCodeExecution: false,
          sawCannedError: false,
          errors: [],
        };
      }),
    };

    const accounts = createAccountManager(dataRoot, settingsStore, fakeDeps);
    await accounts.connectBrowserAccounts({
      browser: "chrome",
      browserName: "Google Chrome",
      profileDir: "Default",
      profileName: "Default",
      selections: [{ email: "user@gmail.com", slot: "0", label: "User" }],
    });

    const provider = createAntigravitlyProvider(accounts, settingsStore, sessionsDir);
    const conn = await provider.registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.image", "session.configure", "session.persistence", "permission"],
    });

    // Paseo's own SDK capability check must accept a `session.prompt` with an `image` part without throwing!
    expect(() =>
      requireProviderCapabilities(conn.capabilities, {
        type: "session.prompt",
        sessionId: "sess-1",
        prompt: {
          clientMessageId: "cm-cap",
          delivery: "auto",
          input: {
            type: "message",
            content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
          },
        },
      }),
    ).not.toThrow();

    const events: ProviderEvent[] = [];
    conn.onEvent((ev) => events.push(ev));

    await conn.send({
      type: "session.open",
      requestId: "req-open",
      sessionId: "sess-1",
      config: {
        cwd: root,
        env: {},
        mcpServers: {},
        mode: "chat",
        persist: true,
        settings: {},
      },
      history: "skip",
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "session.ready" && e.sessionId === "sess-1")).toBe(true);
    });

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await conn.send({
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "cm-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "What is in this screenshot?" },
            {
              type: "text",
              mimeType: "text/plain",
              title: "app.ts",
              text: "Workspace file: src/app.ts",
            },
            {
              type: "image",
              mimeType: "image/png",
              data: pngBytes.toString("base64"),
            },
          ],
        },
      },
    });

    // Wait for turn completion event.
    await vi.waitFor(() => {
      const turnEv = events.find(
        (e) => e.type === "session.turn" && (e.state === "completed" || e.state === "failed"),
      );
      expect(turnEv).toMatchObject({ type: "session.turn", state: "completed" });
    });

    // Prompt sent to Gemini Web includes the materialized PNG path on disk and PNG magic bytes match.
    const pathMatch = /Attached image saved at ([^\s(]+\.png)/.exec(capturedPrompt);
    expect(pathMatch?.[1]).toBeTruthy();
    const savedOnDisk = await readFile(pathMatch![1]!);
    expect(savedOnDisk.equals(pngBytes)).toBe(true);

    // Emitted user_message timeline item preserves clean `\n\n` Attachly delimiter without image noise.
    const userItem = events.find(
      (e) => e.type === "timeline.item" && e.item.type === "user_message",
    );
    expect(userItem && userItem.type === "timeline.item" && userItem.item.type === "user_message").toBe(
      true,
    );
    if (userItem && userItem.type === "timeline.item" && userItem.item.type === "user_message") {
      expect(userItem.item.text).toBe("What is in this screenshot?\n\nWorkspace file: src/app.ts");
    }

    // Also verify replaying a legacy single-`\n` session file normalizes it to `\n\n` for Forkly/Attachly.
    const legacyKey = randomUUID();
    await writeFile(
      join(sessionsDir, `${legacyKey}.json`),
      JSON.stringify({
        accountId: (await accounts.list()).accounts[0]!.id,
        modelId: "abcdef0123456789",
        mode: "chat",
        effort: "high",
        messages: [
          {
            id: "user:legacy-1",
            role: "user",
            text: "hi\nWorkspace file: /Users/test/Desktop/plugins.rtf",
          },
          {
            id: "assistant:legacy-1",
            role: "assistant",
            text: "Hello!",
          },
        ],
      }),
    );

    const replayEvents: ProviderEvent[] = [];
    conn.onEvent((ev) => replayEvents.push(ev));
    await conn.send({
      type: "session.open",
      requestId: "req-replay",
      sessionId: "sess-replay",
      persistence: { version: 1, data: legacyKey },
      config: {
        cwd: root,
        env: {},
        mcpServers: {},
        mode: "chat",
        persist: true,
        settings: {},
      },
      history: "replay",
    });

    await vi.waitFor(() => {
      expect(
        replayEvents.some((e) => e.type === "session.ready" && e.sessionId === "sess-replay"),
      ).toBe(true);
    });

    const replayedUser = replayEvents.find(
      (e) =>
        e.type === "timeline.item" &&
        e.sessionId === "sess-replay" &&
        e.item.type === "user_message",
    );
    expect(
      replayedUser &&
        replayedUser.type === "timeline.item" &&
        replayedUser.item.type === "user_message"
        ? replayedUser.item.text
        : "",
    ).toBe("hi\n\nWorkspace file: /Users/test/Desktop/plugins.rtf");

    await conn.close();
    await accounts.close();
  });

  it("compiles image blocks into local file paths for OpenAI Chat, OpenAI Responses, and Anthropic gateways", () => {
    const saved: string[] = [];
    const saveBase64Image = (mimeType: string, b64: string) => {
      const p = `/tmp/gw-img-${saved.length + 1}.${mimeType.split("/")[1] ?? "png"}`;
      saved.push(`${p}:${b64.length}`);
      return p;
    };

    const sampleB64 = Buffer.from("img-data").toString("base64");

    const chat = compileOpenAiChatRequest(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Check screenshot" },
              { type: "image_url", image_url: { url: `data:image/png;base64,${sampleB64}` } },
            ],
          },
        ],
      },
      { saveBase64Image },
    );
    expect(chat.prompt).toContain("/tmp/gw-img-1.png");

    const resp = compileOpenAiResponsesRequest(
      {
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Check input_image" },
              { type: "input_image", image_url: `data:image/jpeg;base64,${sampleB64}` },
            ],
          },
        ],
      },
      { saveBase64Image },
    );
    expect(resp.prompt).toContain("/tmp/gw-img-2.jpeg");

    const anth = compileAnthropicMessagesRequest(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Check anthropic image" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/webp", data: sampleB64 },
              },
            ],
          },
        ],
      },
      { saveBase64Image },
    );
    expect(anth.prompt).toContain("/tmp/gw-img-3.webp");
  });

  it("caps oversized prompts under 200,000 chars in provider multi-turn/huge-system and all gateway compilers", async () => {
    // 1. Gateway compilers (OpenAI Chat, OpenAI Responses, Anthropic) never exceed GEM_MAX_PROMPT_CHARS.
    const chat = compileOpenAiChatRequest({
      tools: [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }],
      messages: [
        { role: "system", content: "S".repeat(90_000) },
        { role: "user", content: "Old message " + "A".repeat(120_000) },
        { role: "assistant", content: "Old reply " + "B".repeat(120_000) },
        { role: "user", content: "Final critical instruction" },
      ],
    });
    expect(chat.prompt.length).toBeLessThanOrEqual(GEM_MAX_PROMPT_CHARS);
    expect(chat.prompt).toContain(`<gem_tool_call_${chat.toolNonce}>`);
    expect(chat.prompt).toContain("Final critical instruction");

    const resp = compileOpenAiResponsesRequest({
      instructions: "I".repeat(120_000),
      input: [{ role: "user", content: "U".repeat(140_000) + "\nTAIL_MARKER" }],
    });
    expect(resp.prompt.length).toBeLessThanOrEqual(GEM_MAX_PROMPT_CHARS);
    expect(resp.prompt).toContain("TAIL_MARKER");

    const anth = compileAnthropicMessagesRequest({
      system: "SYS".repeat(40_000),
      messages: [
        { role: "user", content: "M".repeat(160_000) },
        { role: "user", content: "LAST_ANTH_TURN" },
      ],
    });
    expect(anth.prompt.length).toBeLessThanOrEqual(GEM_MAX_PROMPT_CHARS);
    expect(anth.prompt).toContain("LAST_ANTH_TURN");

    // 2. Native Gemini provider compacts 280,000+ chars of systemPrompt + promptText safely without PROMPT_REJECTED.
    const root = await makeTempDir("antigravitly-budget-");
    const dataRoot = join(root, "data");
    const sessionsDir = join(dataRoot, "sessions");
    const settingsStore = createSettingsStore(dataRoot);
    let capturedPrompt = "";

    const accounts = createAccountManager(dataRoot, settingsStore, {
      extractChromiumGoogleCookies: fakeExtractCookies(),
      syncGeminiSessionState: vi.fn(async ({ slot }) => makeGemState("budget@gmail.com", slot)),
      streamGemTurn: vi.fn(async (opts) => {
        capturedPrompt = opts.prompt;
        opts.onTextDelta?.("Compacted OK.", "Compacted OK.");
        return {
          ok: true,
          httpStatus: 200,
          text: "Compacted OK.",
          thoughts: "",
          conversationId: "c_budget123",
          requestId: "r_budget123",
          responseId: "rc_budget123",
          modelDisplay: "Neon",
          resolvedModeCategory: "MODE_CATEGORY_ULTRA",
          thinkingLevel: "THINKING_LEVEL_EXTENDED",
          elapsedSeconds: 0.1,
          sawCodeExecution: false,
          sawCannedError: false,
          errors: [],
        };
      }),
    });

    await accounts.connectBrowserAccounts({
      browser: "chrome",
      browserName: "Google Chrome",
      profileDir: "Default",
      profileName: "Default",
      selections: [{ email: "budget@gmail.com", slot: "0", label: "Budget" }],
    });

    const provider = createAntigravitlyProvider(accounts, settingsStore, sessionsDir);
    const conn = await provider.registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.image", "session.configure", "session.persistence", "permission"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((ev) => events.push(ev));

    await conn.send({
      type: "session.open",
      requestId: "req-open-budget",
      sessionId: "sess-budget",
      config: {
        cwd: root,
        env: {},
        mcpServers: {},
        mode: "full-access",
        systemPrompt: "SYSTEM_CONTEXT_".repeat(12_000), // 180,000 chars
        persist: true,
        settings: {},
      },
      history: "skip",
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "session.ready" && e.sessionId === "sess-budget")).toBe(true);
    });

    // Also verify session.configure gracefully normalizes legacy "xhigh" -> "high" instead of throwing.
    await conn.send({
      type: "session.configure",
      requestId: "req-cfg-xhigh",
      sessionId: "sess-budget",
      changes: { thinkingOption: "xhigh" },
    });
    await vi.waitFor(() => {
      expect(
        events.some(
          (e) =>
            e.type === "session.config" &&
            e.sessionId === "sess-budget" &&
            e.config.thinkingOption === "high",
        ),
      ).toBe(true);
    });

    await conn.send({
      type: "session.prompt",
      sessionId: "sess-budget",
      prompt: {
        clientMessageId: "cm-huge",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "text", text: "USER_PAYLOAD_".repeat(12_000) + "\nEND_USER_MARKER" }], // 156,000+ chars
        },
      },
    });

    await vi.waitFor(() => {
      const turnEv = events.find(
        (e) => e.type === "session.turn" && e.sessionId === "sess-budget" && (e.state === "completed" || e.state === "failed"),
      );
      expect(turnEv).toMatchObject({ type: "session.turn", state: "completed" });
    });

    expect(capturedPrompt.length).toBeGreaterThan(0);
    expect(capturedPrompt.length).toBeLessThanOrEqual(GEM_MAX_PROMPT_CHARS);
    expect(capturedPrompt).toContain("=== CLIENT TOOLS (LOCAL DESKTOP HOST) ===");
    expect(capturedPrompt).toContain("END_USER_MARKER");

    await conn.close();
    await accounts.close();
  });
});

describe("Reconnect browser-login fallback, slot-shift recovery & strict account isolation", () => {
  it("builds AccountChooser login URL and platform browser executable candidates", () => {
    expect(buildGeminiBrowserLoginUrl("info.adsvantedge@gmail.com")).toBe(
      "https://accounts.google.com/AccountChooser?Email=info.adsvantedge%40gmail.com&continue=https%3A%2F%2Fgemini.google.com%2Fapp",
    );
    expect(buildGeminiBrowserLoginUrl("   ")).toBe("https://gemini.google.com/app");

    const macChrome = getBrowserExecutableCandidates("chrome", {
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
    });
    expect(macChrome[0]).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");

    const linuxChrome = getBrowserExecutableCandidates("chrome", {
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
    });
    expect(linuxChrome).toContain("/usr/bin/google-chrome-stable");
  });

  it("launches browser login fallback when automatic reconnect fails, then completes on checkOnly poll", async () => {
    const root = await makeTempDir("antigravitly-reconnect-");
    const settingsStore = createSettingsStore(root);
    let sessionAlive = true;

    const launchMock = vi.fn(async () => true);
    const deps: Partial<AccountManagerDeps> = {
      extractChromiumGoogleCookies: fakeExtractCookies(),
      syncGeminiSessionState: vi.fn(async ({ slot }) => {
        if (!sessionAlive) {
          throw new AntigravitlyError(
            "SESSION_EXPIRED",
            "Gemini Web redirected to sign-in. Refresh or reconnect this Google account.",
          );
        }
        return makeGemState("info.adsvantedge@gmail.com", slot);
      }),
      probeSignedInSlots: vi.fn(async () =>
        sessionAlive
          ? [
              {
                email: "info.adsvantedge@gmail.com",
                canonicalEmail: "infoadsvantedge@gmail.com",
                slot: "3",
              },
            ]
          : [],
      ),
      rotateGoogleCookies: vi.fn(async (cookie) => ({
        ok: true,
        status: 200,
        cookie,
        changed: false,
      })),
      discoverInstalledBrowsers: vi.fn(async () => []),
      launchBrowserProfileUrl: launchMock,
    };

    const accounts = createAccountManager(root, settingsStore, deps);
    const [connected] = await accounts.connectBrowserAccounts({
      browser: "chrome",
      browserName: "Google Chrome",
      profileDir: "Default",
      profileName: "Default",
      selections: [{ email: "info.adsvantedge@gmail.com", slot: "3", label: "info.adsvantedge" }],
    });

    // Simulate expired Google session where Chrome redirects to sign-in.
    sessionAlive = false;
    const failed = await accounts.reconnect(connected!.id);
    expect(failed.reconnected).toBe(false);
    expect(failed.needsBrowserLogin).toBe(true);
    expect(failed.launchedBrowser).toBe(true);
    expect(failed.loginUrl).toBe(buildGeminiBrowserLoginUrl("info.adsvantedge@gmail.com"));
    expect(failed.account.health).toBe("expired");
    expect(launchMock).toHaveBeenCalledTimes(1);
    expect(launchMock).toHaveBeenCalledWith(
      "chrome",
      "Default",
      buildGeminiBrowserLoginUrl("info.adsvantedge@gmail.com"),
    );

    // Polling with checkOnly: true MUST NOT re-launch the browser while still expired.
    const stillExpired = await accounts.reconnect(connected!.id, { checkOnly: true });
    expect(stillExpired.reconnected).toBe(false);
    expect(stillExpired.needsBrowserLogin).toBe(true);
    expect(stillExpired.launchedBrowser).toBe(false);
    expect(launchMock).toHaveBeenCalledTimes(1);

    // User finishes browser sign-in -> next checkOnly poll reconnects automatically!
    sessionAlive = true;
    const recovered = await accounts.reconnect(connected!.id, { checkOnly: true });
    expect(recovered.reconnected).toBe(true);
    expect(recovered.needsBrowserLogin).toBe(false);
    expect(recovered.loginUrl).toBeNull();
    expect(recovered.account.connected).toBe(true);

    await accounts.close();
  });

  it("auto-recovers when a Google account shifts authuser slot (e.g. u/3 -> u/1)", async () => {
    const root = await makeTempDir("antigravitly-slotshift-");
    const settingsStore = createSettingsStore(root);
    let currentSlot = "3";

    const deps: Partial<AccountManagerDeps> = {
      extractChromiumGoogleCookies: fakeExtractCookies(),
      syncGeminiSessionState: vi.fn(async ({ slot }) => {
        if (slot !== currentSlot) {
          throw new AntigravitlyError("SESSION_EXPIRED", "Redirected on old slot");
        }
        return makeGemState("shift.test@gmail.com", slot);
      }),
      probeSignedInSlots: vi.fn(async () => [
        {
          email: "shift.test@gmail.com",
          canonicalEmail: "shifttest@gmail.com",
          slot: currentSlot,
        },
      ]),
      rotateGoogleCookies: vi.fn(async (cookie) => ({
        ok: true,
        status: 200,
        cookie,
        changed: false,
      })),
      discoverInstalledBrowsers: vi.fn(async () => []),
      launchBrowserProfileUrl: vi.fn(async () => false),
    };

    const accounts = createAccountManager(root, settingsStore, deps);
    const [acc] = await accounts.connectBrowserAccounts({
      browser: "chrome",
      browserName: "Google Chrome",
      profileDir: "Default",
      profileName: "Default",
      selections: [{ email: "shift.test@gmail.com", slot: "3" }],
    });
    expect(acc!.source.slot).toBe("3");

    // Account shifted to slot u/1 in Chrome.
    currentSlot = "1";
    const reconnected = await accounts.reconnect(acc!.id);
    expect(reconnected.reconnected).toBe(true);
    expect(reconnected.needsBrowserLogin).toBe(false);
    expect(reconnected.account.source.slot).toBe("1");

    await accounts.close();
  });

  it("strict credential lookup never falls back to another Google account when target is expired", async () => {
    const root = await makeTempDir("antigravitly-strict-");
    const settingsStore = createSettingsStore(root);

    const deps: Partial<AccountManagerDeps> = {
      extractChromiumGoogleCookies: fakeExtractCookies(),
      syncGeminiSessionState: vi.fn(async ({ slot }) =>
        makeGemState(slot === "0" ? "first@gmail.com" : "second@gmail.com", slot),
      ),
    };

    const accounts = createAccountManager(root, settingsStore, deps);
    const [first, second] = await accounts.connectBrowserAccounts({
      browser: "chrome",
      browserName: "Google Chrome",
      profileDir: "Default",
      profileName: "Default",
      selections: [
        { email: "first@gmail.com", slot: "0" },
        { email: "second@gmail.com", slot: "1" },
      ],
    });

    await accounts.disconnect(first!.id);

    // Non-strict falls back to second connected account.
    const nonStrict = await accounts.getAccountCredentials(first!.id);
    expect(nonStrict?.accountId).toBe(second!.id);

    // Strict returns null instead of leaking/billing the wrong Google account!
    const strict = await accounts.getAccountCredentials(first!.id, { strict: true });
    expect(strict).toBeNull();

    await accounts.close();
  });

  it("resolveGemCommandSync resolves an existing executable under ~/.local/bin", async () => {
    const fakeHome = await makeTempDir("antigravitly-gem-cmd-");
    const binDir = join(fakeHome, ".local", "bin");
    const gemPath = join(binDir, "gem");
    await mkdir(binDir, { recursive: true });
    await writeFile(gemPath, "#!/bin/sh\necho gem\n", { mode: 0o755 });
    await chmod(gemPath, 0o755);

    const cmd = resolveGemCommandSync({
      platform: "darwin",
      homeDir: fakeHome,
      env: {},
    });
    expect(cmd).toEqual([gemPath]);
    expect((await stat(gemPath)).isFile()).toBe(true);
    expect(await realpath(gemPath)).toBeTruthy();
  });
});

describe("v1.0.9 icon color, long-running Gemini resilience & session recovery", () => {
  it("assets/gemini.svg passes Paseo validation and uses clean currentColor fill matching Paseo builtin provider icons", async () => {
    const svgPath = join(import.meta.dirname, "..", "assets", "gemini.svg");
    const svg = await readFile(svgPath, "utf8");
    expect(findSvgIconProblem(svg)).toBeNull();
    expect(svg).toContain('fill="currentColor"');
    expect(svg).not.toContain("<style");
  });

  it("supports >12 continuous agentic tool rounds and transparently retries transient round errors", async () => {
    expect(MAX_AGENT_TOOL_ROUNDS).toBeGreaterThanOrEqual(200);

    const root = await makeTempDir("antigravitly-longrun-");
    const dataRoot = join(root, "data");
    const sessionsDir = join(dataRoot, "sessions");
    const settingsStore = createSettingsStore(dataRoot);

    let toolRoundsCompleted = 0;
    let injectedTransientFailure = false;
    const totalToolRounds = 15;

    const accounts = createAccountManager(dataRoot, settingsStore, {
      extractChromiumGoogleCookies: fakeExtractCookies(),
      syncGeminiSessionState: vi.fn(async ({ slot }) => makeGemState("longrun@gmail.com", slot)),
      streamGemTurn: vi.fn(async (opts) => {
        const nonceMatch = /<gem_tool_call_([a-f0-9]+)>/.exec(opts.prompt);
        const nonce = nonceMatch?.[1] ?? "";

        // Inject a transient mid-session network error on round 5 to verify automatic retry.
        if (toolRoundsCompleted === 5 && !injectedTransientFailure) {
          injectedTransientFailure = true;
          throw new AntigravitlyError("NETWORK_ERROR", "Transient socket hang up");
        }

        if (toolRoundsCompleted < totalToolRounds) {
          toolRoundsCompleted += 1;
          const payload = `<gem_tool_call_${nonce}>${JSON.stringify({
            name: "list_dir",
            arguments: { path: root },
          })}</gem_tool_call_${nonce}>`;
          opts.onTextDelta?.(payload, payload);
          return {
            ok: true,
            httpStatus: 200,
            text: payload,
            thoughts: "",
            conversationId: `c_round_${toolRoundsCompleted}`,
            requestId: `r_round_${toolRoundsCompleted}`,
            responseId: `rc_round_${toolRoundsCompleted}`,
            modelDisplay: "Neon",
            resolvedModeCategory: "MODE_CATEGORY_ULTRA",
            thinkingLevel: "THINKING_LEVEL_EXTENDED",
            elapsedSeconds: 0.05,
            sawCodeExecution: false,
            sawCannedError: false,
            errors: [],
          };
        }

        const doneText = `Finished all ${totalToolRounds} tool rounds cleanly.`;
        opts.onTextDelta?.(doneText, doneText);
        return {
          ok: true,
          httpStatus: 200,
          text: doneText,
          thoughts: "",
          conversationId: "c_final",
          requestId: "r_final",
          responseId: "rc_final",
          modelDisplay: "Neon",
          resolvedModeCategory: "MODE_CATEGORY_ULTRA",
          thinkingLevel: "THINKING_LEVEL_EXTENDED",
          elapsedSeconds: 0.05,
          sawCodeExecution: false,
          sawCannedError: false,
          errors: [],
        };
      }),
    });

    await accounts.connectBrowserAccounts({
      browser: "chrome",
      browserName: "Google Chrome",
      profileDir: "Default",
      profileName: "Default",
      selections: [{ email: "longrun@gmail.com", slot: "0", label: "LongRun" }],
    });

    const provider = createAntigravitlyProvider(accounts, settingsStore, sessionsDir, {
      roundRetryDelaysMs: [10, 10],
    });
    const conn = await provider.registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.image", "session.configure", "session.persistence", "permission"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((ev) => events.push(ev));

    await conn.send({
      type: "session.open",
      requestId: "req-open-long",
      sessionId: "sess-long",
      config: {
        cwd: root,
        env: {},
        mcpServers: {},
        mode: "full-access",
        persist: true,
        settings: {},
      },
      history: "skip",
    });

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "session.ready" && e.sessionId === "sess-long")).toBe(true);
    });

    await conn.send({
      type: "session.prompt",
      sessionId: "sess-long",
      prompt: {
        clientMessageId: "cm-long",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "text", text: "Run a 15-step autonomous check" }],
        },
      },
    });

    await vi.waitFor(
      () => {
        const turnEv = events.find(
          (e) =>
            e.type === "session.turn" &&
            e.sessionId === "sess-long" &&
            (e.state === "completed" || e.state === "failed"),
        );
        expect(turnEv).toMatchObject({ type: "session.turn", state: "completed" });
      },
      { timeout: 10_000 },
    );

    expect(injectedTransientFailure).toBe(true);
    expect(toolRoundsCompleted).toBe(totalToolRounds);
    const finalMsg = events.find(
      (e) =>
        e.type === "timeline.item" &&
        e.item.type === "assistant_message" &&
        e.item.text.includes("Finished all 15 tool rounds cleanly."),
    );
    expect(finalMsg).toBeTruthy();

    await conn.close();
    await accounts.close();
  });

  it("emits a final synthesis response instead of stopping silently if maxAgentToolRounds is reached", async () => {
    const root = await makeTempDir("antigravitly-cap-");
    const dataRoot = join(root, "data");
    const sessionsDir = join(dataRoot, "sessions");
    const settingsStore = createSettingsStore(dataRoot);
    const promptsSeen: string[] = [];

    const accounts = createAccountManager(dataRoot, settingsStore, {
      extractChromiumGoogleCookies: fakeExtractCookies(),
      syncGeminiSessionState: vi.fn(async ({ slot }) => makeGemState("cap@gmail.com", slot)),
      streamGemTurn: vi.fn(async (opts) => {
        promptsSeen.push(opts.prompt);
        const nonceMatch = /<gem_tool_call_([a-f0-9]+)>/.exec(opts.prompt);
        const text = nonceMatch
          ? `<gem_tool_call_${nonceMatch[1]}>${JSON.stringify({ name: "list_dir", arguments: { path: root } })}</gem_tool_call_${nonceMatch[1]}>`
          : "Summary after reaching round cap.";
        opts.onTextDelta?.(text, text);
        return {
          ok: true,
          httpStatus: 200,
          text,
          thoughts: "",
          conversationId: "c_cap",
          requestId: "r_cap",
          responseId: "rc_cap",
          modelDisplay: "Neon",
          resolvedModeCategory: "MODE_CATEGORY_ULTRA",
          thinkingLevel: "THINKING_LEVEL_EXTENDED",
          elapsedSeconds: 0.05,
          sawCodeExecution: false,
          sawCannedError: false,
          errors: [],
        };
      }),
    });

    await accounts.connectBrowserAccounts({
      browser: "chrome",
      browserName: "Google Chrome",
      profileDir: "Default",
      profileName: "Default",
      selections: [{ email: "cap@gmail.com", slot: "0" }],
    });

    const provider = createAntigravitlyProvider(accounts, settingsStore, sessionsDir, {
      maxAgentToolRounds: 2,
      roundRetryDelaysMs: [10],
    });
    const conn = await provider.registration.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.image", "session.configure", "session.persistence", "permission"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((ev) => events.push(ev));

    await conn.send({
      type: "session.open",
      requestId: "req-open-cap",
      sessionId: "sess-cap",
      config: { cwd: root, env: {}, mcpServers: {}, mode: "full-access", persist: true, settings: {} },
      history: "skip",
    });
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "session.ready" && e.sessionId === "sess-cap")).toBe(true);
    });

    await conn.send({
      type: "session.prompt",
      sessionId: "sess-cap",
      prompt: {
        clientMessageId: "cm-cap",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Keep looping" }] },
      },
    });

    await vi.waitFor(() => {
      const turnEv = events.find(
        (e) =>
          e.type === "session.turn" &&
          e.sessionId === "sess-cap" &&
          (e.state === "completed" || e.state === "failed"),
      );
      expect(turnEv).toMatchObject({ type: "session.turn", state: "completed" });
    });

    // 2 tool rounds + 1 no-tool synthesis round.
    expect(promptsSeen).toHaveLength(3);
    expect(promptsSeen[2]).toContain("Maximum tool-call rounds for this turn reached");
    expect(
      events.some(
        (e) =>
          e.type === "timeline.item" &&
          e.item.type === "assistant_message" &&
          e.item.text === "Summary after reaching round cap.",
      ),
    ).toBe(true);

    await conn.close();
    await accounts.close();
  });

  it("run_command terminates grandchild shell pipelines promptly on timeout", async () => {
    const root = await makeTempDir("antigravitly-shell-");
    const started = Date.now();
    const res = await executeLocalTool(
      "run_command",
      { command: "sleep 30 | cat", timeout_ms: 1000 },
      root,
    );
    const elapsed = Date.now() - started;

    expect(res.ok).toBe(false);
    expect(res.output).toContain("Command timed out after 1000ms");
    expect(elapsed).toBeLessThan(6000);
  });

  it("recovers expired sessions via cookie rotation + WIZ resync in both getUsage and streamTurn", async () => {
    const root = await makeTempDir("antigravitly-rotate-recover-");
    const settingsStore = createSettingsStore(root);
    const staleCookie = "__Secure-1PSID=stale; SAPISID=stale";
    const freshCookie = "__Secure-1PSID=fresh; SAPISID=fresh";

    let usageAttempts = 0;
    let turnAttempts = 0;

    const accounts = createAccountManager(root, settingsStore, {
      probeSignedInSlots: vi.fn(async () => [
        { email: "curl@gmail.com", canonicalEmail: "curl@gmail.com", slot: "0" },
      ]),
      syncGeminiSessionState: vi.fn(async ({ slot }) => makeGemState("curl@gmail.com", slot)),
      rotateGoogleCookies: vi.fn(async () => ({
        ok: true,
        status: 200,
        cookie: freshCookie,
        changed: true,
      })),
      usageReader: vi.fn(async (cookie) => {
        usageAttempts += 1;
        if (cookie === staleCookie) {
          throw new AntigravitlyError("SESSION_EXPIRED", "Usage request rejected (HTTP 401)");
        }
        return {
          planLabel: "Google AI Ultra",
          checkedAt: new Date().toISOString(),
          windows: [
            {
              kind: "fiveHours" as const,
              label: "5-Hour Window",
              fractionUsed: 0.12,
              percentUsed: 12,
              resetsAt: null,
            },
          ],
        };
      }),
      streamGemTurn: vi.fn(async (opts) => {
        turnAttempts += 1;
        if (turnAttempts === 1) {
          throw new AntigravitlyError("SESSION_EXPIRED", "HTTP 401 on long session");
        }
        return {
          ok: true,
          httpStatus: 200,
          text: "Recovered mid-session!",
          thoughts: "",
          conversationId: "c_rec",
          requestId: "r_rec",
          responseId: "rc_rec",
          modelDisplay: "Neon",
          resolvedModeCategory: "MODE_CATEGORY_ULTRA",
          thinkingLevel: "THINKING_LEVEL_EXTENDED",
          elapsedSeconds: 0.1,
          sawCodeExecution: false,
          sawCannedError: false,
          errors: [],
        };
      }),
    });

    const imported = await accounts.importCurlAccount({
      rawInput: `curl 'https://gemini.google.com/app' -H 'cookie: ${staleCookie}'`,
      slot: "0",
      email: "curl@gmail.com",
    });

    const usage = await accounts.getUsage(imported.id, { force: true });
    expect(usageAttempts).toBe(2);
    expect(usage.planLabel).toBe("Google AI Ultra");

    const turnRes = await accounts.streamTurn(
      imported.id,
      "Continue long task",
      new AbortController().signal,
    );
    expect(turnAttempts).toBe(2);
    expect(turnRes.text).toBe("Recovered mid-session!");

    await accounts.close();
  });
});

describe('v1.0.10 "Provider · Model" naming across Pi, Codex, and OpenCode', () => {
  it("leaves exact matches of all 10 exempt names untouched while formatting all other models", () => {
    const expectedExempt = [
      "Atom",
      "Bolt",
      "Core",
      "Deep",
      "Edge",
      "Flash",
      "Lite",
      "Next",
      "Pro",
      "Ultra",
    ];
    expect([...EXEMPT_EXACT_MODEL_NAMES]).toEqual(expectedExempt);

    for (const exempt of expectedExempt) {
      expect(formatProviderModelName("Unsloth", exempt)).toBe(exempt);
      expect(formatProviderModelName("FreeLLMAPI", exempt)).toBe(exempt);
      expect(formatProviderModelName("openai", exempt)).toBe(exempt);
    }

    // Non-exact names containing exempt words still get "Provider · Model".
    expect(formatProviderModelName("kimi-coding", "Kimi K3.1 Pro")).toBe("Kimi · Kimi K3.1 Pro");
    expect(formatProviderModelName("radius", "DeepSeek V4.1 Flash")).toBe(
      "Radius · DeepSeek V4.1 Flash",
    );
    expect(formatProviderModelName("github-copilot", "Claude Haiku 4.5 (latest)")).toBe(
      "Copilot · Claude Haiku 4.5 (latest)",
    );
    expect(formatProviderModelName("openai", "GPT-6.3-Astra")).toBe("OpenAI · GPT-6.3-Astra");
    expect(formatProviderModelName("minimax", "MiniMax-M2.7")).toBe("MiniMax · M2.7");
    expect(formatProviderModelName("xai", "Grok 4.7")).toBe("xAI · Grok 4.7");
    expect(formatProviderModelName("meta", "Muse Spark 1.3")).toBe("Meta · Muse Spark 1.3");
    // Idempotent when already formatted.
    expect(formatProviderModelName("gemini", "Gemini · Neon")).toBe("Gemini · Neon");
    expect(formatProviderModelName("openai", "OpenAI · GPT-6.3-Astra")).toBe(
      "OpenAI · GPT-6.3-Astra",
    );
  });

  it("applies Provider · Model across Pi custom models and models-store built-in providers cleanly", () => {
    const existingModelsJson = JSON.stringify({
      $schema: "https://pi.dev/models.schema.json",
      providers: {
        Unsloth: {
          name: "Unsloth",
          baseUrl: "http://127.0.0.1:8888/v1",
          api: "openai-completions",
          apiKey: "k",
          models: [
            { id: "atom", name: "Atom" },
            { id: "edge", name: "Edge" },
            { id: "custom-7b", name: "Custom 7B" },
          ],
        },
        FreeLLMAPI: {
          name: "FreeLLMAPI",
          baseUrl: "http://127.0.0.1:31415/v1",
          api: "openai-completions",
          apiKey: "k",
          models: [
            { id: "auto:flash", name: "Flash" },
            { id: "auto:lite", name: "Lite" },
            { id: "auto:next", name: "Next" },
            { id: "auto", name: "Pro" },
            { id: "fusion", name: "Ultra" },
          ],
        },
        Gemini: {
          name: "Gemini",
          baseUrl: "http://127.0.0.1:18081/v1",
          api: "openai-completions",
          apiKey: "k",
          models: [{ id: "gemini-neon", name: "Gemini · Neon" }],
        },
      },
    });

    const modelsStore = {
      "github-copilot": {
        models: [
          { id: "claude-fable-5.2", name: "Claude Fable 5.2", type: "chat" },
          { id: "gpt-6-luna-decisions", name: "GPT-6 Luna Decisions", type: "classifier" },
        ],
      },
      radius: {
        models: [
          { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", type: "chat" },
          { id: "flux-3-image", name: "Flux 3 Image", type: "image" },
        ],
      },
      "kimi-coding": {
        models: [{ id: "k3", name: "Kimi K3", type: "chat" }],
      },
    };

    const first = applyPiModelNamingToJson(existingModelsJson, modelsStore);
    expect(first.changed).toBe(true);
    const parsed = JSON.parse(first.content);

    // Exempt models untouched, non-exempt custom model formatted.
    expect(parsed.providers.Unsloth.models.map((m: { name: string }) => m.name)).toEqual([
      "Atom",
      "Edge",
      "Unsloth · Custom 7B",
    ]);
    expect(parsed.providers.FreeLLMAPI.models.map((m: { name: string }) => m.name)).toEqual([
      "Flash",
      "Lite",
      "Next",
      "Pro",
      "Ultra",
    ]);
    expect(parsed.providers.Gemini.models[0].name).toBe("Gemini · Neon");

    // Built-in providers routed to exact Pi override maps by model type.
    expect(parsed.providers["github-copilot"].modelOverrides["claude-fable-5.2"].name).toBe(
      "Copilot · Claude Fable 5.2",
    );
    expect(
      parsed.providers["github-copilot"].classifierModelOverrides["gpt-6-luna-decisions"].name,
    ).toBe("Copilot · GPT-6 Luna Decisions");
    expect(parsed.providers.radius.modelOverrides["deepseek-v4.1-flash"].name).toBe(
      "Radius · DeepSeek V4.1 Flash",
    );
    expect(parsed.providers.radius.imageModelOverrides["flux-3-image"].name).toBe(
      "Radius · Flux 3 Image",
    );
    expect(parsed.providers["kimi-coding"].modelOverrides.k3.name).toBe("Kimi · Kimi K3");

    // Second pass is strictly idempotent.
    const second = applyPiModelNamingToJson(first.content, modelsStore);
    expect(second.changed).toBe(false);
    expect(second.formattedCount).toBe(0);
  });

  it("formats Codex bundled models as OpenAI · Model and pins exempt models to the top with lowest priorities", () => {
    const raw = buildCodexModelCatalogJson({
      bundledModels: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list", priority: 1 },
        { slug: "gpt-6.1-terra", display_name: "GPT-6.1 Terra", visibility: "list", priority: 2 },
        { slug: "pinned-ultra", display_name: "Ultra", visibility: "list", priority: 4 },
        { slug: "pinned-pro", display_name: "Pro", visibility: "list", priority: 5 },
        { slug: "pinned-atom", display_name: "Atom", visibility: "list", priority: 6 },
      ],
      models: [{ id: "gemini-neon", label: "Gemini · Neon", reasoning: true }],
    });
    const parsed = JSON.parse(raw) as {
      models: Array<{ slug: string; display_name: string; priority: number }>;
    };
    expect(parsed.models.map((m) => [m.slug, m.display_name, m.priority])).toEqual([
      ["pinned-atom", "Atom", 1],
      ["pinned-pro", "Pro", 2],
      ["pinned-ultra", "Ultra", 3],
      ["gpt-6.3-astra", "OpenAI · GPT-6.3-Astra", 4],
      ["gpt-6.1-terra", "OpenAI · GPT-6.1 Terra", 5],
      ["gemini-neon", "Gemini · Neon", 18],
    ]);

    // When no exempt models exist, pinExemptCodexCatalogModels leaves list untouched.
    const untouched = pinExemptCodexCatalogModels([
      { slug: "a", display_name: "OpenAI · A", priority: 1 },
      { slug: "b", display_name: "Gemini · Neon", priority: 2 },
    ]);
    expect(untouched.map((m) => m.slug)).toEqual(["a", "b"]);
  });

  it("pins exempt models and providers to the top of Pi models.json and Pi runtime extension", async () => {
    const unordered = JSON.stringify({
      providers: {
        Gemini: {
          name: "Gemini",
          models: [{ id: "gemini-neon", name: "Gemini · Neon" }],
        },
        FreeLLMAPI: {
          name: "FreeLLMAPI",
          models: [
            { id: "other", name: "Other Model" },
            { id: "fusion", name: "Ultra" },
            { id: "auto:flash", name: "Flash" },
          ],
        },
        Unsloth: {
          name: "Unsloth",
          models: [
            { id: "custom-1", name: "Custom 1" },
            { id: "edge", name: "Edge" },
            { id: "atom", name: "Atom" },
          ],
        },
      },
    });
    const res = applyPiModelNamingToJson(unordered);
    const doc = JSON.parse(res.content) as {
      providers: Record<string, { models: Array<{ name: string }> }>;
    };
    expect(Object.keys(doc.providers)).toEqual(["Unsloth", "FreeLLMAPI", "Gemini"]);
    expect(doc.providers.Unsloth.models.map((m) => m.name)).toEqual([
      "Atom",
      "Edge",
      "Unsloth · Custom 1",
    ]);
    expect(doc.providers.FreeLLMAPI.models.map((m) => m.name)).toEqual([
      "Flash",
      "Ultra",
      "FreeLLMAPI · Other Model",
    ]);

    // Verify generated Pi extension actually hoists Atom..Ultra ahead of built-in providers.
    const tmp = await makeTempDir("antigravitly-pi-ext-");
    const extPath = join(tmp, "antigravitly-model-order.mjs");
    await writeFile(extPath, buildPiModelOrderExtensionSource(), "utf8");
    const mod = (await import(extPath)) as {
      default: (pi: { on: (event: string, fn: (ev: unknown, ctx: unknown) => void) => void }) => void;
    };
    const handlers = new Map<string, (ev: unknown, ctx: unknown) => void>();
    mod.default({ on: (ev, fn) => handlers.set(ev, fn) });
    const fakeRuntime = {
      getAvailableSnapshot: () => [
        { provider: "github-copilot", id: "c1", name: "Copilot · Claude" },
        { provider: "FreeLLMAPI", id: "fusion", name: "Ultra" },
        { provider: "Unsloth", id: "bolt", name: "Bolt" },
        { provider: "radius", id: "r1", name: "Radius · DeepSeek" },
        { provider: "Unsloth", id: "atom", name: "Atom" },
      ],
      getModels: () => [
        { provider: "github-copilot", id: "c1", name: "Copilot · Claude" },
        { provider: "Unsloth", id: "atom", name: "Atom" },
      ],
    };
    handlers.get("session_start")?.({}, { modelRegistry: { runtime: fakeRuntime } });
    expect(fakeRuntime.getAvailableSnapshot().map((m) => m.name)).toEqual([
      "Atom",
      "Bolt",
      "Ultra",
      "Copilot · Claude",
      "Radius · DeepSeek",
    ]);
    expect(fakeRuntime.getModels().map((m) => m.name)).toEqual(["Atom", "Copilot · Claude"]);
  });

  it("generated OpenCode fallback plugin pins Atom..Ultra via released timestamp and formats all others", async () => {
    const tmp = await makeTempDir("antigravitly-oc-ext-");
    const pluginPath = join(tmp, "antigravitly-model-naming.mjs");
    await writeFile(pluginPath, buildOpenCodeModelNamingPluginSource(), "utf8");
    const mod = (await import(pluginPath)) as {
      default: {
        setup: (ctx: {
          model: {
            transform: (fn: (editor: unknown) => void) => Promise<{ dispose: () => Promise<void> }>;
          };
        }) => Promise<() => Promise<void>>;
      };
    };
    let transformFn: ((editor: unknown) => void) | null = null;
    await mod.default.setup({
      model: {
        async transform(fn) {
          transformFn = fn;
          return { async dispose() {} };
        },
      },
    });
    expect(transformFn).toBeTypeOf("function");

    const catalog = [
      { providerID: "openai", id: "gpt-6", name: "GPT-6", time: { released: 100 } },
      { providerID: "FreeLLMAPI", id: "fusion", name: "Ultra", time: { released: 50 } },
      { providerID: "Unsloth", id: "atom", name: "Atom", time: { released: 10 } },
    ];
    transformFn!({
      provider: {
        list: () => [
          { provider: { id: "openai", name: "OpenAI" } },
          { provider: { id: "FreeLLMAPI", name: "FreeLLMAPI" } },
          { provider: { id: "Unsloth", name: "Unsloth" } },
        ],
      },
      list: () => catalog,
      update: (pid: string, mid: string, fn: (target: (typeof catalog)[number]) => void) => {
        const found = catalog.find((m) => m.providerID === pid && m.id === mid);
        if (found) fn(found);
      },
    });
    const sorted = [...catalog].sort((a, b) => (b.time?.released ?? 0) - (a.time?.released ?? 0));
    expect(sorted.map((m) => m.name)).toEqual(["Atom", "Ultra", "OpenAI · GPT-6"]);
  });

  it("formats OpenCode custom providers while preserving comments and exempt names", () => {
    const rawJsonc = [
      "{",
      "  // Keep top comment",
      '  "provider": {',
      '    "Unsloth": { "name": "Unsloth", "models": { "atom": { "name": "Atom" }, "qwen": { "name": "Qwen 3.8" } } },',
      '    "FreeLLMAPI": { "name": "FreeLLMAPI", "models": { "auto": { "name": "Pro" }, "fusion": { "name": "Ultra" } } },',
      '    "openai": { "name": "OpenAI", "models": { "gpt-6": { "name": "GPT-6" } } }',
      "  }",
      "}",
      "",
    ].join("\n");

    const res = applyOpenCodeModelNamingToJsonc(rawJsonc);
    expect(res.changed).toBe(true);
    expect(res.content).toContain("// Keep top comment");
    expect(res.content).toContain('"Atom"');
    expect(res.content).toContain('"Pro"');
    expect(res.content).toContain('"Ultra"');
    expect(res.content).toContain('"Unsloth · Qwen 3.8"');
    expect(res.content).toContain('"OpenAI · GPT-6"');
  });
});

describe("Persistent isolated Gemini profile & Antigravity UI/settings parity", () => {
  it("buildCookieHeaderFromCdpCookies filters expired/off-domain cookies and preserves gemini domain precedence", () => {
    const now = 1_800_000_000;
    const header = buildCookieHeaderFromCdpCookies(
      [
        { name: "__Host-1PLSID", value: "accounts-only", domain: "accounts.google.com", expires: now + 9999 },
        { name: "OSID", value: "root-val", domain: ".google.com", expires: now + 9999 },
        { name: "OSID", value: "gemini-val", domain: "gemini.google.com", expires: now + 9999 },
        { name: "__Secure-1PSID", value: "sid-live", domain: ".google.com", expires: now + 9999 },
        { name: "__Secure-1PSIDTS", value: "expired-ts", domain: ".google.com", expires: now - 10 },
        { name: "SAPISID", value: "sapi-ok", domain: ".google.com", expires: -1 },
        { name: "BAD", value: "inject\r\nheader", domain: ".google.com", expires: now + 9999 },
      ],
      now,
    );
    expect(header).toContain("OSID=gemini-val");
    expect(header).toContain("__Secure-1PSID=sid-live");
    expect(header).toContain("SAPISID=sapi-ok");
    expect(header).not.toContain("accounts-only");
    expect(header).not.toContain("expired-ts");
    expect(header).not.toContain("BAD=");
  });

  it("supports one-time persistent Gemini login, silent headless CDP recovery on SESSION_EXPIRED, and isolated sign-out", async () => {
    const root = await makeTempDir("antigravitly-persistent-");
    const settingsStore = createSettingsStore(root);
    const staleCookie = "__Secure-1PSID=stale; SAPISID=stale";
    const freshCookie = "__Secure-1PSID=fresh; SAPISID=fresh";

    const childEmitter = new EventEmitter();
    const fakeChild = Object.assign(childEmitter, {
      exitCode: null as number | null,
      killed: false,
      kill() {
        this.killed = true;
        this.exitCode = 0;
        childEmitter.emit("close", 0);
        return true;
      },
    }) as unknown as ChildProcess;

    let cdpRefreshCalls = 0;
    let turnCalls = 0;

    const accounts = createAccountManager(root, settingsStore, {
      resolvePersistentChromiumBinary: vi.fn(async () => ({
        browser: "chrome" as const,
        browserName: "Google Chrome",
        executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      })),
      launchPersistentLoginWindow: vi.fn(async ({ userDataDir }) => {
        await mkdir(userDataDir, { recursive: true });
        await writeFile(join(userDataDir, "marker.txt"), "profile-data");
        return fakeChild;
      }),
      extractChromiumCookiesFromUserDataDir: vi.fn(async () => {
        throw new AntigravitlyError("NO_SIGNED_IN_ACCOUNTS", "Not signed in yet");
      }),
      refreshPersistentProfileCookies: vi.fn(async () => {
        cdpRefreshCalls += 1;
        return {
          cookie: cdpRefreshCalls === 1 ? staleCookie : freshCookie,
          email: "perm.user@gmail.com",
          slot: "0",
        };
      }),
      terminateBrowserGracefully: vi.fn(async (child) => {
        child.kill("SIGTERM");
      }),
      rotateGoogleCookies: vi.fn(async (cookie) => ({
        ok: false,
        status: 401,
        cookie,
        changed: false,
      })),
      syncGeminiSessionState: vi.fn(async ({ slot }) => makeGemState("perm.user@gmail.com", slot)),
      streamGemTurn: vi.fn(async (opts) => {
        turnCalls += 1;
        if (opts.cookie === staleCookie) {
          throw new AntigravitlyError("SESSION_EXPIRED", "Short-lived __Secure-1PSIDTS expired after sleep");
        }
        return {
          ok: true,
          httpStatus: 200,
          text: "Recovered silently via headless CDP!",
          thoughts: "",
          conversationId: "c_perm123",
          requestId: "r_perm123",
          responseId: "rc_perm123",
          modelDisplay: "Neon",
          resolvedModeCategory: "MODE_CATEGORY_ULTRA",
          thinkingLevel: "THINKING_LEVEL_EXTENDED",
          elapsedSeconds: 0.1,
          sawCodeExecution: false,
          sawCannedError: false,
          errors: [],
        };
      }),
    });

    const started = await accounts.startPersistentLogin({ label: "PermUser" });
    expect(started.status).toBe("waiting");
    expect(started.browserName).toBe("Google Chrome");

    const completed = await accounts.completePersistentLogin(started.sessionId);
    expect(completed.email).toBe("perm.user@gmail.com");
    expect(completed.label).toBe("PermUser");
    expect(completed.connected).toBe(true);
    expect(completed.source).toEqual({
      kind: "persistent",
      browser: "chrome",
      browserName: "Google Chrome",
      slot: "0",
    });

    // Verify isolated gemini-profile directory was moved into accounts/<id>/gemini-profile.
    const profileMarker = await readFile(
      join(root, "accounts", completed.id, "gemini-profile", "marker.txt"),
      "utf8",
    );
    expect(profileMarker).toBe("profile-data");

    // Simulate expired __Secure-1PSIDTS after Mac sleep: streamTurn transparently triggers
    // headless CDP refresh and succeeds on retry with zero user sign-in prompt!
    const turn = await accounts.streamTurn(
      completed.id,
      "Hello after sleep",
      new AbortController().signal,
    );
    expect(turn.text).toBe("Recovered silently via headless CDP!");
    expect(turnCalls).toBe(2);
    expect(cdpRefreshCalls).toBe(2);

    // Sign Out Gemini removes gemini-profile while keeping agy-home intact.
    const fakeAgyHome = join(root, "accounts", completed.id, "agy-home");
    await mkdir(fakeAgyHome, { recursive: true });
    await writeFile(join(fakeAgyHome, "token"), "keep-me");
    await accounts.disconnect(completed.id);

    const hasProfileAfterSignOut = await stat(
      join(root, "accounts", completed.id, "gemini-profile"),
    )
      .then(() => true)
      .catch(() => false);
    expect(hasProfileAfterSignOut).toBe(false);
    expect(await readFile(join(fakeAgyHome, "token"), "utf8")).toBe("keep-me");

    await accounts.close();
  });
});
