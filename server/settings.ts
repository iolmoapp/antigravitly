import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  normalizeEffortOption,
  pluginSettingsSchema,
  type EnabledHarnesses,
  type PluginSettings,
} from "../shared/contracts";

export const DEFAULT_PLUGIN_SETTINGS: PluginSettings = {
  gemBinaryPath: "",
  defaultAccountId: null,
  defaultAccountUpdatedAt: 0,
  activeAgyAccountId: null,
  activeAgyAccountUpdatedAt: 0,
  defaultEffort: "high",
  showThinking: true,
  quotaDisplayMode: "consumed",
  gatewayAutoStart: true,
  gatewayPort: 18080,
  autoResyncHarnesses: true,
  enabledHarnesses: {
    codex: false,
    pi: false,
    opencode: false,
  },
  piWireApi: "openai-completions",
};

export type PluginSettingsPatch = Omit<Partial<PluginSettings>, "enabledHarnesses"> & {
  enabledHarnesses?: Partial<EnabledHarnesses>;
};

export function resolvePluginDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const paseoHome = (env.PASEO_HOME && env.PASEO_HOME.trim()) || join(homedir(), ".paseo");
  return join(paseoHome, "plugin-data", "antigravitly");
}

export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirPath, 0o700).catch(() => {});
  }
}

export async function writePrivateFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, { mode: 0o600, encoding: "utf8" });
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600).catch(() => {});
    }
    await rename(tmpPath, filePath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

export function createSettingsStore(dataRoot: string) {
  const filePath = join(dataRoot, "settings.json");

  async function read(): Promise<PluginSettings> {
    try {
      const raw = await readFile(filePath, "utf8");
      const loaded = JSON.parse(raw) as Record<string, unknown>;
      const parsed = pluginSettingsSchema.safeParse({
        ...DEFAULT_PLUGIN_SETTINGS,
        ...loaded,
        gemBinaryPath:
          typeof loaded.gemBinaryPath === "string"
            ? loaded.gemBinaryPath
            : typeof loaded.agxBinaryPath === "string"
              ? loaded.agxBinaryPath
              : DEFAULT_PLUGIN_SETTINGS.gemBinaryPath,
        defaultEffort: normalizeEffortOption(
          loaded.defaultEffort,
          DEFAULT_PLUGIN_SETTINGS.defaultEffort,
        ),
        enabledHarnesses: {
          ...DEFAULT_PLUGIN_SETTINGS.enabledHarnesses,
          ...(loaded.enabledHarnesses && typeof loaded.enabledHarnesses === "object"
            ? (loaded.enabledHarnesses as Record<string, unknown>)
            : {}),
        },
      });
      if (parsed.success) return parsed.data;
    } catch {
      // Missing or malformed settings fall back cleanly to defaults.
    }
    return {
      ...DEFAULT_PLUGIN_SETTINGS,
      enabledHarnesses: { ...DEFAULT_PLUGIN_SETTINGS.enabledHarnesses },
    };
  }

  async function update(patch: PluginSettingsPatch): Promise<PluginSettings> {
    const current = await read();
    const next = pluginSettingsSchema.parse({
      ...current,
      ...patch,
      gemBinaryPath:
        patch.gemBinaryPath !== undefined ? patch.gemBinaryPath.trim() : current.gemBinaryPath,
      enabledHarnesses: {
        ...current.enabledHarnesses,
        ...(patch.enabledHarnesses ?? {}),
      },
    });
    await ensurePrivateDir(dataRoot);
    await writePrivateFileAtomic(filePath, JSON.stringify(next, null, 2) + "\n");
    return next;
  }

  return { read, update, filePath };
}

export type SettingsStore = ReturnType<typeof createSettingsStore>;
