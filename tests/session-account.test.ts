import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAntigravityManager } from "../server/antigravity";
import { createSettingsStore } from "../server/settings";
import type { AccountSummary } from "../shared/contracts";
import {
  AGY_ACCOUNT_META_KEY,
  extractAccountIdFromSessionSymlinkTarget,
  getSessionAccountCandidateIds,
  LAST_TURN_ACCOUNT_META_KEY,
  LAST_TURN_AGY_ACCOUNT_META_KEY,
  LAST_TURN_WEB_ACCOUNT_META_KEY,
  resolveComposerSelectedAccount,
  resolveSessionAccountIdFromMetadata,
  RUNNING_AGY_ACCOUNT_META_KEY,
  RUNNING_WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_META_KEY,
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

describe("Session account resolution for input bar and running/latest-used preservation", () => {
  it("uses the starred default for brand-new drafts and new-workspace composers unless explicitly overridden", () => {
    const draftAgy = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "draft",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_INFO,
      metadata: {},
    });
    expect(draftAgy?.id).toBe(ACC_INFO);

    const draftWeb = resolveComposerSelectedAccount({
      kind: "gemini-web",
      context: "new-workspace",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_INFO,
      metadata: {},
    });
    expect(draftWeb?.id).toBe(ACC_IOLMO);

    const pinnedDraft = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "draft",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_INFO,
      metadata: { [AGY_ACCOUNT_META_KEY]: ACC_OLMO },
    });
    expect(pinnedDraft?.id).toBe(ACC_OLMO);
  });

  it("keeps already-working Antigravity sessions on their running or latest-used account when starred default changes", () => {
    // Pre-existing idle/running agent whose last turn ran on iolmoapp while starred default changed to info.adsvantedge.
    const fromLastTurn = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_INFO,
      metadata: { [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO },
    });
    expect(fromLastTurn?.id).toBe(ACC_IOLMO);

    // Running agent currently executing on info.adsvantedge while an earlier turn ran on iolmoapp
    // and starred default was later changed to olmopallaroni -> shows currently running info.adsvantedge.
    const fromRunning = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_OLMO,
      metadata: {
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    expect(fromRunning?.id).toBe(ACC_INFO);

    // Running first-turn agent (no lastTurnAccountId yet) with runningAgyAccountId stamped -> ignores new starred default.
    const firstTurnRunning = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_OLMO,
      metadata: { [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_INFO },
    });
    expect(firstTurnRunning?.id).toBe(ACC_INFO);

    // Explicit per-session pick overrides running/lastTurn/default.
    const explicitPick = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_INFO,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    expect(explicitPick?.id).toBe(ACC_OLMO);
  });

  it("keeps already-working Gemini Web sessions on their running or latest-used account when starred default changes", () => {
    const fromRunningWeb = resolveComposerSelectedAccount({
      kind: "gemini-web",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_INFO,
      activeAgyAccountId: ACC_INFO,
      metadata: {
        [RUNNING_WEB_ACCOUNT_META_KEY]: ACC_OLMO,
        [LAST_TURN_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    expect(fromRunningWeb?.id).toBe(ACC_OLMO);

    const fromLastTurnWeb = resolveComposerSelectedAccount({
      kind: "gemini-web",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_INFO,
      activeAgyAccountId: ACC_INFO,
      metadata: {
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    expect(fromLastTurnWeb?.id).toBe(ACC_IOLMO);

    const fromOption = resolveComposerSelectedAccount({
      kind: "gemini-web",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_INFO,
      activeAgyAccountId: ACC_INFO,
      metadata: {
        [RUNNING_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
      optionAccountId: ACC_OLMO,
    });
    expect(fromOption?.id).toBe(ACC_OLMO);
  });

  it("prevents legacy lastTurnAccountId from bleeding across Antigravity <-> Gemini staged switches", () => {
    // Chat ran on Antigravity (info.adsvantedge); staging Gemini should use Gemini default (iolmoapp).
    const stagedGemini = resolveComposerSelectedAccount({
      kind: "gemini-web",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_INFO,
      metadata: {
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [LAST_TURN_AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_INFO,
      },
    });
    expect(stagedGemini?.id).toBe(ACC_IOLMO);

    // Chat ran on Gemini (iolmoapp); staging Antigravity should use Antigravity default (info.adsvantedge).
    const stagedAgy = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "agent",
      accounts: SAMPLE_ACCOUNTS,
      defaultAccountId: ACC_IOLMO,
      activeAgyAccountId: ACC_INFO,
      metadata: {
        [RUNNING_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    expect(stagedAgy?.id).toBe(ACC_INFO);
  });

  it("falls back to connected running Antigravity account if explicit selection became disconnected", () => {
    const accountsWithDisconnected = [
      makeAccount(ACC_INFO, "info.adsvantedge", "info.adsvantedge@gmail.com", {
        agyMode: "isolated",
        agyConnected: false,
      }),
      makeAccount(ACC_IOLMO, "iolmoapp", "iolmoapp@gmail.com", {
        agyMode: "system",
        agyConnected: true,
      }),
    ];
    const resolved = resolveComposerSelectedAccount({
      kind: "antigravity",
      context: "agent",
      accounts: accountsWithDisconnected,
      defaultAccountId: ACC_INFO,
      activeAgyAccountId: ACC_INFO,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    expect(resolved?.id).toBe(ACC_IOLMO);
  });

  it("produces deduplicated candidate order for server open/turn hooks", () => {
    expect(
      getSessionAccountCandidateIds({
        kind: "antigravity",
        metadata: {
          [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
          [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_INFO,
          [LAST_TURN_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
          [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
        },
      }),
    ).toEqual([ACC_OLMO, ACC_INFO, ACC_IOLMO]);

    expect(
      resolveSessionAccountIdFromMetadata({
        kind: "antigravity",
        metadata: { [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO },
      }),
    ).toBe(ACC_IOLMO);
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
