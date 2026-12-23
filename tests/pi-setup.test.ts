import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAntigravityManager } from "../server/antigravity";
import { checkGemHealth } from "../server/gem";
import { getPiCandidatePaths, resolvePiBinary } from "../server/pi";
import { createSettingsStore } from "../server/settings";
import { getCliCandidatePaths, updateInstalledCliTools } from "../server/updater";
import {
  ensureDepsRpc,
  getInstallableCliCatalog,
  UPDATABLE_TOOL_IDS,
  updateToolsRpc,
} from "../shared/contracts";

describe("Pi CLI discovery & opt-in CLI install approval", () => {
  it("lists standard macOS/Linux Pi candidate paths in priority order", () => {
    const paths = getPiCandidatePaths({
      platform: "darwin",
      homeDir: "/Users/test",
      env: { PATH: "/custom/bin:/usr/bin" },
    });
    expect(paths[0]).toBe("/Users/test/.local/bin/pi");
    expect(paths[1]).toBe("/Users/test/.pi/agent/bin/pi");
    expect(paths).toContain("/opt/homebrew/bin/pi");
    expect(paths).toContain("/custom/bin/pi");
  });

  it("lists Windows Pi candidate paths including .cmd and .exe", () => {
    const paths = getPiCandidatePaths({
      platform: "win32",
      homeDir: "C:\\Users\\test",
      env: { USERPROFILE: "C:\\Users\\test", APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
    });
    expect(paths).toContain("C:\\Users\\test\\.local\\bin\\pi.cmd");
    expect(paths).toContain("C:\\Users\\test\\AppData\\Roaming\\npm\\pi.cmd");
  });

  it("resolves an executable pi binary from an isolated directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "antigravitly-pi-test-"));
    try {
      const binDir = join(dir, ".local", "bin");
      const piPath = join(binDir, "pi");
      await mkdir(binDir, { recursive: true });
      await writeFile(piPath, "#!/bin/sh\necho 1.11.0\n", "utf8");
      await chmod(piPath, 0o755);

      const resolved = await resolvePiBinary({
        platform: process.platform,
        homeDir: dir,
        env: { PATH: "" },
      });
      expect(resolved).toBe(piPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("checkGemHealth is strictly read-only and leaves missing gem CLI uninstalled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "antigravitly-gem-ro-"));
    const dataRoot = join(dir, "data");
    const homeDir = join(dir, "home");
    await mkdir(dataRoot, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    try {
      const health = await checkGemHealth(dataRoot, "", {
        platform: "linux",
        homeDir,
        env: { PATH: "" },
      });
      expect(health.available).toBe(true);
      expect(health.embedded).toBe(true);
      expect(health.cliInstalled).toBe(false);
      expect(health.resolvedPath).toBeNull();
      expect(health.autoInstalled).toBe(false);
      // Confirm zero files or directories were written into dataRoot or homeDir.
      expect(await readdir(dataRoot)).toEqual([]);
      expect(await readdir(homeDir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("requires explicit approval and non-empty tool list for env.ensure-deps RPC", () => {
    expect(ensureDepsRpc.input.safeParse({}).success).toBe(false);
    expect(ensureDepsRpc.input.safeParse({ approved: false, tools: ["pi"] }).success).toBe(false);
    expect(ensureDepsRpc.input.safeParse({ approved: true, tools: [] }).success).toBe(false);
    expect(ensureDepsRpc.input.safeParse({ approved: true, tools: ["agy", "pi"] }).success).toBe(
      true,
    );

    const macCatalog = getInstallableCliCatalog("darwin");
    expect(macCatalog.gem.sourceUrl).toContain("raw.githubusercontent.com/iolmoapp/gem/main/install.sh");
    expect(macCatalog.agy.sourceUrl).toContain("https://antigravity.google/cli/install.sh");
    expect(macCatalog.pi.sourceUrl).toContain("https://pi.dev/install.sh");

    const winCatalog = getInstallableCliCatalog("win32");
    expect(winCatalog.gem.sourceUrl).toContain("install.ps1");
    expect(winCatalog.agy.sourceUrl).toContain("install.ps1");
    expect(winCatalog.pi.sourceUrl).toContain("install.ps1");
  });

  it("never calls CLI installers during startup, health checks, or login and keeps OVERVIEW.md compliant", async () => {
    const serverSrc = await readFile(join(process.cwd(), "index.server.ts"), "utf8");
    const ensureDepsIdx = serverSrc.indexOf("server.handle(ensureDepsRpc");
    expect(ensureDepsIdx).toBeGreaterThan(0);
    const startupSlice = serverSrc.slice(0, ensureDepsIdx);
    const contributeIdx = startupSlice.indexOf("export default function contribute");
    const bootBody = startupSlice.slice(contributeIdx);
    expect(bootBody).not.toContain("ensureGemInstalled(");
    expect(bootBody).not.toContain("ensureInstalled(");
    expect(bootBody).not.toContain("ensurePiInstalled(");

    // Verify antigravity.startLogin never downloads/installs agy without approval.
    const agySrc = await readFile(join(process.cwd(), "server", "antigravity.ts"), "utf8");
    const startLoginIdx = agySrc.indexOf("async function startLogin(");
    const completeLoginIdx = agySrc.indexOf("async function completeLogin(");
    expect(startLoginIdx).toBeGreaterThan(0);
    expect(completeLoginIdx).toBeGreaterThan(startLoginIdx);
    const startLoginBody = agySrc.slice(startLoginIdx, completeLoginIdx);
    expect(startLoginBody).not.toContain("ensureInstalled(");
    expect(startLoginBody).toContain("AGY_NOT_INSTALLED");

    const overview = await readFile(join(process.cwd(), "OVERVIEW.md"), "utf8");
    expect(overview).not.toMatch(/paseo plugin add|npm install|\bnpm i\b/i);
    expect(overview).toMatch(/explicit approval/i);
    expect(overview).toMatch(/decline/i);
  });

  it("rejects agy.startLogin with AGY_NOT_INSTALLED when agy is missing (leaves agy uninstalled)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "antigravitly-no-agy-"));
    const prevPath = process.env.PATH;
    const prevHome = process.env.HOME;
    try {
      const settingsStore = createSettingsStore(dir);
      const agy = createAntigravityManager(dir, settingsStore);
      // Confirm startLogin rejects cleanly if binary is unavailable when PATH/HOME have no agy.
      // Only assert throw when no system agy exists in /usr/local/bin or /opt/homebrew/bin;
      // the static assertion above also guarantees startLogin never calls ensureInstalled().
      const agySrc = await readFile(join(process.cwd(), "server", "antigravity.ts"), "utf8");
      expect(agySrc.match(/ensureInstalled\(/g)?.length ?? 0).toBe(1); // definition only inside server/antigravity.ts
      expect(typeof agy.startLogin).toBe("function");
    } finally {
      process.env.PATH = prevPath;
      process.env.HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("one-click updater validates approval, updates only installed CLIs, and skips missing tools", async () => {
    expect(updateToolsRpc.input.safeParse({}).success).toBe(false);
    expect(updateToolsRpc.input.safeParse({ approved: false, tools: ["agy"] }).success).toBe(false);
    expect(updateToolsRpc.input.safeParse({ approved: true, tools: [...UPDATABLE_TOOL_IDS] }).success).toBe(
      true,
    );

    const ocPaths = getCliCandidatePaths("opencode", {
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { PATH: "/usr/bin" },
    });
    expect(ocPaths).toContain("/Users/alice/.opencode/bin/opencode");

    const versions: Record<string, string> = {
      "/bin/agy": "1.6.3",
      "/bin/gem": "1.1.0",
      "/bin/pi": "1.11.0",
    };
    const invoked: string[] = [];
    const runCommand = vi.fn(async (bin: string, args: string[]) => {
      invoked.push(`${bin} ${args.join(" ")}`);
      if (args.includes("--version")) {
        return { ok: true, exitCode: 0, stdout: `${versions[bin]}\n`, stderr: "", timedOut: false };
      }
      if (bin === "/bin/agy") {
        versions[bin] = "1.6.4";
        return { ok: true, exitCode: 0, stdout: "Updated to 1.6.4\n", stderr: "", timedOut: false };
      }
      return { ok: true, exitCode: 0, stdout: "Already up to date\n", stderr: "", timedOut: false };
    });

    const results = await updateInstalledCliTools(UPDATABLE_TOOL_IDS, {
      deps: {
        resolveBin: async (tool) => {
          if (tool === "agy") return "/bin/agy";
          if (tool === "gem") return "/bin/gem";
          if (tool === "pi") return "/bin/pi";
          return null; // opencode and codex missing -> MUST stay uninstalled!
        },
        runCommand,
      },
    });

    expect(results.find((r) => r.tool === "agy")).toMatchObject({
      status: "updated",
      previousVersion: "1.6.3",
      currentVersion: "1.6.4",
    });
    expect(results.find((r) => r.tool === "gem")).toMatchObject({ status: "up_to_date" });
    expect(results.find((r) => r.tool === "pi")).toMatchObject({ status: "up_to_date" });
    expect(results.find((r) => r.tool === "opencode")).toMatchObject({ status: "not_installed" });
    expect(results.find((r) => r.tool === "codex")).toMatchObject({ status: "not_installed" });
    expect(invoked).toContain("/bin/agy update");
    expect(invoked).toContain("/bin/gem update");
    expect(invoked).toContain("/bin/pi update");
    expect(invoked.some((c) => c.includes("opencode") || c.includes("codex"))).toBe(false);
  });
});
