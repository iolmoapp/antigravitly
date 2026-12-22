import type {
  PluginIconProps,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { AntigravitlySettings } from "./settings";

export const ANTIGRAVITLY_SCREEN_ID = "antigravitly";

/**
 * Renders Paseo's native Antigravity provider logo in the sidebar header, settings,
 * and Command Center, falling back cleanly to a Lucide icon on older app builds.
 */
export function AntigravityLogoIcon({ size = 16, color }: PluginIconProps) {
  if (typeof ProviderIcon === "function") {
    return <ProviderIcon provider="antigravity" size={size} color={color} />;
  }
  return <Icon name="Sparkles" size={size} color={color} />;
}

export function AntigravitlySidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={AntigravityLogoIcon}
      label="Antigravitly"
      active={currentScreen?.screenId === ANTIGRAVITLY_SCREEN_ID}
      onPress={() => openScreen({ screenId: ANTIGRAVITLY_SCREEN_ID })}
    />
  );
}

export function AntigravitlyScreen(props: PluginScreenProps) {
  const { theme, layout } = props;
  const padding = layout.compact ? 14 : 24;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 920 }}>
        <AntigravitlySettings {...props} />
      </View>
    </ScrollView>
  );
}
