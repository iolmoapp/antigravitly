import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  getAgyCandidatePaths,
  parseAgyLoginStatusEmail,
  parseAgyUsageJson,
} from "../server/antigravity";
import { maskSecretValue } from "../server/gateway";
import {
  createGeminiUsageReader,
  deleteGeminiWebConversation,
  listGeminiWebConversations,
  mergeCookieHeader,
  parseWizSessionTokens,
  rotateGoogleCookies,
} from "../server/gemini-web";
import { isGeminiWebHarnessModel } from "../shared/models";
import {
  buildCodexModelCatalogJson,
  buildOpenCodeApiKeyRef,
  createHarnessManager,
  mergeCodexConfigToml,
  mergeOpenCodeJsonc,
  mergePiModelsJson,
  removeCodexConfigToml,
  removeDotEnvKey,
  removeOpenCodeJsonc,
  removePiModelsJson,
  resolveCodexPaths,
  resolveOpenCodeCandidatePaths,
  resolvePiPaths,
  setCodexDefaultProviderToml,
  setOpenCodeDefaultModelJsonc,
  upsertDotEnvKey,
} from "../server/harnesses";
import { parseJsonc } from "../server/jsonc";
import {
  createAntigravitlyUsageSource,
  createExtraAntigravityUsageSource,
  formatAntigravityUsageReport,
  formatGeminiUsageReport,
  formatUsageAccountLabel,
} from "../server/usage-source";
import { ANTIGRAVITLY_MODES, THINKING_OPTIONS } from "../server/provider";
import { normalizeEffortOption } from "../shared/contracts";
import {
  buildAccessibleGeminiModels,
  toHarnessGatewayModels,
} from "../shared/models";

const SAMPLE_MODELS = [
  { id: "gemini-neon", label: "Gemini · Neon", reasoning: true },
  { id: "gemini-helium", label: "Gemini · Helium", reasoning: true },
  { id: "gemini-auto", label: "Gemini · Auto", reasoning: false },
];

describe("Pi models.json non-destructive merge and unsync", () => {
  it("merges providers.Gemini, strips legacy Antigravitly keys, and removes cleanly", () => {
    const original = JSON.stringify(
      {
        $schema: "https://pi.dev/models.schema.json",
        providers: {
          Unsloth: {
            name: "Unsloth",
            baseUrl: "http://127.0.0.1:8888/v1",
            api: "openai-completions",
            apiKey: "unsloth-local",
            models: [{ id: "atom", name: "Atom" }],
          },
          Antigravitly: {
            name: "Antigravitly",
            baseUrl: "http://127.0.0.1:18080/v1",
            api: "openai-completions",
            apiKey: "old-key",
            models: [{ id: "gemini-auto", name: "Antigravitly · Auto" }],
          },
          antigravitly: {
            name: "Antigravitly (Gemini Web)",
            baseUrl: "http://127.0.0.1:18080/v1",
            api: "openai-completions",
            apiKey: "old-key",
            models: [{ id: "gemini-auto", name: "Auto" }],
          },
        },
      },
      null,
      2,
    );

    const mergedRaw = mergePiModelsJson(original, {
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "AQ.test-key",
      api: "openai-completions",
      models: SAMPLE_MODELS,
    });
    const merged = JSON.parse(mergedRaw);
    expect(merged.$schema).toBe("https://pi.dev/models.schema.json");
    expect(merged.providers.Unsloth.baseUrl).toBe("http://127.0.0.1:8888/v1");
    expect(merged.providers.antigravitly).toBeUndefined();
    expect(merged.providers.Antigravitly).toBeUndefined();
    expect(merged.providers.Gemini).toMatchObject({
      name: "Gemini",
      baseUrl: "http://127.0.0.1:18080/v1",
      api: "openai-completions",
      apiKey: "AQ.test-key",
      compat: { supportsDeveloperRole: false },
    });
    expect(merged.providers.Gemini.models).toHaveLength(3);
    expect(merged.providers.Gemini.models.map((m: { name: string }) => m.name)).toEqual([
      "Gemini · Neon",
      "Gemini · Helium",
      "Gemini · Auto",
    ]);
    expect(merged.providers.Gemini.models[0].reasoning).toBe(true);
    expect(merged.providers.Gemini.models[2].reasoning).toBe(true);
    expect(merged.providers.Gemini.models[0].thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: null,
      max: null,
    });

    // Supports switching Pi wire API to openai-responses.
    const responsesRaw = mergePiModelsJson(mergedRaw, {
      baseUrl: "http://127.0.0.1:18081/v1",
      apiKey: "AQ.test-key-2",
      api: "openai-responses",
      models: SAMPLE_MODELS,
    });
    const responsesDoc = JSON.parse(responsesRaw);
    expect(responsesDoc.providers.Gemini.api).toBe("openai-responses");
    expect(responsesDoc.providers.Gemini.baseUrl).toBe("http://127.0.0.1:18081/v1");

    // Clean unsync removes only Gemini and legacy keys, preserving Unsloth.
    const unsynced = removePiModelsJson(responsesRaw);
    expect(unsynced.removed).toBe(true);
    const afterRemove = JSON.parse(unsynced.content);
    expect(afterRemove.providers.Gemini).toBeUndefined();
    expect(afterRemove.providers.Antigravitly).toBeUndefined();
    expect(afterRemove.providers.antigravitly).toBeUndefined();
    expect(afterRemove.providers.Unsloth.baseUrl).toBe("http://127.0.0.1:8888/v1");
  });

  it("reads Pi settings.json defaultProvider during inspect so Set as Default persists", async () => {
    const tempPiDir = await mkdtemp(join(tmpdir(), "antigravitly-pi-test-"));
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = tempPiDir;
      await writeFile(
        join(tempPiDir, "models.json"),
        mergePiModelsJson("{}", {
          baseUrl: "http://127.0.0.1:18080/v1",
          apiKey: "AQ.test-key",
          api: "openai-completions",
          models: SAMPLE_MODELS,
        }),
      );
      await writeFile(
        join(tempPiDir, "settings.json"),
        JSON.stringify({ defaultProvider: "Gemini", defaultModel: "gemini-neon" }),
      );

      const manager = createHarnessManager(
        {
          read: async () => ({
            piWireApi: "openai-completions",
            enabledHarnesses: { codex: false, pi: true, opencode: false },
            autoResyncHarnesses: true,
          }),
        } as never,
        {
          apiKeyFilePath: "/tmp/api-key",
          readInternalCredentials: async () => ({
            running: true,
            openaiBaseUrl: "http://127.0.0.1:18080/v1",
            apiKey: "AQ.test-key",
            models: SAMPLE_MODELS,
          }),
        } as never,
      );

      const { harnesses } = await manager.list();
      const pi = harnesses.find((h) => h.id === "pi");
      expect(pi?.status).toBe("synced");
      expect(pi?.providerId).toBe("Gemini");
      expect(pi?.isDefaultProvider).toBe(true);
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      await rm(tempPiDir, { recursive: true, force: true });
    }
  });
});

describe("Codex config.toml and .env non-destructive merge, ordering, and unsync", () => {
  const ORIGINAL_TOML = [
    'model_reasoning_effort = "medium"',
    'model = "gpt-5"',
    'model_provider = "openai"',
    "",
    "[tui]",
    "screen_reader_detection_done = true",
    "",
    "[model_providers.freellmapi]",
    'name = "FreeLLMAPI"',
    'base_url = "http://127.0.0.1:31415/v1"',
    'wire_api = "responses"',
    "",
  ].join("\n");

  it("appends [model_providers.gemini] and [profiles.gemini] without disturbing top-level keys or existing providers", () => {
    const merged = mergeCodexConfigToml(ORIGINAL_TOML, {
      baseUrl: "http://127.0.0.1:18080/v1",
      defaultModel: "gemini-neon",
      models: SAMPLE_MODELS,
    });

    // Top-level keys remain strictly before the first [table] header.
    const firstTableIndex = merged.search(/^[ \t]*\[/m);
    const topLevelSection = merged.slice(0, firstTableIndex);
    expect(topLevelSection).toContain('model = "gpt-5"');
    expect(topLevelSection).toContain('model_provider = "openai"');
    expect(topLevelSection).not.toContain("gemini");

    // Managed tables exist and existing provider stays intact.
    expect(merged).toContain("[model_providers.freellmapi]");
    expect(merged).toContain("[model_providers.gemini]");
    expect(merged).toContain('name = "Gemini"');
    expect(merged).toContain('wire_api = "responses"');
    expect(merged).toContain('env_key = "ANTIGRAVITLY_API_KEY"');
    expect(merged).toContain("[profiles.gemini]");
    expect(merged).toContain('model = "gemini-neon"');
    expect(merged).toContain("[profiles.gemini-neon]");
    expect(merged).toContain("[profiles.gemini-helium]");
    expect(merged).toContain("[profiles.gemini-auto]");

    // With catalogPath, top-level model_catalog_json is added above [table] and restored on unsync.
    const withCatalog = mergeCodexConfigToml(merged, {
      baseUrl: "http://127.0.0.1:18082/v1",
      defaultModel: "gemini-helium",
      models: SAMPLE_MODELS,
      catalogPath: "/Users/alice/.codex/antigravitly-models.json",
    });
    const catalogFirstTable = withCatalog.search(/^[ \t]*\[/m);
    const catalogTopLevel = withCatalog.slice(0, catalogFirstTable);
    expect(catalogTopLevel).toContain('model_catalog_json = "/Users/alice/.codex/antigravitly-models.json"');
    expect(catalogTopLevel).toContain('model_provider = "openai"');
    expect(withCatalog.match(/\[model_providers\.gemini\]/g)).toHaveLength(1);
    expect(withCatalog).toContain('base_url = "http://127.0.0.1:18082/v1"');

    // Unsync restores cleanly without affecting other tables.
    const removed = removeCodexConfigToml(withCatalog);
    expect(removed.removed).toBe(true);
    expect(removed.content).not.toContain("antigravitly");
    expect(removed.content).not.toContain("[model_providers.gemini]");
    expect(removed.content).not.toContain("model_catalog_json");
    expect(removed.content).toContain("[model_providers.freellmapi]");
    expect(removed.content).toContain('model_provider = "openai"');
  });

  it("builds a Codex model catalog JSON preserving bundled models alongside Gemini models", () => {
    const rawCatalog = buildCodexModelCatalogJson({
      bundledModels: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list", priority: 1 },
      ],
      models: SAMPLE_MODELS,
    });
    const parsed = JSON.parse(rawCatalog) as {
      models: Array<{
        slug: string;
        display_name: string;
        visibility: string;
        priority: number;
        default_reasoning_level?: string;
        supported_reasoning_levels?: Array<{ effort: string }>;
      }>;
    };
    expect(parsed.models.map((m) => m.slug)).toEqual([
      "gpt-6.3-astra",
      "gemini-neon",
      "gemini-helium",
      "gemini-auto",
    ]);
    expect(parsed.models[1]).toMatchObject({
      slug: "gemini-neon",
      display_name: "Gemini · Neon",
      visibility: "list",
      default_reasoning_level: "high",
    });
    expect(parsed.models[1].supported_reasoning_levels?.map((l) => l.effort)).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(parsed.models[1].priority).toBeGreaterThan(parsed.models[0].priority);
  });

  it("places opt-in Set as Default keys strictly above the first [table] header", () => {
    const synced = mergeCodexConfigToml(ORIGINAL_TOML, {
      baseUrl: "http://127.0.0.1:18080/v1",
      defaultModel: "gemini-neon",
      models: SAMPLE_MODELS,
    });
    const withDefault = setCodexDefaultProviderToml(synced, "gemini-neon");
    const firstTableIdx = withDefault.search(/^[ \t]*\[/m);
    const topLevel = withDefault.slice(0, firstTableIdx);

    expect(topLevel).toContain('model_provider = "gemini"');
    expect(topLevel).toContain('model = "gemini-neon"');
    expect(topLevel).toContain('# replaced-by-antigravitly: model_provider = "openai"');
    expect(withDefault.slice(firstTableIdx)).toContain("[tui]");
  });

  it("upserts and removes ANTIGRAVITLY_API_KEY in .env without disturbing unrelated entries", () => {
    const initial = "FREELLMAPI_API_KEY=existing-secret\n";
    const updated = upsertDotEnvKey(initial, "ANTIGRAVITLY_API_KEY", "AQ.new-key");
    expect(updated).toContain("FREELLMAPI_API_KEY=existing-secret");
    expect(updated).toContain("ANTIGRAVITLY_API_KEY=AQ.new-key");

    const cleaned = removeDotEnvKey(updated, "ANTIGRAVITLY_API_KEY");
    expect(cleaned.removed).toBe(true);
    expect(cleaned.content).toBe("FREELLMAPI_API_KEY=existing-secret\n");
  });
});

describe("OpenCode JSONC comment-preserving merge and unsync", () => {
  const ORIGINAL_JSONC = [
    "{",
    "  // Keep this top-level header comment",
    '  "$schema": "https://opencode.ai/config.json",',
    '  "model": "freellmapi/auto",',
    "  /* Multi-line provider block comment */",
    '  "provider": {',
    "    // Local router stays untouched",
    '    "freellmapi": {',
    '      "npm": "@ai-sdk/openai-compatible",',
    '      "name": "FreeLLMAPI",',
    '      "options": {',
    '        "baseURL": "http://127.0.0.1:31415/v1"',
    "      }",
    "    }",
    "  }",
    "}",
    "",
  ].join("\n");

  it("merges provider.gemini while preserving all JSONC comments, strips legacy key, and removes cleanly", () => {
    const merged = mergeOpenCodeJsonc(ORIGINAL_JSONC, {
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKeyRef: "{file:/Users/alice/.paseo/plugin-data/antigravitly/gateway/api-key}",
      models: SAMPLE_MODELS,
    });

    // Comments preserved verbatim!
    expect(merged).toContain("// Keep this top-level header comment");
    expect(merged).toContain("/* Multi-line provider block comment */");
    expect(merged).toContain("// Local router stays untouched");

    const parsed = parseJsonc(merged) as {
      model: string;
      provider: Record<string, { npm: string; name?: string; options: { baseURL: string; apiKey: string }; models: Record<string, unknown> }>;
    };
    expect(parsed.model).toBe("freellmapi/auto");
    expect(parsed.provider.freellmapi.options.baseURL).toBe("http://127.0.0.1:31415/v1");
    expect(parsed.provider.antigravitly).toBeUndefined();
    expect(parsed.provider.gemini.name).toBe("Gemini");
    expect(parsed.provider.gemini.npm).toBe("@ai-sdk/openai-compatible");
    expect(parsed.provider.gemini.options.baseURL).toBe("http://127.0.0.1:18080/v1");
    expect(parsed.provider.gemini.options.apiKey).toBe(
      "{file:/Users/alice/.paseo/plugin-data/antigravitly/gateway/api-key}",
    );
    expect(Object.keys(parsed.provider.gemini.models)).toEqual([
      "gemini-neon",
      "gemini-helium",
      "gemini-auto",
    ]);
    expect(
      Object.values(parsed.provider.gemini.models as Record<string, { name: string }>).map(
        (m) => m.name,
      ),
    ).toEqual([
      "Gemini · Neon",
      "Gemini · Helium",
      "Gemini · Auto",
    ]);
    expect(
      Object.keys(
        (parsed.provider.gemini.models["gemini-neon"] as { variants: Record<string, unknown> })
          .variants,
      ),
    ).toEqual(["low", "medium", "high"]);

    // Opt-in set default preserves comments too.
    const withDefault = setOpenCodeDefaultModelJsonc(merged, "gemini-neon");
    expect(withDefault).toContain("// Keep this top-level header comment");
    expect((parseJsonc(withDefault) as { model: string }).model).toBe("gemini/gemini-neon");

    // Clean unsync removes only provider.gemini and keeps valid JSONC + all comments.
    const removed = removeOpenCodeJsonc(merged);
    expect(removed.removed).toBe(true);
    expect(removed.content).toContain("// Keep this top-level header comment");
    expect(removed.content).toContain("// Local router stays untouched");
    const afterRemove = parseJsonc(removed.content) as {
      provider: Record<string, unknown>;
    };
    expect(afterRemove.provider.gemini).toBeUndefined();
    expect(afterRemove.provider.antigravitly).toBeUndefined();
    expect(afterRemove.provider.freellmapi).toBeDefined();
  });

  it("uses {file:...} on POSIX and {env:...} on Windows for OpenCode apiKey references", () => {
    expect(buildOpenCodeApiKeyRef("/home/u/.paseo/plugin-data/antigravitly/gateway/api-key", "darwin")).toBe(
      "{file:/home/u/.paseo/plugin-data/antigravitly/gateway/api-key}",
    );
    expect(buildOpenCodeApiKeyRef("C:\\Users\\u\\.paseo\\plugin-data\\antigravitly\\gateway\\api-key", "win32")).toBe(
      "{env:ANTIGRAVITLY_API_KEY}",
    );
  });
});

describe("Cross-platform harness path resolution", () => {
  it("resolves macOS, Linux, and Windows config paths cleanly", () => {
    expect(
      resolveCodexPaths({ platform: "darwin", homeDir: "/Users/alice", env: {} }).configPath,
    ).toBe("/Users/alice/.codex/config.toml");
    expect(
      resolveCodexPaths({
        platform: "linux",
        homeDir: "/home/alice",
        env: { CODEX_HOME: "/srv/codex" },
      }).configPath,
    ).toBe("/srv/codex/config.toml");
    expect(
      resolveCodexPaths({ platform: "win32", homeDir: "C:\\Users\\alice", env: {} }).configPath,
    ).toBe("C:\\Users\\alice\\.codex\\config.toml");

    expect(
      resolvePiPaths({ platform: "win32", homeDir: "C:\\Users\\alice", env: {} }).configPath,
    ).toBe("C:\\Users\\alice\\.pi\\agent\\models.json");

    expect(
      resolveOpenCodeCandidatePaths({
        platform: "linux",
        homeDir: "/home/alice",
        env: { XDG_CONFIG_HOME: "/home/alice/.xdg" },
      }),
    ).toEqual(["/home/alice/.xdg/opencode/opencode.jsonc", "/home/alice/.xdg/opencode/opencode.json"]);

    expect(
      resolveOpenCodeCandidatePaths({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      }),
    ).toEqual([
      "C:\\Users\\alice\\.config\\opencode\\opencode.jsonc",
      "C:\\Users\\alice\\.config\\opencode\\opencode.json",
      "C:\\Users\\alice\\AppData\\Roaming\\opencode\\opencode.jsonc",
      "C:\\Users\\alice\\AppData\\Roaming\\opencode\\opencode.json",
    ]);
  });
});

describe("Standalone Gemini Web usage source formatting and secret masking", () => {
  it("formats 5-hour rolling and weekly limits into concise Paseo UsageReport windows", () => {
    const report = formatGeminiUsageReport({
      checkedAt: "2026-12-21T19:00:00.000Z",
      planLabel: "Google AI Pro",
      windows: [
        {
          kind: "fiveHours",
          label: "5-Hour Window",
          fractionUsed: 0.35,
          resetsAt: "2026-12-21T23:00:00.000Z",
        },
        {
          kind: "weekly",
          label: "Weekly Window",
          fractionUsed: 0.82,
          resetsAt: "2026-12-28T00:00:00.000Z",
        },
      ],
    });

    expect(report.status).toBe("available");
    if (report.status === "available") {
      expect(report.planLabel).toBe("AI Pro");
      expect(report.windows).toHaveLength(2);
      expect(report.windows[0]).toMatchObject({
        id: "gemini-5h",
        label: "Gemini · 5h",
        shortLabel: "5h",
        usedPct: 35,
        summary: true,
      });
      expect(report.windows[1]).toMatchObject({
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        shortLabel: "wk",
        usedPct: 82,
        summary: true,
      });
    }
  });

  it("handles missing or empty quota windows gracefully without throwing", () => {
    const empty = formatGeminiUsageReport({
      checkedAt: "2026-12-21T19:00:00.000Z",
      windows: [],
    });
    expect(empty.status).toBe("unavailable");

    const partial = formatGeminiUsageReport({
      checkedAt: "2026-12-21T19:00:00.000Z",
      windows: [
        {
          kind: "fiveHours",
          label: "5-Hour Window",
          fractionUsed: null,
          resetsAt: null,
        },
      ],
    });
    expect(partial.status).toBe("available");
  });

  it("masks gateway API keys cleanly", () => {
    expect(maskSecretValue("AQ.abcdefghijklmnopqrstuvwxyz123456")).toBe("AQ.abc••••3456");
    expect(maskSecretValue("short")).toBe("••••••••");
    expect(maskSecretValue(null)).toBeNull();
  });
});

describe("Antigravity (agy) multi-account status, usage parsing, and path resolution", () => {
  it("parses agy login --status email cleanly", () => {
    expect(parseAgyLoginStatusEmail("Signed in as olmopallaroni@gmail.com (Google OAuth).")).toBe(
      "olmopallaroni@gmail.com",
    );
    expect(parseAgyLoginStatusEmail("Error: not signed in; run 'agy login' to sign in")).toBeNull();
  });

  it("parses agy usage --json into ordered 5h/weekly windows and formats Paseo UsageReport", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.76,
                  reset_time: "2026-12-27T19:42:27Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.59,
                  reset_time: "2026-12-21T22:28:46Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
                { id: "3p-5h", window: "5h", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAgyUsageJson(raw, { mode: "isolated", email: "iolmoapp@gmail.com" });
    expect(parsed.windows.map((w) => w.label)).toEqual([
      "Gemini · 5h",
      "Gemini · Weekly",
      "Claude and GPT · 5h",
      "Claude and GPT · Weekly",
    ]);
    expect(parsed.windows[0].fractionRemaining).toBeCloseTo(0.59, 4);
    expect(parsed.windows[0].fractionUsed).toBeCloseTo(0.41, 4);

    const report = formatAntigravityUsageReport(parsed);
    expect(report.status).toBe("available");
    if (report.status === "available") {
      expect(report.windows).toHaveLength(4);
      expect(report.windows[0]).toMatchObject({
        id: "gemini-5h",
        label: "Gemini · 5h",
        shortLabel: "5h",
      });
    }
  });

  it("resolves cross-platform agy CLI candidate paths", () => {
    const mac = getAgyCandidatePaths({
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { PATH: "/usr/bin" },
    });
    expect(mac).toContain("/Users/alice/.local/bin/agy");
    expect(mac).toContain("/opt/homebrew/bin/agy");

    const win = getAgyCandidatePaths({
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { USERPROFILE: "C:\\Users\\alice", LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    expect(win).toContain("C:\\Users\\alice\\.local\\bin\\agy.exe");
  });

  it("handles disabled agy usage buckets without misreporting 0% or crashing", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 0 },
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.99 },
              ],
            },
          ],
        },
      },
    });
    const parsed = parseAgyUsageJson(raw, { mode: "isolated", email: "iolmoapp@gmail.com" });
    expect(parsed.windows[0].fractionRemaining).toBeNull();
    expect(parsed.windows[0].fractionUsed).toBeNull();
    expect(parsed.windows[1].fractionRemaining).toBeCloseTo(0.99, 4);
  });
});

describe("Accessible Gemini model mapping and harness naming", () => {
  it("maps hydrated account models strictly to Gemini · <Model> labels", () => {
    const hydrated = [
      {
        id: "70c82e7b1157a497",
        modeId: "70c82e7b1157a497",
        alias: "neon",
        title: "Neon",
        description: "Pro reasoning model",
        category: "MODE_CATEGORY_PRO",
      },
      {
        id: "375251226458a991",
        modeId: "375251226458a991",
        title: "Helium",
        description: "Fast reasoning model",
        category: "MODE_CATEGORY_FAST_DYNAMIC_THINKING",
      },
      {
        id: "9d8ca3786ebdfbea",
        modeId: "9d8ca3786ebdfbea",
        alias: "auto",
        title: "Auto",
        description: "Automatic model selection",
        category: "MODE_CATEGORY_AUTO",
      },
    ];

    const accessible = buildAccessibleGeminiModels(hydrated);
    expect(accessible.map((m) => [m.gatewayId, m.displayName, m.harnessName])).toEqual([
      ["gemini-neon", "Gemini Neon", "Gemini · Neon"],
      ["gemini-helium", "Gemini Helium", "Gemini · Helium"],
      ["gemini-auto", "Auto", "Gemini · Auto"],
    ]);

    expect(toHarnessGatewayModels(hydrated)).toEqual([
      { id: "gemini-neon", label: "Gemini · Neon", reasoning: true },
      { id: "gemini-helium", label: "Gemini · Helium", reasoning: true },
      { id: "gemini-auto", label: "Gemini · Auto", reasoning: true },
    ]);
  });
});

describe("Provider-scoped single-account usage discovery and expired session detection", () => {
  const ACC_ONE = "11111111-1111-4111-8111-111111111111";
  const ACC_TWO = "22222222-2222-4222-8222-222222222222";
  const mockAccounts = {
    async list() {
      return {
        defaultAccountId: ACC_ONE,
        accounts: [
          {
            id: ACC_ONE,
            label: "iolmoapp",
            email: "iolmoapp@gmail.com",
            source: { kind: "curl" as const, slot: "0" },
            health: "connected" as const,
            connected: true,
            isDefault: true,
            defaultModelId: "neon",
            availableModels: [],
            lastSyncedAt: null,
            lastError: null,
          },
          {
            id: ACC_TWO,
            label: "olmopallaroni",
            email: "olmopallaroni@gmail.com",
            source: { kind: "curl" as const, slot: "1" },
            health: "connected" as const,
            connected: true,
            isDefault: false,
            defaultModelId: "neon",
            availableModels: [],
            lastSyncedAt: null,
            lastError: null,
          },
        ],
      };
    },
  };

  const mockAgy = {
    async getSystemSignedInEmail() {
      return "olmopallaroni@gmail.com";
    },
    async resolveLinkForAccount(account: { id: string }) {
      if (account.id === ACC_ONE) {
        return {
          mode: "isolated" as const,
          connected: true,
          signedInEmail: "iolmoapp@gmail.com",
          isActiveForAgy: false,
          pendingLoginUrl: null,
        };
      }
      return {
        mode: "system" as const,
        connected: true,
        signedInEmail: "olmopallaroni@gmail.com",
        isActiveForAgy: true,
        pendingLoginUrl: null,
      };
    },
    isolatedHomeForAccount(id: string) {
      return `/tmp/agy-home/${id}`;
    },
  };

  it("shows strictly the selected Gemini account in session popovers and all connected accounts globally", async () => {
    const liveByAgent = new Map<string, string>([["agent-2", ACC_TWO]]);
    const source = createAntigravitlyUsageSource(
      mockAccounts as never,
      (agentId) => liveByAgent.get(agentId) ?? null,
    );
    expect(source.label).toBe("Gemini");
    expect(await source.discover({ kind: "global" })).toHaveLength(2);

    // Session defaults to defaultAccountId when env is omitted
    const defaultSession = await source.discover({
      kind: "session",
      provider: "antigravitly",
      env: {},
    });
    expect(defaultSession).toHaveLength(1);
    expect(defaultSession[0].input).toEqual({ accountId: ACC_ONE });
    expect(defaultSession[0].harness).toBe("Gemini");

    // Live agent switch overrides env accountId cleanly
    const switchedSession = await source.discover({
      kind: "session",
      provider: "antigravitly",
      env: { ANTIGRAVITLY_AGENT_ID: "agent-2", ANTIGRAVITLY_ACCOUNT_ID: ACC_ONE },
    });
    expect(switchedSession).toHaveLength(1);
    expect(switchedSession[0].input).toEqual({ accountId: ACC_TWO });

    expect(
      await source.discover({ kind: "session", provider: "antigravity", env: {} }),
    ).toHaveLength(0);
    expect(await source.discover({ kind: "session", provider: "codex", env: {} })).toHaveLength(0);
  });

  it("publishes only isolated Antigravity accounts globally (avoiding system duplicates) and resolves isolated session scope with matching key", async () => {
    expect(formatUsageAccountLabel("Custom Label", "Info.Adsvantedge@gmail.com")).toBe(
      "info.adsvantedge@gmail.com",
    );
    const source = createExtraAntigravityUsageSource(mockAccounts as never, mockAgy as never);
    const discovered = await source.discover({ kind: "global" });
    expect(discovered).toHaveLength(1);
    expect(discovered.map((entry) => entry.label)).toEqual(["iolmoapp@gmail.com"]);

    const isolatedSession = await source.discover({
      kind: "session",
      provider: "antigravity",
      env: { ANTIGRAVITLY_AGY_ACCOUNT_ID: ACC_ONE },
    });
    expect(isolatedSession).toHaveLength(1);
    expect(isolatedSession[0].key).toBe(discovered[0].key);
    expect(isolatedSession[0].label).toBe("iolmoapp@gmail.com");

    expect(
      await source.discover({
        kind: "session",
        provider: "antigravity",
        env: { ANTIGRAVITLY_AGY_ACCOUNT_ID: ACC_TWO },
      }),
    ).toHaveLength(0);
    expect(
      await source.discover({ kind: "session", provider: "antigravity", env: {} }),
    ).toHaveLength(0);
    expect(
      await source.discover({ kind: "session", provider: "antigravitly", env: {} }),
    ).toHaveLength(0);
  });

  it("classifies signed-out Gemini Web HTML (empty WIZ email) as SESSION_EXPIRED instead of EMAIL_MISMATCH", async () => {
    const readUsage = createGeminiUsageReader(async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => "<html><script>window.WIZ_global_data = {};</script></html>",
    }));

    await expect(
      readUsage("__Secure-1PSID=stale", "iolmoapp@gmail.com", "0", new AbortController().signal),
    ).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
  });

  it("exposes Gemini's 3 thinking levels (default high) and Full access mode on Antigravitly", () => {
    expect(THINKING_OPTIONS.map(({ id, label, isDefault }) => [id, label, Boolean(isDefault)])).toEqual([
      ["low", "Low", false],
      ["medium", "Medium", false],
      ["high", "High", true],
    ]);
    expect(normalizeEffortOption("xhigh")).toBe("high");
    expect(normalizeEffortOption("max")).toBe("high");
    expect(normalizeEffortOption("auto")).toBe("high");
    expect(ANTIGRAVITLY_MODES.map((m) => m.id)).toEqual(["chat", "agent", "full-access"]);
    expect(ANTIGRAVITLY_MODES[2]).toMatchObject({
      id: "full-access",
      label: "Full access",
      permissionTier: "dangerous",
      isUnattended: true,
    });
  });

  it("identifies Gemini Web quota models across Gemini, Pi, OpenCode, and Codex", () => {
    expect(isGeminiWebHarnessModel("antigravitly", null)).toBe(true);
    expect(isGeminiWebHarnessModel("antigravity", "gemini-4-neon-high")).toBe(false);
    expect(isGeminiWebHarnessModel("pi", "Gemini/gemini-neon")).toBe(true);
    expect(isGeminiWebHarnessModel("pi", "gemini-helium")).toBe(true);
    expect(isGeminiWebHarnessModel("pi", "Unsloth/atom")).toBe(false);
    expect(isGeminiWebHarnessModel("opencode", "gemini/gemini-auto")).toBe(true);
    expect(isGeminiWebHarnessModel("opencode", "openai/gpt-5")).toBe(false);
    expect(isGeminiWebHarnessModel("codex", "gemini-neon")).toBe(true);
    expect(isGeminiWebHarnessModel("codex", "gpt-5.6-sol")).toBe(false);
  });

  it("parses WIZ tokens, lists MaZiqc chats, and deletes via GzXR5e batchexecute RPC", async () => {
    const html = `<script>window.WIZ_global_data = {"SNlM0e":"csrf-tok","cfb2h":"boq_test","FdrFJe":"-123456"};</script>`;
    expect(parseWizSessionTokens(html)).toEqual({
      snlm0e: "csrf-tok",
      bl: "boq_test",
      fSid: "-123456",
    });

    const listRes = await listGeminiWebConversations({
      cookie: "SID=ok",
      slot: "1",
      snlm0e: "csrf-tok",
      signal: new AbortController().signal,
      fetchImpl: async (url, init) => {
        expect(url).toContain("/u/1/_/BardChatUi/data/batchexecute?rpcids=MaZiqc");
        expect(init?.method).toBe("POST");
        const inner = JSON.stringify([null, null, [["c_deadbeef1234", "Agent turn", null, false], ["c_feedface5678", "Pinned", null, true]]]);
        return {
          status: 200,
          headers: { get: () => null },
          text: async () => `)]}'\n123\n${JSON.stringify([["wrb.fr", "MaZiqc", inner]])}`,
        };
      },
    });
    expect(listRes.ok).toBe(true);
    expect(listRes.conversations).toEqual([
      { id: "c_deadbeef1234", title: "Agent turn", pinned: false },
      { id: "c_feedface5678", title: "Pinned", pinned: true },
    ]);

    let capturedBody = "";
    const deleted = await deleteGeminiWebConversation({
      conversationId: "c_deadbeef1234",
      cookie: "SID=ok",
      slot: "0",
      snlm0e: "csrf-tok",
      signal: new AbortController().signal,
      fetchImpl: async (url, init) => {
        expect(url).toContain("/_/BardChatUi/data/batchexecute?rpcids=GzXR5e");
        capturedBody = init?.body ?? "";
        return {
          status: 200,
          headers: { get: () => null },
          text: async () => `)]}'\n50\n${JSON.stringify([["wrb.fr", "GzXR5e", "[]"]])}`,
        };
      },
    });
    expect(deleted).toBe(true);
    expect(decodeURIComponent(capturedBody)).toContain("c_deadbeef1234");
    expect(decodeURIComponent(capturedBody)).toContain("at=csrf-tok");
  });

  it("merges rotated Set-Cookie values and rotates Google cookies proactively", async () => {
    const merged = mergeCookieHeader("__Secure-1PSID=abc; __Secure-1PSIDTS=old-ts", [
      "__Secure-1PSIDTS=new-ts; Path=/; Secure; HttpOnly",
      "__Secure-3PSIDTS=new-3p; Path=/; Secure",
    ]);
    expect(merged.changed).toBe(true);
    expect(merged.cookie).toContain("__Secure-1PSID=abc");
    expect(merged.cookie).toContain("__Secure-1PSIDTS=new-ts");
    expect(merged.cookie).toContain("__Secure-3PSIDTS=new-3p");

    const rotated = await rotateGoogleCookies(
      "__Secure-1PSID=abc; __Secure-1PSIDTS=old-ts",
      new AbortController().signal,
      async (url, init) => {
        expect(url).toBe("https://accounts.google.com/RotateCookies");
        expect(init?.method).toBe("POST");
        return {
          status: 200,
          headers: {
            get: () => null,
            getSetCookie: () => ["__Secure-1PSIDTS=fresh-ts; Path=/; Secure"],
          },
          text: async () => ")]}'\n[]",
        };
      },
    );
    expect(rotated.ok).toBe(true);
    expect(rotated.changed).toBe(true);
    expect(rotated.cookie).toContain("__Secure-1PSIDTS=fresh-ts");
  });
});
