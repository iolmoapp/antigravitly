import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkGemHealth } from "../server/gem";
import { getPiCandidatePaths, resolvePiBinary } from "../server/pi";
import { ensureDepsRpc, getInstallableCliCatalog } from "../shared/contracts";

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

  it("never calls CLI installers during plugin startup and keeps OVERVIEW.md compliant", async () => {
    const serverSrc = await readFile(join(process.cwd(), "index.server.ts"), "utf8");
    const ensureDepsIdx = serverSrc.indexOf("server.handle(ensureDepsRpc");
    expect(ensureDepsIdx).toBeGreaterThan(0);
    const startupSlice = serverSrc.slice(0, ensureDepsIdx);
    // Imports may mention ensureGemInstalled/ensurePiInstalled, so inspect only function invocations after contribute(.
    const contributeIdx = startupSlice.indexOf("export default function contribute");
    const bootBody = startupSlice.slice(contributeIdx);
    expect(bootBody).not.toContain("ensureGemInstalled(");
    expect(bootBody).not.toContain("ensureInstalled(");
    expect(bootBody).not.toContain("ensurePiInstalled(");

    const overview = await readFile(join(process.cwd(), "OVERVIEW.md"), "utf8");
    expect(overview).not.toMatch(/paseo plugin add|npm install|\bnpm i\b/i);
    expect(overview).toMatch(/explicit approval/i);
    expect(overview).toMatch(/decline/i);
  });
});
