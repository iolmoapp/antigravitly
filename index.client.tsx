import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AccountSwitcherComposerItem } from "./client/composer";
import { registerAntigravitlyHost } from "./client/host-registry";
import { installHostUsagePatch } from "./client/host-usage-patch";
import { ANTIGRAVITLY_ICON } from "./client/icon";
import { AntigravitlySettings } from "./client/settings";
import {
  ANTIGRAVITLY_SCREEN_ID,
  AntigravitlyScreen,
  AntigravitlySidebarItem,
} from "./client/sidebar";

export default function contribute(client: PluginClientContext) {
  const removeHostRegistry = registerAntigravitlyHost(client);
  const removeHostUsagePatch = installHostUsagePatch(client);

  const removeScreen = client.addScreen({
    id: ANTIGRAVITLY_SCREEN_ID,
    title: "Antigravitly",
    Component: AntigravitlyScreen,
  });

  const removeSidebar = client.addSidebarHeaderItem({
    id: ANTIGRAVITLY_SCREEN_ID,
    title: "Antigravitly",
    Component: AntigravitlySidebarItem,
  });

  const removeSettings = client.addSettingsScreen({
    id: ANTIGRAVITLY_SCREEN_ID,
    title: "Antigravitly",
    icon: ANTIGRAVITLY_ICON,
    Component: AntigravitlySettings,
  });

  const removeComposer = client.addComposerItem({
    id: "account-switcher",
    Component: AccountSwitcherComposerItem,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-antigravitly-settings",
    title: "Antigravitly: Accounts, Quota & Harnesses",
    icon: ANTIGRAVITLY_ICON,
    context: "global",
    keywords: [
      "antigravitly",
      "antigravity",
      "gemini",
      "gemini web",
      "quota",
      "usage",
      "gem",
      "agy",
      "codex",
      "pi",
      "opencode",
    ],
    onSelect: ({ openScreen }) => {
      openScreen({ screenId: ANTIGRAVITLY_SCREEN_ID });
    },
  });

  return () => {
    removeCommand();
    removeComposer();
    removeSettings();
    removeSidebar();
    removeScreen();
    removeHostUsagePatch();
    removeHostRegistry();
  };
}
