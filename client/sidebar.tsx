import type {
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { ANTIGRAVITLY_ICON } from "./icon";
import { AntigravitlySettings } from "./settings";

export const ANTIGRAVITLY_SCREEN_ID = "antigravitly";

export function AntigravitlySidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon={ANTIGRAVITLY_ICON}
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
