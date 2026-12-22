import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getPiCandidatePaths, resolvePiBinary } from "../server/pi";

describe("Pi CLI auto-setup discovery", () => {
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
      await import("node:fs/promises").then((fs) => fs.mkdir(binDir, { recursive: true }));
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
});
