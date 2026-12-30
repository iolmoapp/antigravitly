import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAntigravityManager } from "../server/antigravity";
import { createSettingsStore } from "../server/settings";
import type { AccountSummary } from "../shared/contracts";
import {
  AGY_ACCOUNT_META_KEY,
  AGY_ACCOUNT_SELECTED_AT_META_KEY,
  extractAccountIdFromSessionSymlinkTarget,
  getSessionAccountCandidateIds,
  LAST_TURN_ACCOUNT_META_KEY,
  LAST_TURN_AGY_ACCOUNT_META_KEY,
  LAST_TURN_WEB_ACCOUNT_META_KEY,
  resolveComposerSelectedAccount,
  resolveManualSessionAccountId,
  resolveSessionAccountIdFromMetadata,
  RUNNING_AGY_ACCOUNT_META_KEY,
  RUNNING_WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_SELECTED_AT_META_KEY,
} from "../shared/session-account";

const ACC_INFO = "0dadb3d4-99a8-4e8a-8a43-a876c631a4a4";
const ACC_IOLMO = "9b3d04d1-7354-4c50-99b1-c1b9c3b691d0";
const ACC_OLMO = "c64fd76f-0580-4204-8351-717268c1e0fb";

function makeAccount(
  id: string,
  label: string,
  email: string,
  opts: {
    connected?: boolean;
    isDefault?: boolean;
    agyMode?: "system" | "isolated" | "unlinked";
    agyConnected?: boolean;
    isActiveForAgy?: boolean;
  } = {},
): AccountSummary {
  return {
    id,
    label,
    email,
    source: { kind: "curl", slot: "0" },
    health: opts.connected === false ? "expired" : "connected",
    connected: opts.connected ?? true,
    isDefault: opts.isDefault ?? false,
    defaultModelId: "gemini-neon",
    availableModels: [],
    lastSyncedAt: null,
    lastError: null,
    antigravity: {
      mode: opts.agyMode ?? "isolated",
      connected: opts.agyConnected ?? true,
      signedInEmail: email,
      isActiveForAgy: opts.isActiveForAgy ?? false,
      pendingLoginUrl: null,
    },
  };
}

const SAMPLE_ACCOUNTS: AccountSummary[] = [
  makeAccount(ACC_INFO, "info.adsvantedge", "info.adsvantedge@gmail.com", {
    agyMode: "isolated",
    isActiveForAgy: true,
  }),
  makeAccount(ACC_IOLMO, "iolmoapp", "iolmoapp@gmail.com", {
    isDefault: true,
    agyMode: "system",
  }),
  makeAccount(ACC_OLMO, "olmopallaroni", "olmopallaroni@gmail.com", {
    agyMode: "isolated",
  }),
];

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Starred-default account resolution with timestamped manual overrides", () => {
  it("uses the starred default for both new AND old sessions (Gemini and Antigravity)", () => {
    // Brand-new draft & new-workspace sessions follow starred defaults.
    expect(
      resolveComposerSelectedAccount({
        kind: "antigravity",
        context: "draft",
        accounts: SAMPLE_ACCOUNTS,
        defaultAccountId: ACC_IOLMO,
        activeAgyAccountId: ACC_INFO,
        activeAgyAccountUpdatedAt: 1000,
        metadata: {},
      })?.id,
    ).toBe(ACC_INFO);

    expect(
      resolveComposerSelectedAccount({
        kind: "gemini-web",
        context: "new-workspace",
        accounts: SAMPLE_ACCOUNTS,
        defaultAccountId: ACC_IOLMO,
        activeAgyAccountId: ACC_INFO,
        defaultAccountUpdatedAt: 1000,
        metadata: {},
      })?.id,
    ).toBe(ACC_IOLMO);

    // Existing old Antigravity session with running/lastTurn/legacy auto-pinned agyAccountId (no selectedAt)
    // follows the starred default (info.adsvantedge).
    expect(
      resolveComposerSelectedAccount({
        kind: "antigravity",
        context: "agent",
        accounts: SAMPLE_ACCOUNTS,
        defaultAccountId: ACC_IOLMO,
        activeAgyAccountId: ACC_INFO,
        activeAgyAccountUpdatedAt: 1000,
        metadata: {
          [AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
          [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
          [LAST_TURN_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
          [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
        },
      })?.id,
    ).toBe(ACC_INFO);

    // Existing old Gemini Web session with running/lastTurn/providerOptions.accountId (no selectedAt)
    // follows the starred default (iolmoapp).
    expect(
      resolveComposerSelectedAccount({
        kind: "gemini-web",
        context: "agent",
        accounts: SAMPLE_ACCOUNTS,
        defaultAccountId: ACC_IOLMO,
        activeAgyAccountId: ACC_INFO,
        defaultAccountUpdatedAt: 1000,
        metadata: {
          [WEB_ACCOUNT_META_KEY]: ACC_OLMO,
          [RUNNING_WEB_ACCOUNT_META_KEY]: ACC_OLMO,
          [LAST_TURN_WEB_ACCOUNT_META_KEY]: ACC_OLMO,
          [LAST_TURN_ACCOUNT_META_KEY]: ACC_OLMO,
        },
        optionAccountId: ACC_OLMO,
      })?.id,
    ).toBe(ACC_IOLMO);
  });

  it("honors manual account selection on a session until a newer account is starred", () => {
    // Manual Antigravity pick at t=2000 (>= starred at t=1000) overrides starred default.
    expect(
      resolveComposerSelectedAccount({
        kind: "antigravity",
        context: "agent",
        accounts: SAMPLE_ACCOUNTS,
        defaultAccountId: ACC_IOLMO,
        activeAgyAccountId: ACC_INFO,
        activeAgyAccountUpdatedAt: 1000,
        metadata: {
          [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
          [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 2000,
        },
      })?.id,
    ).toBe(ACC_OLMO);

    // Later, user stars info.adsvantedge at t=3000 (> manual pick at t=2000) -> supersedes manual pick!
    expect(
      resolveComposerSelectedAccount({
        kind: "antigravity",
        context: "agent",
        accounts: SAMPLE_ACCOUNTS,
        defaultAccountId: ACC_IOLMO,
        activeAgyAccountId: ACC_INFO,
        activeAgyAccountUpdatedAt: 3000,
        metadata: {
          [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
          [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 2000,
        },
      })?.id,
    ).toBe(ACC_INFO);

    // Manual Gemini pick at t=2500 (>= starred at t=1000) overrides starred default.
    expect(
      resolveComposerSelectedAccount({
        kind: "gemini-web",
        context: "agent",
        accounts: SAMPLE_ACCOUNTS,
        defaultAccountId: ACC_IOLMO,
        activeAgyAccountId: ACC_INFO,
        defaultAccountUpdatedAt: 1000,
        metadata: {
          [WEB_ACCOUNT_META_KEY]: ACC_OLMO,
          [WEB_ACCOUNT_SELECTED_AT_META_KEY]: 2500,
        },
      })?.id,
    ).toBe(ACC_OLMO);

    // Scheduled send pinned at fire time (t=4000 >= starred at t=3000) wins over starred default.
    expect(
      resolveManualSessionAccountId({
        kind: "antigravity",
        defaultUpdatedAt: 3000,
        metadata: {
          [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
          [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 4000,
        },
      }),
    ).toBe(ACC_OLMO);
  });

  it("falls back to starred Antigravity account if manually picked account became disconnected", () => {
    const accountsWithDisconnected = [
      makeAccount(ACC_INFO, "info.adsvantedge", "info.adsvantedge@gmail.com", {
        agyMode: "isolated",
        agyConnected: false,
      }),
      makeAccount(ACC_IOLMO, "iolmoapp", "iolmoapp@gmail.com", {
        agyMode: "system",
        agyConnected: true,
        isActiveForAgy: true,
      }),
    ];
    const resolved = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "agent",
      accounts: accountsWithDisconnected,
      defaultAccountId: ACC_INFO,
      activeAgyAccountId: ACC_IOLMO,
      activeAgyAccountUpdatedAt: 1000,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 2000,
      },
    });
    expect(resolved?.id).toBe(ACC_IOLMO);
  });

  it("returns empty server candidate list when no post-star manual override exists", () => {
    expect(
      getSessionAccountCandidateIds({
        kind: "antigravity",
        defaultUpdatedAt: 2000,
        metadata: {
          [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
          [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 1500,
          [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_INFO,
          [LAST_TURN_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        },
      }),
    ).toEqual([]);

    expect(
      resolveSessionAccountIdFromMetadata({
        kind: "antigravity",
        defaultUpdatedAt: 2000,
        metadata: {
          [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
          [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 2500,
        },
      }),
    ).toBe(ACC_OLMO);
  });

  it("extracts isolated account UUID from session symlink paths on POSIX and Windows and via AntigravityManager", async () => {
    expect(
      extractAccountIdFromSessionSymlinkTarget(
        `/Users/alice/.paseo/plugin-data/antigravitly/accounts/${ACC_INFO}/agy-home/.gemini/antigravity-cli`,
      ),
    ).toBe(ACC_INFO);
    expect(
      extractAccountIdFromSessionSymlinkTarget(
        `C:\\Users\\alice\\.paseo\\plugin-data\\antigravitly\\accounts\\${ACC_OLMO.toUpperCase()}\\agy-home\\.gemini\\antigravity-cli`,
      ),
    ).toBe(ACC_OLMO);
    expect(
      extractAccountIdFromSessionSymlinkTarget("/Users/alice/.gemini/antigravity-cli"),
    ).toBeNull();

    const root = await mkdtemp(join(tmpdir(), "antigravitly-detect-sess-"));
    tempDirs.push(root);
    const settingsStore = createSettingsStore(root);
    const agy = createAntigravityManager(root, settingsStore);

    const agentId = "agent-live-123";
    const isoCliDir = join(root, "accounts", ACC_INFO, "agy-home", ".gemini", "antigravity-cli");
    await mkdir(isoCliDir, { recursive: true });
    const sessionGemini = agy.mergedSessionGeminiDirPath(agentId);
    await mkdir(sessionGemini, { recursive: true });
    await symlink(isoCliDir, join(sessionGemini, "antigravity-cli"));

    expect(await agy.detectSessionGeminiAccountId(agentId)).toBe(ACC_INFO);
    expect(await agy.detectSessionGeminiAccountId("agent-system-host")).toBeNull();

    await agy.cleanupSessionGeminiDir(agentId);
    expect(await agy.detectSessionGeminiAccountId(agentId)).toBeNull();
  });
});
