import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "accent";

export function fontSizes(theme: PluginTheme) {
  return {
    sm: theme.fontSize?.sm ?? 12,
    base: theme.fontSize?.base ?? 14,
    lg: theme.fontSize?.lg ?? 16,
    xl: theme.fontSize?.xl ?? 18,
    code: theme.fontSize?.code ?? 12,
  };
}

export function cleanRpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "Request failed.");
  return raw
    .replace(/^Request failed:\s*/i, "")
    .replace(/\s+requestType=\S+\s+code=\S+$/i, "")
    .trim();
}

export function formatRelativeTime(iso: string | null): string {
  if (!iso) return "Never";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const diffSec = Math.round((ms - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  if (abs < 45) return diffSec >= 0 ? "in under a minute" : "just now";
  const mins = Math.round(abs / 60);
  if (mins < 60) return diffSec >= 0 ? `in ${mins}m` : `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return diffSec >= 0 ? `in ${hours}h` : `${hours}h ago`;
  const days = Math.round(hours / 24);
  return diffSec >= 0 ? `in ${days}d` : `${days}d ago`;
}

export function StatusBadge({
  label,
  tone = "neutral",
  theme,
}: {
  label: string;
  tone?: BadgeTone;
  theme: PluginTheme;
}) {
  const sizes = fontSizes(theme);
  const colors = theme.colors;
  const toneColor =
    tone === "success"
      ? colors.statusSuccess
      : tone === "warning"
        ? colors.statusWarning
        : tone === "danger"
          ? colors.statusDanger
          : tone === "accent"
            ? colors.accent
            : colors.foregroundMuted;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: 24,
        paddingHorizontal: 9,
        paddingVertical: 3,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: toneColor,
        backgroundColor: colors.surface1,
        flexShrink: 1,
        maxWidth: "100%",
      }}
    >
      <View
        style={{
          width: 7,
          height: 7,
          borderRadius: 999,
          backgroundColor: toneColor,
          flexShrink: 0,
        }}
      />
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{
          color: toneColor,
          fontSize: sizes.sm,
          lineHeight: sizes.sm + 4,
          fontWeight: "500",
          includeFontPadding: false,
          flexShrink: 1,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

export function ActionButton({
  label,
  icon,
  variant = "secondary",
  disabled = false,
  onPress,
  theme,
}: {
  label: string;
  icon?: string;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
  onPress: () => void;
  theme: PluginTheme;
}) {
  const sizes = fontSizes(theme);
  const colors = theme.colors;
  const isPrimary = variant === "primary";
  const isDanger = variant === "danger";

  const backgroundColor = isPrimary
    ? colors.accent
    : isDanger
      ? colors.surface1
      : colors.surface1;
  const borderColor = isPrimary
    ? colors.accent
    : isDanger
      ? colors.statusDanger
      : colors.border;
  const textColor = isPrimary
    ? colors.accentForeground
    : isDanger
      ? colors.statusDanger
      : colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        minHeight: 34,
        paddingVertical: 7,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor,
        backgroundColor,
        opacity: disabled ? 0.5 : 1,
        flexShrink: 1,
        maxWidth: "100%",
      }}
    >
      {icon ? <Icon name={icon} size={14} color={textColor} /> : null}
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        style={{
          color: textColor,
          fontSize: sizes.sm,
          lineHeight: sizes.sm + 4,
          fontWeight: "500",
          includeFontPadding: false,
          flexShrink: 1,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function CalloutBanner({
  title,
  message,
  tone = "neutral",
  theme,
  children,
}: {
  title?: string;
  message: string;
  tone?: BadgeTone;
  theme: PluginTheme;
  children?: React.ReactNode;
}) {
  const sizes = fontSizes(theme);
  const colors = theme.colors;
  const accentColor =
    tone === "success"
      ? colors.statusSuccess
      : tone === "warning"
        ? colors.statusWarning
        : tone === "danger"
          ? colors.statusDanger
          : tone === "accent"
            ? colors.accent
            : colors.border;

  return (
    <View
      accessibilityRole={tone === "danger" || tone === "warning" ? "alert" : undefined}
      style={{
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: accentColor,
        backgroundColor: colors.surface1,
        gap: 6,
      }}
    >
      {title ? (
        <Text style={{ color: colors.foreground, fontSize: sizes.base, fontWeight: "600" }}>
          {title}
        </Text>
      ) : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: sizes.sm, lineHeight: 19 }}>
        {message}
      </Text>
      {children}
    </View>
  );
}
