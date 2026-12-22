import { createCipheriv, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalizeGoogleEmail, defaultAccountLabel, googleEmailsMatch } from "../shared/email";
import { getGemCandidatePaths } from "../server/gem";
import { decryptChromiumCookieValue } from "../server/gem/cookies";
import { executeLocalTool, resolveLocalToolPath } from "../server/gem/local-tools";
import {
  extractGemFrameSnapshot,
  parseWebChannelFrames,
  resolveOptimalGemFeatureMode,
} from "../server/gem/transport";
import { GemStreamingToolParser, makeToolTags } from "../server/gem/tool-bridge";
import {
  formatProfileDisplayLabel,
  getAutoExtractSupport,
  getBrowserSpecsForPlatform,
  parseLocalStateProfiles,
} from "../server/browsers";
import { mapDiagnosticError } from "../server/errors";
import {
  extractAuthuserFromRawInput,
  parseWebUsagePayload,
  parseWizGlobalData,
  probeSignedInSlots,
  type FetchLike,
} from "../server/gemini-web";
import {
  extractCookieHeaderFromRawInput,
  hydrateModelsFromSessionState,
  validatePromptText,
} from "../server/accounts";

describe("Gmail and Google email canonicalization", () => {
  it("normalizes case, dots, +tags, and googlemail.com for Gmail accounts", () => {
    expect(canonicalizeGoogleEmail("Olmo.Pallaroni@gmail.com")).toBe("olmopallaroni@gmail.com");
    expect(canonicalizeGoogleEmail("olmopallaroni@googlemail.com")).toBe("olmopallaroni@gmail.com");
    expect(canonicalizeGoogleEmail("o.l.m.o+work@GMAIL.COM")).toBe("olmo@gmail.com");
    expect(googleEmailsMatch("olmo.pallaroni@gmail.com", "olmopallaroni@gmail.com")).toBe(true);
    expect(googleEmailsMatch("Olmo.Pallaroni+gemini@googlemail.com", "olmopallaroni@gmail.com")).toBe(
      true,
    );
  });

  it("preserves dots for non-Gmail Google Workspace domains while comparing case-insensitively", () => {
    expect(canonicalizeGoogleEmail("Jane.Doe@Company.IO")).toBe("jane.doe@company.io");
    expect(googleEmailsMatch("Jane.Doe@company.io", "jane.doe@COMPANY.IO")).toBe(true);
    expect(googleEmailsMatch("jane.doe@company.io", "janedoe@company.io")).toBe(false);
  });

  it("builds sensible short display labels", () => {
    expect(defaultAccountLabel("olmo.pallaroni@gmail.com")).toBe("olmo.pallaroni");
    expect(defaultAccountLabel("  ")).toBe("Gemini Account");
  });
});

describe("Cross-platform browser path resolution and Local State parsing", () => {
  it("resolves macOS Chromium user-data paths and auto-extract support", () => {
    const specs = getBrowserSpecsForPlatform({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
    });
    const chrome = specs.find((s) => s.id === "chrome");
    const arc = specs.find((s) => s.id === "arc");
    const vivaldi = specs.find((s) => s.id === "vivaldi");

    expect(chrome?.userDataDirs).toEqual(["/Users/alice/Library/Application Support/Google/Chrome"]);
    expect(arc?.userDataDirs).toEqual(["/Users/alice/Library/Application Support/Arc/User Data"]);
    expect(getAutoExtractSupport(chrome!, "darwin").supported).toBe(true);
    expect(getAutoExtractSupport(vivaldi!, "darwin").supported).toBe(true);
  });

  it("resolves Linux Chromium paths respecting XDG_CONFIG_HOME", () => {
    const specs = getBrowserSpecsForPlatform({
      platform: "linux",
      homeDir: "/home/alice",
      env: { XDG_CONFIG_HOME: "/custom/config" },
    });
    const chrome = specs.find((s) => s.id === "chrome");
    const brave = specs.find((s) => s.id === "brave");

    expect(chrome?.userDataDirs).toEqual(["/custom/config/google-chrome"]);
    expect(brave?.userDataDirs).toEqual(["/custom/config/BraveSoftware/Brave-Browser"]);
    expect(getAutoExtractSupport(chrome!, "linux").supported).toBe(true);
  });

  it("resolves Windows Chromium paths and flags App-Bound Encryption", () => {
    const specs = getBrowserSpecsForPlatform({
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    const chrome = specs.find((s) => s.id === "chrome");
    const edge = specs.find((s) => s.id === "edge");

    expect(chrome?.userDataDirs).toEqual(["C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data"]);
    expect(edge?.userDataDirs).toEqual(["C:\\Users\\alice\\AppData\\Local\\Microsoft\\Edge\\User Data"]);

    const support = getAutoExtractSupport(chrome!, "win32");
    expect(support.supported).toBe(false);
    expect(support.reason).toContain("App-Bound Encryption");
  });

  it("parses Chromium Local State profile names and hint emails while skipping system profiles", () => {
    const localState = JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: "Default", user_name: "default@gmail.com" },
          "Profile 1": { name: "Personal", user_name: "olmo.pallaroni@gmail.com" },
          "Profile 2": { shortcut_name: "Work Studio" },
          "System Profile": { name: "System" },
          "Guest Profile": { name: "Guest" },
        },
      },
    });

    const parsed = parseLocalStateProfiles(localState);
    expect(parsed.size).toBe(3);
    expect(parsed.get("Profile 1")).toEqual({
      name: "Personal",
      hintEmail: "olmo.pallaroni@gmail.com",
    });
    expect(parsed.get("Profile 2")).toEqual({
      name: "Work Studio",
      hintEmail: null,
    });
    expect(parsed.has("System Profile")).toBe(false);

    expect(formatProfileDisplayLabel("Default", "Default")).toBe("Default");
    expect(formatProfileDisplayLabel("Profile 1", "Personal")).toBe("Personal (Profile 1)");
  });

  it("handles malformed Local State JSON gracefully", () => {
    expect(parseLocalStateProfiles("{not-json")).toEqual(new Map());
  });
});

describe("Cross-platform gem binary candidate discovery", () => {
  it("prioritizes custom setting, env override, then macOS standard dirs", () => {
    const candidates = getGemCandidatePaths({
      platform: "darwin",
      homeDir: "/Users/alice",
      customBinaryPath: "~/custom/gem",
      env: {
        ANTIGRAVITLY_GEM_BIN: "/opt/custom/gem",
        PATH: "/usr/bin:/Users/alice/tools",
      },
    });

    expect(candidates[0]).toEqual({ path: "/Users/alice/custom/gem", source: "setting" });
    expect(candidates[1]).toEqual({ path: "/opt/custom/gem", source: "env" });
    expect(candidates.some((c) => c.path === "/Users/alice/.local/bin/gem" && c.source === "standard")).toBe(
      true,
    );
    expect(candidates.some((c) => c.path === "/opt/homebrew/bin/gem" && c.source === "standard")).toBe(
      true,
    );
    // Deliberately avoids scanning /usr/bin/gem (macOS Ruby gem collision).
    expect(candidates.some((c) => c.path === "/usr/bin/gem")).toBe(false);
  });

  it("includes Windows ~/.local/bin gem.cmd and gem.exe launchers", () => {
    const candidates = getGemCandidatePaths({
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        USERPROFILE: "C:\\Users\\alice",
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
        PATH: "C:\\Tools;C:\\Windows\\System32",
      },
    });

    expect(
      candidates.some(
        (c) => c.path === "C:\\Users\\alice\\.local\\bin\\gem.cmd" && c.source === "standard",
      ),
    ).toBe(true);
    expect(
      candidates.some(
        (c) => c.path === "C:\\Users\\alice\\.local\\bin\\gem.exe" && c.source === "standard",
      ),
    ).toBe(true);
  });
});

describe("Multi-slot Google account enumeration (no silent u/0 fallback)", () => {
  function wizHtml(email: string, slot: string) {
    return `<html><script>window.WIZ_global_data = {"oPEP7c":"${email}","QrtxK":"${slot}"};</script></html>`;
  }

  it("discovers multiple slots and rejects silent u/0 fallback or sign-in redirects", async () => {
    const mockFetch: FetchLike = async (url) => {
      if (url.endsWith("/app") && !url.includes("/u/")) {
        return new Response(wizHtml("primary@gmail.com", "0"), { status: 200 });
      }
      if (url.includes("/u/1/app")) {
        return new Response(wizHtml("olmo.pallaroni@gmail.com", "1"), { status: 200 });
      }
      if (url.includes("/u/2/app")) {
        // Simulate Google silently falling back to u/0 when slot 2 is missing.
        return new Response(wizHtml("primary@gmail.com", "0"), { status: 200 });
      }
      if (url.includes("/u/3/app")) {
        // Simulate canonical Gmail duplicate on another slot.
        return new Response(wizHtml("olmopallaroni@googlemail.com", "3"), { status: 200 });
      }
      if (url.includes("/u/4/app")) {
        return new Response(wizHtml("work@acme.dev", "4"), { status: 200 });
      }
      // Unauthenticated redirect to Google sign-in.
      return new Response("", {
        status: 302,
        headers: { location: "https://accounts.google.com/ServiceLogin" },
      });
    };

    const accounts = await probeSignedInSlots("__Secure-1PSID=abc; SAPISID=def", new AbortController().signal, {
      maxSlots: 6,
      fetchImpl: mockFetch,
    });

    expect(accounts).toEqual([
      { email: "primary@gmail.com", canonicalEmail: "primary@gmail.com", slot: "0" },
      { email: "olmo.pallaroni@gmail.com", canonicalEmail: "olmopallaroni@gmail.com", slot: "1" },
      { email: "work@acme.dev", canonicalEmail: "work@acme.dev", slot: "4" },
    ]);
  });

  it("extracts explicit authuser slots from cURL commands, URLs, and headers", () => {
    expect(extractAuthuserFromRawInput("curl 'https://gemini.google.com/u/2/app' -H 'cookie: a=b'")).toBe(
      "2",
    );
    expect(extractAuthuserFromRawInput("GET https://gemini.google.com/app?authuser=3")).toBe("3");
    expect(extractAuthuserFromRawInput("-H 'X-Goog-AuthUser: 1'")).toBe("1");
    expect(extractAuthuserFromRawInput("cookie: __Secure-1PSID=abc")).toBeNull();
  });

  it("parses WIZ_global_data email and slot safely", () => {
    const parsed = parseWizGlobalData(
      `<script>window.WIZ_global_data = {"foo":1,"oPEP7c":"user@example.com","QrtxK":2};</script>`,
    );
    expect(parsed).toEqual({ email: "user@example.com", reportedSlot: "2" });
  });
});

describe("Gemini Web usage payload parsing and model hydration", () => {
  it("parses five-hourly and weekly quota pools with XSSI prefix", () => {
    const raw = `)]}'\n${JSON.stringify({
      data: {
        getUsageInfo: {
          pools: [
            {
              poolType: "GXU_FIVE_HOURLY",
              percentageUsed: 0.42,
              gxu: { windowRefreshesAt: "2026-12-21T22:00:00Z" },
            },
            {
              poolType: "GXU_WEEKLY",
              percentageUsed: 18.5,
              gxu: { windowRefreshesAt: "2026-12-28T00:00:00Z" },
            },
          ],
        },
      },
    })}`;

    const parsed = parseWebUsagePayload(raw);
    expect(parsed.windows).toHaveLength(2);
    expect(parsed.windows[0]).toMatchObject({
      kind: "fiveHours",
      label: "5-Hour Window",
      fractionUsed: 0.42,
      resetsAt: "2026-12-21T22:00:00.000Z",
    });
    expect(parsed.windows[1]).toMatchObject({
      kind: "weekly",
      label: "Weekly Window",
      fractionUsed: 0.185,
      resetsAt: "2026-12-28T00:00:00.000Z",
    });
  });

  it("parses top-level array GraphQL responses with nested getUsageInfo and subscriptionTier", () => {
    const raw = JSON.stringify([
      {
        data: {
          viewer: {
            if_can_see_usage_limits: {
              rpcs: {
                getUsageInfo: {
                  subscriptionTier: "TIER1",
                  pools: [
                    { poolType: "BOUNDED_CAP_DAILY", percentageUsed: 0, remainingCredits: "20", gxu: null },
                    {
                      poolType: "GXU_WEEKLY",
                      percentageUsed: 0.08465535,
                      gxu: { windowRefreshesAt: "2026-12-22T13:50:38.236436Z" },
                    },
                    {
                      poolType: "GXU_FIVE_HOURLY",
                      percentageUsed: 0.57,
                      gxu: { windowRefreshesAt: "2026-12-21T20:50:38.236375Z" },
                    },
                  ],
                },
              },
              if_extra_usage_enabled: {
                rpcs: {
                  getUsageInfo: {
                    pools: [
                      { poolType: "GXU_WEEKLY", remainingCredits: "44288" },
                      { poolType: "GXU_FIVE_HOURLY", remainingCredits: "1040" },
                    ],
                  },
                },
              },
            },
          },
        },
        path: [],
      },
      { data: {} },
    ]);

    const parsed = parseWebUsagePayload(raw);
    expect(parsed.planLabel).toBe("Google AI Pro");
    expect(parsed.windows).toHaveLength(2);
    // 5-hour window is ordered first, weekly second.
    expect(parsed.windows[0]).toMatchObject({
      kind: "fiveHours",
      fractionUsed: 0.57,
      resetsAt: "2026-12-21T20:50:38.236Z",
    });
    expect(parsed.windows[1]).toMatchObject({
      kind: "weekly",
      fractionUsed: 0.08465535,
      resetsAt: "2026-12-22T13:50:38.236Z",
    });
  });

  it("hydrates and ranks account models from session_state.json", () => {
    const models = hydrateModelsFromSessionState({
      available_models: [
        {
          id: "1111111111111111",
          title: "4 Hydrogen",
          description: "Fast execution",
          mode_category: "MODE_CATEGORY_FAST",
        },
        {
          id: "2222222222222222",
          title: "4 Carbon",
          description: "Deep Think flagship",
          mode_category: "MODE_CATEGORY_ULTRA",
        },
        {
          id: "3333333333333333",
          title: "4 Neon",
          description: "Coding pro",
          mode_category: "MODE_CATEGORY_PRO",
        },
      ],
    });

    expect(models.map((m) => m.title)).toEqual(["4 Carbon", "4 Neon", "4 Hydrogen"]);
    expect(models[0]).toMatchObject({
      id: "2222222222222222",
      modeId: "2222222222222222",
      alias: "carbon",
    });
  });

  it("validates non-empty prompts and allows @file references natively in gem", () => {
    expect(() => validatePromptText("Explain async generators in TypeScript")).not.toThrow();
    expect(() => validatePromptText("Contact me at alice@example.com")).not.toThrow();
    expect(() => validatePromptText("Edit @Users/alice/Desktop/plugins.rtf")).not.toThrow();
    expect(() => validatePromptText("   ")).toThrow(/between 1 and 200,000/);
  });
});

describe("Native gem engine (cookies, WebChannel frames, speed routing, tool bridge)", () => {
  it("decrypts Chromium v10 cookies and strips Chromium v24+ 32-byte SHA-256(host_key) prefix", () => {
    const key = Buffer.from("0123456789abcdef");
    const iv = Buffer.alloc(16, 0x20);
    const hostKey = ".google.com";
    const hostHash = createHash("sha256").update(hostKey, "utf8").digest();
    const rawValue = "g.a000TEST_1PSID_VALUE";
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const encrypted = Buffer.concat([
      Buffer.from("v10", "ascii"),
      cipher.update(Buffer.concat([hostHash, Buffer.from(rawValue, "utf8")])),
      cipher.final(),
    ]);

    expect(decryptChromiumCookieValue(encrypted, hostKey, { v10: key })).toBe(rawValue);
  });

  it("extracts Cookie headers from raw header lines, cURL commands, and -b flags", () => {
    expect(
      extractCookieHeaderFromRawInput(
        "curl 'https://gemini.google.com/u/1/app' -H 'cookie: __Secure-1PSID=abc; SAPISID=xyz'",
      ),
    ).toBe("__Secure-1PSID=abc; SAPISID=xyz");
    expect(
      extractCookieHeaderFromRawInput(
        "curl 'https://gemini.google.com/app' -b '__Secure-1PSID=def; SID=123'",
      ),
    ).toBe("__Secure-1PSID=def; SID=123");
    expect(extractCookieHeaderFromRawInput("__Secure-1PSID=raw; SAPISID=ok")).toBe(
      "__Secure-1PSID=raw; SAPISID=ok",
    );
  });

  it("uses remy whenever /agent is supported and falls back to chat when unsupported or requested", () => {
    expect(resolveOptimalGemFeatureMode("auto", "Gemini Neon", "MODE_CATEGORY_PRO", true)).toBe("remy");
    expect(resolveOptimalGemFeatureMode("auto", "Gemini Helium", "MODE_CATEGORY_FAST", true)).toBe("remy");
    expect(resolveOptimalGemFeatureMode("auto", "Auto", "MODE_CATEGORY_FLASH_LITE", true)).toBe("remy");
    expect(resolveOptimalGemFeatureMode("chat", "Auto", "MODE_CATEGORY_FLASH_LITE", true)).toBe("chat");
    expect(resolveOptimalGemFeatureMode("auto", "Gemini Neon", "MODE_CATEGORY_PRO", false)).toBe("chat");
  });

  it("parses length-prefixed Closure WebChannel frames incrementally across chunks", () => {
    const f1 = JSON.stringify([[1, ["c", "sid123", "", 8]]]);
    const f2 = JSON.stringify([[2, [{ data: { ok: true } }]]]);
    const wire = `${f1.length}\n${f1}${f2.length}\n${f2.slice(0, 10)}`;

    const first = parseWebChannelFrames(wire);
    expect(first.frames).toHaveLength(1);
    expect(first.remainder).toBe(f2.slice(0, 10));

    const second = parseWebChannelFrames(first.remainder + f2.slice(10));
    expect(second.frames).toHaveLength(1);
    expect(second.remainder).toBe("");
  });

  it("extracts phase, conversationId, text, and thoughts from BG3 GraphQL frames", () => {
    const snap = extractGemFrameSnapshot({
      data: {
        generate: {
          phase: "COMPLETED",
          conversationId: "c_abc123def456",
          requestId: "r_1",
          turn: {
            currentTurnIdentifiers: {
              conversationId: "c_abc123def456",
              requestId: "r_1",
              responseId: "rc_1",
            },
            response: {
              selectedResponseId: "rc_1",
              modelResponses: [
                {
                  responseId: "rc_1",
                  markdownResponse: "All tests pass.",
                  completeness: { state: "STATE_COMPLETE" },
                  thoughts: [{ text: "Checking file path" }],
                },
              ],
            },
          },
        },
      },
    });
    expect(snap.phase).toBe("COMPLETED");
    expect(snap.isResponseComplete).toBe(true);
    expect(snap.conversationId).toBe("c_abc123def456");
    expect(snap.thoughts).toEqual(["Checking file path"]);
    expect(snap.text).toBe("All tests pass.");
  });

  it("streams prose and extracts tool calls even when XML tags split across chunks", () => {
    const nonce = "a1b2c3d4";
    const { open, close } = makeToolTags(nonce);
    const parser = new GemStreamingToolParser(nonce, new Set(["read_file"]));

    const payload = `Let me inspect that.\n${open}\n{"name":"read_file","arguments":{"path":"README.md"}}\n${close}\nDone.`;
    let prose = "";
    const calls = [];
    for (let i = 0; i < payload.length; i += 7) {
      const res = parser.feed(payload.slice(i, i + 7));
      prose += res.textDelta;
      calls.push(...res.toolCalls);
    }
    const tail = parser.flush();
    prose += tail.textDelta;
    calls.push(...tail.toolCalls);

    expect(prose).toBe("Let me inspect that.\n\nDone.");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe("read_file");
    expect(JSON.parse(calls[0]!.argumentsJson)).toEqual({ path: "README.md" });
  });

  it("executes local read_file and edit_file tools cleanly including root-relative paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gem-local-tools-"));
    try {
      const rtfPath = join(dir, "sample.rtf");
      await writeFile(rtfPath, "{\\rtf1\\ansi Hello\\par\n}", "utf8");

      // Root-relative path without leading slash (as Paseo sends when cwd="/") resolves cleanly.
      const relWithoutSlash = rtfPath.replace(/^\//, "");
      const resolved = await resolveLocalToolPath(relWithoutSlash, "/");
      expect(resolved).toBe(rtfPath);

      const readRes = await executeLocalTool("read_file", { path: relWithoutSlash }, "/");
      expect(readRes.ok).toBe(true);
      expect(readRes.output).toContain("Hello\\par");

      const editRes = await executeLocalTool(
        "edit_file",
        {
          path: relWithoutSlash,
          target: "Hello\\par\n}",
          replacement: "Hello\\par\nhi I'm Gemini\\par\n}",
        },
        "/",
      );
      expect(editRes.ok).toBe(true);
      const updated = await readFile(rtfPath, "utf8");
      expect(updated).toContain("hi I'm Gemini");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Plain-English diagnostic error mapping", () => {
  it("maps ENOENT to GEM_NOT_FOUND", () => {
    const err = mapDiagnosticError("spawn gem ENOENT", { errnoCode: "ENOENT" });
    expect(err.code).toBe("GEM_NOT_FOUND");
    expect(err.message).toContain("gem runtime");
  });

  it("maps macOS Keychain refusal to clean English KEYCHAIN_DENIED", () => {
    const err = mapDiagnosticError("未能从 macOS 钥匙串读取 Chrome Safe Storage (User canceled)");
    expect(err.code).toBe("KEYCHAIN_DENIED");
    expect(err.message).not.toMatch(/[\u4e00-\u9fff]/);
    expect(err.message).toContain("Keychain");
    expect(err.message).toContain("cURL");
  });

  it("maps Windows App-Bound Encryption errors to APP_BOUND_ENCRYPTION", () => {
    const err = mapDiagnosticError("Chrome v20 App-Bound Encryption blocked", { platform: "win32" });
    expect(err.code).toBe("APP_BOUND_ENCRYPTION");
    expect(err.message).toContain("Copy as cURL");
  });

  it("maps HTTP 429 and session expiration cleanly", () => {
    expect(mapDiagnosticError("HTTP 429 Too Many Requests", { httpStatus: 429 }).code).toBe(
      "RATE_LIMITED",
    );
    expect(mapDiagnosticError("Error 1061: SNlM0e expired", { httpStatus: 401 }).code).toBe(
      "SESSION_EXPIRED",
    );
  });
});
