import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearHostUsageMetaForTest,
  getHostUsageMetaSnapshot,
  installHostUsageJsxPatch,
  installHostUsagePatch,
  setHostUsageMeta,
} from "../client/host-usage-patch";
import { createAntigravityManager } from "../server/antigravity";
import { createSettingsStore } from "../server/settings";
import { agyHostUsageMetaRpc } from "../shared/contracts";
import {
  extractEmailOnlyLabel,
  findHostAgyUsagePropMatch,
  findSidebarUsageRemountChildIndex,
  isSafeUsageWrapperTarget,
  isSidebarUsageItemButtonProps,
  patchHostAgyUsageProps,
  patchSidebarUsageItemProps,
  propsHaveUnlabeledHostAgy,
  SIDEBAR_USAGE_ENTRY_STATE,
} from "../shared/host-usage";

afterEach(() => {
  clearHostUsageMetaForTest();
  vi.useRealTimers();
});

describe("Host Antigravity usage card email labeling & Antigravitly ordering", () => {
  it("normalizes email-only labels and strips wrapped label (email) strings", () => {
    expect(extractEmailOnlyLabel("iolmoapp (iolmoapp@gmail.com)")).toBe("iolmoapp@gmail.com");
    expect(extractEmailOnlyLabel("Info.Adsvantedge@gmail.com")).toBe("info.adsvantedge@gmail.com");
    expect(extractEmailOnlyLabel("  ")).toBe("");
  });

  it("injects email-only host label across top, view, nested, array, flat, and fallback card props", () => {
    const email = "iolmoapp@gmail.com";
    const hostNative = {
      id: "antigravity:d7ad856b4f46",
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      account: {},
      report: { status: "available", windows: [] },
    };

    // 1. Top-level native UsageReportEntry
    expect(findHostAgyUsagePropMatch(hostNative)).toEqual({ kind: "top" });
    expect(propsHaveUnlabeledHostAgy(hostNative)).toBe(true);
    const patchedTop = patchHostAgyUsageProps(hostNative, email);
    expect((patchedTop.account as { label?: string }).label).toBe(email);
    expect(propsHaveUnlabeledHostAgy(patchedTop)).toBe(false);

    // 2. Nested UsageCard / UsageCardBody `entry` prop
    const cardProps = {
      serverId: "srv_1",
      entry: hostNative,
      showsFreshnessInline: true,
    };
    expect(findHostAgyUsagePropMatch(cardProps)).toEqual({ kind: "nested", key: "entry" });
    const patchedCard = patchHostAgyUsageProps(cardProps, email);
    expect((patchedCard.entry as { account?: { label?: string } }).account?.label).toBe(email);

    // 3. Flat destructured props
    const flatProps = {
      reportId: "antigravity:d7ad856b4f46",
      sourceLabel: "Antigravity",
      accountLabel: null,
    };
    expect(findHostAgyUsagePropMatch(flatProps)).toEqual({ kind: "flat" });
    expect(patchHostAgyUsageProps(flatProps, email).accountLabel).toBe(email);

    // 4. Flat fallback card report (e.g. Context Window popover FallbackUsageCard)
    const fallbackCardProps = {
      report: {
        id: "antigravity:d7ad856b4f46",
        sourceId: "antigravity",
        sourceLabel: "Antigravity",
        provider: "antigravity",
        accountLabel: null,
        status: "available",
        windows: [{ id: "gemini-5h", label: "Gemini · 5h", usedPct: 0 }],
      },
      refreshable: true,
    };
    expect(findHostAgyUsagePropMatch(fallbackCardProps)).toEqual({
      kind: "nested",
      key: "report",
    });
    expect(propsHaveUnlabeledHostAgy(fallbackCardProps)).toBe(true);
    const patchedFallback = patchHostAgyUsageProps(fallbackCardProps, email);
    expect((patchedFallback.report as { accountLabel?: string }).accountLabel).toBe(email);
  });

  it("orders Antigravity cards first then Gemini cards in exact Antigravitly order while keeping unrelated providers", () => {
    const accountOrder = [
      "info.adsvantedge@gmail.com",
      "iolmoapp@gmail.com",
      "olmopallaroni@gmail.com",
    ];
    const claude = {
      id: "claude:1",
      sourceId: "claude",
      sourceLabel: "Claude",
      account: { label: "dev@anthropic.test" },
      report: { status: "available", windows: [] },
    };
    const hostAgy = {
      id: "antigravity:host",
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      account: {},
      report: { status: "available", windows: [] },
    };
    const agyInfo = {
      id: "antigravitly-agy-accounts:info",
      sourceId: "antigravitly-agy-accounts",
      sourceLabel: "Antigravity",
      account: { label: "info.adsvantedge (info.adsvantedge@gmail.com)" },
      report: { status: "available", windows: [] },
    };
    const agyOlmo = {
      id: "antigravitly-agy-accounts:olmo",
      sourceId: "antigravitly-agy-accounts",
      sourceLabel: "Antigravity",
      account: { label: "olmopallaroni@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const gemOlmo = {
      id: "antigravitly-gemini-web:olmo",
      sourceId: "antigravitly-gemini-web",
      sourceLabel: "Gemini",
      account: { label: "olmopallaroni@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const gemIolmo = {
      id: "antigravitly-gemini-web:iolmo",
      sourceId: "antigravitly-gemini-web",
      sourceLabel: "Gemini",
      account: { label: "iolmoapp@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const gemInfo = {
      id: "antigravitly-gemini-web:info",
      sourceId: "antigravitly-gemini-web",
      sourceLabel: "Gemini",
      account: { label: "info.adsvantedge@gmail.com" },
      report: { status: "available", windows: [] },
    };

    const viewProps = {
      serverId: "srv_1",
      view: {
        kind: "ready",
        reports: [hostAgy, gemOlmo, agyOlmo, claude, gemInfo, agyInfo, gemIolmo],
      },
    };
    const patched = patchHostAgyUsageProps(viewProps, "iolmoapp@gmail.com", accountOrder);
    const out = (
      patched.view as { reports: Array<{ sourceId: string; account?: { label?: string } }> }
    ).reports;
    expect(out.map((r) => `${r.sourceId}:${r.account?.label}`)).toEqual([
      "antigravitly-agy-accounts:info.adsvantedge@gmail.com",
      "antigravity:iolmoapp@gmail.com",
      "antigravitly-agy-accounts:olmopallaroni@gmail.com",
      "antigravitly-gemini-web:info.adsvantedge@gmail.com",
      "antigravitly-gemini-web:iolmoapp@gmail.com",
      "antigravitly-gemini-web:olmopallaroni@gmail.com",
      "claude:dev@anthropic.test",
    ]);

    // Idempotent second pass preserves exact referential identity.
    expect(patchHostAgyUsageProps(patched, "iolmoapp@gmail.com", accountOrder)).toBe(patched);
  });

  it("chains cleanly with sibling jsx-runtime patches and preserves newer wrappers on cleanup", () => {
    const baseJsx = vi.fn((type: unknown, props: Record<string, unknown>, key?: unknown) => ({
      type,
      props,
      key,
    }));
    const baseJsxs = vi.fn((type: unknown, props: Record<string, unknown>, key?: unknown) => ({
      type,
      props,
      key,
    }));
    const fakeRuntime: {
      jsx: (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;
      jsxs: (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;
    } = { jsx: baseJsx, jsxs: baseJsxs };

    // Simulate a sibling plugin (e.g. Forkly) installed BEFORE Antigravitly.
    const siblingWrappedJsx = vi.fn((type: unknown, props: Record<string, unknown>, key?: unknown) => {
      // Sibling must NOT see raw unlabeled UsageCard props on our wrapper element.
      if (typeof type === "function" && "entry" in props) {
        throw new Error("Sibling plugin double-wrapped AntigravitlyHostUsageWrapper");
      }
      return baseJsx(type, props, key);
    });
    fakeRuntime.jsx = siblingWrappedJsx;

    const cleanup = installHostUsageJsxPatch(
      { getServerId: () => "srv_1", requestRefresh: () => {} },
      fakeRuntime,
    );
    expect(cleanup).not.toBeNull();

    const DummyUsageCard = () => null;
    const unlabeledCardProps = {
      serverId: "srv_1",
      entry: {
        id: "antigravity:host",
        sourceId: "antigravity",
        sourceLabel: "Antigravity",
        account: {},
        report: { status: "available", windows: [] },
      },
    };
    const wrappedEl = fakeRuntime.jsx(DummyUsageCard, unlabeledCardProps, "card-key") as {
      type: unknown;
      props: Record<string, unknown>;
      key: unknown;
    };
    expect(wrappedEl.type).not.toBe(DummyUsageCard);
    expect(wrappedEl.key).toBe("card-key");
    expect("__antigravitlyProps" in wrappedEl.props).toBe(true);
    expect("entry" in wrappedEl.props).toBe(false);

    // Simulate another plugin patching ON TOP of Antigravitly before Antigravitly unloads.
    const prevAntigravitlyJsx = fakeRuntime.jsx;
    const newerRef = (type: unknown, props: Record<string, unknown>, key?: unknown) =>
      prevAntigravitlyJsx(type, props, key);
    fakeRuntime.jsx = newerRef;

    cleanup!();
    // Must NOT overwrite newerRef; pass-through remains intact.
    expect(fakeRuntime.jsx).toBe(newerRef);
    const passthrough = fakeRuntime.jsx(DummyUsageCard, { plain: true }, "k2") as {
      type: unknown;
      props: Record<string, unknown>;
    };
    expect(passthrough.type).toBe(DummyUsageCard);
  });

  it("retries lightweight agy.host-usage-meta RPC on boot failure or null email until resolved", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const mockClient = {
      rpc: vi.fn(async (rpc: unknown) => {
        expect(rpc).toBe(agyHostUsageMetaRpc);
        calls += 1;
        if (calls === 1) throw new Error("relay not ready");
        if (calls === 2) return { hostAgyEmail: null, accountOrder: ["info.adsvantedge@gmail.com"] };
        return {
          hostAgyEmail: "iolmoapp@gmail.com",
          accountOrder: [
            "info.adsvantedge@gmail.com",
            "iolmoapp@gmail.com",
            "olmopallaroni@gmail.com",
          ],
        };
      }),
      paseo: {
        hosts: {
          list: vi.fn(async () => ({ self: { serverId: "srv_mobile" } })),
        },
      },
    };

    const cleanup = installHostUsagePatch(mockClient as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(getHostUsageMetaSnapshot("srv_mobile").hostAgyEmail).toBeNull();

    // First retry at 2s returns null email -> schedules 5s retry
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toBe(2);
    expect(getHostUsageMetaSnapshot("srv_mobile").hostAgyEmail).toBeNull();

    // Second retry at 5s succeeds -> populates email & order and stops retrying
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(3);
    expect(getHostUsageMetaSnapshot("srv_mobile")).toEqual({
      hostAgyEmail: "iolmoapp@gmail.com",
      accountOrder: [
        "info.adsvantedge@gmail.com",
        "iolmoapp@gmail.com",
        "olmopallaroni@gmail.com",
      ],
    });
    // Nested components without serverId resolve the same fallback snapshot cleanly.
    expect(getHostUsageMetaSnapshot(undefined).hostAgyEmail).toBe("iolmoapp@gmail.com");

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(3);
    cleanup();
  });

  it("never wraps native ScrollView, FlatList, DraggableList, forwardRef, or ref-bearing elements inside Gesture Handler", () => {
    const hostAgy = {
      id: "antigravity:host",
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      account: {},
      report: { status: "available", windows: [] },
    };
    const agyExtra = {
      id: "antigravitly-agy-accounts:info",
      sourceId: "antigravitly-agy-accounts",
      sourceLabel: "Antigravity",
      account: { label: "info.adsvantedge@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const reports = [hostAgy, agyExtra];

    // 1. DraggableList / FlatList / VirtualizedList `data` and CellRenderer `item` are ignored.
    expect(findHostAgyUsagePropMatch({ data: reports, testID: "usage-list" })).toBeNull();
    expect(findHostAgyUsagePropMatch({ item: hostAgy, index: 0 })).toBeNull();

    // 2. Class components (RN.ScrollView / RN.FlatList), forwardRef (RNGH.ScrollView / RNGH.FlatList),
    //    ref-carrying elements, and list/scroll/gesture props are never wrapped even if `reports`/`entry` exist.
    class FakeScrollView {
      static prototypeIsComponent = true;
    }
    (FakeScrollView.prototype as { isReactComponent?: object }).isReactComponent = {};
    const FakeRngScrollView = { $$typeof: Symbol.for("react.forward_ref"), render: () => null };
    const FakeMemoFn = { $$typeof: Symbol.for("react.memo"), type: () => null };
    const FakeMemoForwardRef = { $$typeof: Symbol.for("react.memo"), type: FakeRngScrollView };
    const PlainUsageList = () => null;

    expect(isSafeUsageWrapperTarget(FakeScrollView, { reports })).toBe(false);
    expect(isSafeUsageWrapperTarget(FakeRngScrollView, { reports })).toBe(false);
    expect(isSafeUsageWrapperTarget(FakeMemoForwardRef, { reports })).toBe(false);
    expect(isSafeUsageWrapperTarget("RCTScrollView", { reports })).toBe(false);
    expect(isSafeUsageWrapperTarget(PlainUsageList, { reports, ref: { current: null } })).toBe(false);
    expect(isSafeUsageWrapperTarget(PlainUsageList, { reports, onScroll: () => {} })).toBe(false);
    expect(isSafeUsageWrapperTarget(PlainUsageList, { reports, renderItem: () => null })).toBe(false);
    expect(isSafeUsageWrapperTarget(PlainUsageList, { reports, collapsable: false })).toBe(false);
    expect(isSafeUsageWrapperTarget(PlainUsageList, { entry: hostAgy, onLayout: () => {} })).toBe(false);

    // Plain function and React.memo(fn) Usage components remain eligible.
    expect(isSafeUsageWrapperTarget(PlainUsageList, { serverId: "srv_1", reports })).toBe(true);
    expect(isSafeUsageWrapperTarget(FakeMemoFn, { serverId: "srv_1", entry: hostAgy })).toBe(true);

    // 3. End-to-end jsx-runtime check: RNGH createNativeWrapper(RN.ScrollView) passes through unwrapped!
    const baseJsx = vi.fn((type: unknown, props: Record<string, unknown>, key?: unknown) => ({
      type,
      props,
      key,
    }));
    const fakeRuntime = { jsx: baseJsx, jsxs: baseJsx };
    const cleanup = installHostUsageJsxPatch(
      { getServerId: () => "srv_1", requestRefresh: () => {} },
      fakeRuntime,
    );
    expect(cleanup).not.toBeNull();
    try {
      const scrollEl = fakeRuntime.jsx(FakeScrollView, {
        data: reports,
        reports,
        ref: { current: null },
        scrollEnabled: false,
      }) as { type: unknown };
      expect(scrollEl.type).toBe(FakeScrollView);

      const rnghScrollEl = fakeRuntime.jsx(FakeRngScrollView, {
        data: reports,
        reports,
        renderItem: () => null,
      }) as { type: unknown };
      expect(rnghScrollEl.type).toBe(FakeRngScrollView);

      // While Paseo's UsageList (plain function receiving `reports`) still wraps cleanly.
      const listEl = fakeRuntime.jsx(PlainUsageList, {
        serverId: "srv_1",
        reports,
      }) as { type: unknown };
      expect(listEl.type).not.toBe(PlainUsageList);
    } finally {
      cleanup!();
    }
  });

  it("forces Paseo sidebar UsageItemButton into entry mode (standard logo + Usage label) without wrapping the component", () => {
    const onPress = vi.fn();
    const summaryProps = {
      label: "Usage",
      errorLabel: "Refresh failed",
      typographyKey: "14:",
      onPress,
      state: {
        kind: "summary",
        complete: true,
        sources: [{ key: "antigravity:host", values: [{ valueText: "100%" }] }],
      },
    };
    const loadingProps = { ...summaryProps, state: { kind: "loading" } };
    const entryProps = { ...summaryProps, state: { kind: "entry" } };

    expect(isSidebarUsageItemButtonProps(summaryProps)).toBe(true);
    expect(isSidebarUsageItemButtonProps(loadingProps)).toBe(true);
    expect(isSidebarUsageItemButtonProps(entryProps)).toBe(true);
    expect(isSidebarUsageItemButtonProps({ label: "Usage", onPress })).toBe(false);

    const patchedSummary = patchSidebarUsageItemProps(summaryProps);
    expect(patchedSummary.state).toBe(SIDEBAR_USAGE_ENTRY_STATE);
    expect(patchedSummary.label).toBe("Usage");
    expect(patchedSummary.onPress).toBe(onPress);

    const patchedLoading = patchSidebarUsageItemProps(loadingProps);
    expect(patchedLoading.state).toBe(SIDEBAR_USAGE_ENTRY_STATE);

    // Already in entry mode -> preserves exact referential identity.
    expect(patchSidebarUsageItemProps(entryProps)).toBe(entryProps);

    // End-to-end jsx-runtime check: keeps exact UsageItemButton React.memo identity while forcing entry state.
    const baseJsx = vi.fn((type: unknown, props: Record<string, unknown>, key?: unknown) => ({
      type,
      props,
      key,
    }));
    const fakeRuntime = { jsx: baseJsx, jsxs: baseJsx };
    const cleanup = installHostUsageJsxPatch(
      { getServerId: () => "srv_1", requestRefresh: () => {} },
      fakeRuntime,
    );
    expect(cleanup).not.toBeNull();
    try {
      const UsageItemButton = { $$typeof: Symbol.for("react.memo"), type: () => null };
      const el = fakeRuntime.jsx(UsageItemButton, summaryProps, "usage-row") as {
        type: unknown;
        props: Record<string, unknown>;
        key: unknown;
      };
      expect(el.type).toBe(UsageItemButton);
      expect(el.key).toBe("usage-row");
      expect(el.props.state).toBe(SIDEBAR_USAGE_ENTRY_STATE);
      expect(el.props.label).toBe("Usage");
    } finally {
      cleanup!();
    }
  });

  it("re-keys Desktop SidebarFooter and Mobile PhoneListTopView Usage containers once per load to clear stale React Compiler caches", () => {
    const View = () => null;
    const FooterRows = () => null;
    const FooterBottom = () => null;
    const UsageSidebarItem = () => null;
    const PhonePluginsGroup = () => null;
    const SidebarSectionRule = () => null;
    const PaseoLockup = () => null;

    // 1. Desktop SidebarFooter with builtin usage row
    const desktopFooterProps = {
      testID: "sidebar-footer",
      children: [
        createElement(FooterRows, {
          visibleItems: [{ kind: "builtin", key: "usage", id: "usage", visible: true }],
          onBeforeNavigate: () => {},
        }),
        createElement(FooterBottom, {}),
      ],
    };
    expect(findSidebarUsageRemountChildIndex(desktopFooterProps)).toBe(0);

    // Desktop SidebarFooter without builtin usage (e.g. Sidebarly stripped it or user turned it off)
    const desktopWithoutUsage = {
      testID: "sidebar-footer",
      children: [
        createElement(FooterRows, {
          visibleItems: [{ kind: "plugin", key: "plugin:foo:bar", visible: true }],
        }),
        createElement(FooterBottom, {}),
      ],
    };
    expect(findSidebarUsageRemountChildIndex(desktopWithoutUsage)).toBeNull();

    // 2. Mobile PhoneListTopView with usageStrip wrapping UsageSidebarItem
    const phoneLeadingLine = createElement(
      View,
      {},
      createElement(
        View,
        {},
        createElement(View, { testID: "sidebar-phone-logo" }, createElement(PaseoLockup, {})),
      ),
    );
    const phoneUsageStrip = createElement(View, { style: { padding: 4 } }, createElement(UsageSidebarItem, {}));
    const phonePlugins = createElement(PhonePluginsGroup, { items: [], onBeforeNavigate: () => {} });
    const phoneSep = createElement(SidebarSectionRule, { testID: "sidebar-nav-separator" });
    const mobileTopProps = {
      children: [phoneLeadingLine, phoneUsageStrip, phonePlugins, phoneSep],
    };
    expect(findSidebarUsageRemountChildIndex(mobileTopProps)).toBe(1);

    // Mobile PhoneListTopView when usageStrip is null (hidden or stripped by Sidebarly)
    expect(
      findSidebarUsageRemountChildIndex({
        children: [phoneLeadingLine, null, phonePlugins, phoneSep],
      }),
    ).toBeNull();

    // End-to-end jsx-runtime check: stable key during load, fresh key after reload.
    const baseJsx = vi.fn((type: unknown, props: Record<string, unknown>, key?: unknown) => ({
      type,
      props,
      key,
    }));
    const fakeRuntime = { jsx: baseJsx, jsxs: baseJsx };

    const cleanup1 = installHostUsageJsxPatch(
      { getServerId: () => "srv_1", requestRefresh: () => {} },
      fakeRuntime,
    );
    expect(cleanup1).not.toBeNull();
    let firstDesktopKey: string | null = null;
    let firstMobileKey: string | null = null;
    try {
      const d1 = fakeRuntime.jsxs(View, desktopFooterProps) as unknown as {
        props: { children: Array<{ key: string | null }> };
      };
      const d2 = fakeRuntime.jsxs(View, desktopFooterProps) as unknown as {
        props: { children: Array<{ key: string | null }> };
      };
      firstDesktopKey = d1.props.children[0]!.key;
      expect(firstDesktopKey).toMatch(/^antigravitly-usage-entry-\d+$/);
      expect(d2.props.children[0]!.key).toBe(firstDesktopKey);

      const m1 = fakeRuntime.jsxs(View, mobileTopProps) as unknown as {
        props: { children: Array<{ key: string | null }> };
      };
      const m2 = fakeRuntime.jsxs(View, mobileTopProps) as unknown as {
        props: { children: Array<{ key: string | null }> };
      };
      firstMobileKey = m1.props.children[1]!.key;
      expect(firstMobileKey).toBe(firstDesktopKey);
      expect(m2.props.children[1]!.key).toBe(firstMobileKey);
    } finally {
      cleanup1!();
    }

    // Reloading plugin produces a fresh mountKey so a stale mounted sidebar remounts cleanly.
    const cleanup2 = installHostUsageJsxPatch(
      { getServerId: () => "srv_1", requestRefresh: () => {} },
      fakeRuntime,
    );
    expect(cleanup2).not.toBeNull();
    try {
      const d3 = fakeRuntime.jsxs(View, desktopFooterProps) as unknown as {
        props: { children: Array<{ key: string | null }> };
      };
      expect(d3.props.children[0]!.key).not.toBe(firstDesktopKey);
      expect(d3.props.children[0]!.key).toMatch(/^antigravitly-usage-entry-\d+$/);
    } finally {
      cleanup2!();
    }
  });

  it("updates per-server and fallback snapshots via setHostUsageMeta", () => {
    setHostUsageMeta("srv_a", {
      hostAgyEmail: "IolmoApp@Gmail.com",
      accountOrder: ["Info.Adsvantedge@gmail.com", "iolmoapp@gmail.com"],
    });
    expect(getHostUsageMetaSnapshot("srv_a")).toEqual({
      hostAgyEmail: "iolmoapp@gmail.com",
      accountOrder: ["info.adsvantedge@gmail.com", "iolmoapp@gmail.com"],
    });
    expect(getHostUsageMetaSnapshot()).toEqual({
      hostAgyEmail: "iolmoapp@gmail.com",
      accountOrder: ["info.adsvantedge@gmail.com", "iolmoapp@gmail.com"],
    });
  });
});

describe("System Antigravity email disk persistence & boot-timeout resilience", () => {
  it("persists verified host email, returns immediately on cold boot, falls back on transient failure, and clears on explicit sign-out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "antigravitly-sys-email-"));
    try {
      const settingsStore = createSettingsStore(dir);
      let mode: "ok" | "timeout" | "signed_out" = "ok";
      const statusCalls = vi.fn(async () => {
        if (mode === "ok") {
          return { ok: true, stdout: "Signed in as iolmoapp@gmail.com (Google OAuth).\n", stderr: "" };
        }
        if (mode === "timeout") {
          return { ok: false, stdout: "", stderr: "ETIMEDOUT" };
        }
        return { ok: true, stdout: "Not signed in.\n", stderr: "" };
      });

      // 1. First run verifies live and persists to disk.
      const mgr1 = createAntigravityManager(dir, settingsStore, {
        checkSystemLoginStatus: statusCalls,
      });
      expect(await mgr1.getSystemSignedInEmail()).toBe("iolmoapp@gmail.com");
      const persistedRaw = JSON.parse(
        await readFile(join(dir, ".antigravitly-system-agy-email.json"), "utf8"),
      ) as { email: string };
      expect(persistedRaw.email).toBe("iolmoapp@gmail.com");

      // 2. Cold boot with transient timeout still returns persisted email immediately & on forced retry.
      mode = "timeout";
      const mgr2 = createAntigravityManager(dir, settingsStore, {
        checkSystemLoginStatus: statusCalls,
      });
      expect(await mgr2.getSystemSignedInEmail()).toBe("iolmoapp@gmail.com");
      expect(await mgr2.getSystemSignedInEmail(true)).toBe("iolmoapp@gmail.com");

      // 3. Explicit sign-out clears persisted file and returns null.
      mode = "signed_out";
      expect(await mgr2.getSystemSignedInEmail(true)).toBeNull();
      await expect(readFile(join(dir, ".antigravitly-system-agy-email.json"), "utf8")).rejects.toThrow();

      // 4. Cold boot with NO persisted file and transient failure recovers quickly (not stuck 5 min).
      mode = "timeout";
      const mgr3 = createAntigravityManager(dir, settingsStore, {
        checkSystemLoginStatus: statusCalls,
      });
      expect(await mgr3.getSystemSignedInEmail()).toBeNull();
      mode = "ok";
      expect(await mgr3.getSystemSignedInEmail(true)).toBe("iolmoapp@gmail.com");

      // 5. Cold boot reads pre-existing persisted file without blocking on live CLI.
      await writeFile(
        join(dir, ".antigravitly-system-agy-email.json"),
        JSON.stringify({ email: "cached@gmail.com", updatedAt: new Date().toISOString() }),
        "utf8",
      );
      let resolveSlow!: (v: { ok: boolean; stdout: string; stderr: string }) => void;
      const slowCheck = vi.fn(
        () =>
          new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
            resolveSlow = resolve;
          }),
      );
      const mgr4 = createAntigravityManager(dir, settingsStore, {
        checkSystemLoginStatus: slowCheck,
      });
      expect(await mgr4.getSystemSignedInEmail()).toBe("cached@gmail.com");
      expect(slowCheck).toHaveBeenCalledTimes(1);
      resolveSlow({ ok: true, stdout: "Signed in as iolmoapp@gmail.com (Google OAuth).\n", stderr: "" });
      await new Promise((r) => setTimeout(r, 10));
      expect(await mgr4.getSystemSignedInEmail()).toBe("iolmoapp@gmail.com");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never leaks another host's email into host usage metadata and repairs duplicate host labels", () => {
    const order = [
      "info.adsvantedge@gmail.com",
      "iolmoapp@gmail.com",
      "olmopallaroni@gmail.com",
    ];
    setHostUsageMeta("srv_mac", { hostAgyEmail: "iolmoapp@gmail.com", accountOrder: order });
    setHostUsageMeta("srv_poco", {
      hostAgyEmail: "info.adsvantedge@gmail.com",
      accountOrder: order,
    });

    // Each serverId strictly resolves its own host email (never cross-contaminated by fallbackMeta).
    expect(getHostUsageMetaSnapshot("srv_mac").hostAgyEmail).toBe("iolmoapp@gmail.com");
    expect(getHostUsageMetaSnapshot("srv_poco").hostAgyEmail).toBe("info.adsvantedge@gmail.com");
    // Unscoped lookup with multiple hosts returns null email (never guessing a wrong host) while keeping order.
    expect(getHostUsageMetaSnapshot(undefined).hostAgyEmail).toBeNull();
    expect(getHostUsageMetaSnapshot(undefined).accountOrder).toEqual(order);

    // Even if a stale/older bundle stamped a duplicate email onto the host antigravity card,
    // orderAndPatchReportArray infers the unique remaining account email and eliminates duplicates.
    const dupView = {
      serverId: "srv_mac",
      view: {
        kind: "ready",
        reports: [
          {
            id: "antigravity:host",
            sourceId: "antigravity",
            account: { label: "info.adsvantedge@gmail.com" },
            report: { status: "available", windows: [] },
          },
          {
            id: "antigravitly-agy-accounts:info",
            sourceId: "antigravitly-agy-accounts",
            account: { label: "info.adsvantedge@gmail.com" },
            report: { status: "available", windows: [] },
          },
          {
            id: "antigravitly-agy-accounts:olmo",
            sourceId: "antigravitly-agy-accounts",
            account: { label: "olmopallaroni@gmail.com" },
            report: { status: "available", windows: [] },
          },
        ],
      },
    };
    const repaired = patchHostAgyUsageProps(dupView, "info.adsvantedge@gmail.com", order);
    const reports = (repaired.view as { reports: Array<{ account?: { label?: string } }> }).reports;
    expect(reports.map((r) => r.account?.label)).toEqual([
      "info.adsvantedge@gmail.com",
      "iolmoapp@gmail.com",
      "olmopallaroni@gmail.com",
    ]);
  });
});
