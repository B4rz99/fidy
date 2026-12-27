import type { JSX } from "react";
import { AnnouncedOnIos } from "./announced-on-ios";
import { Control } from "./control";
import { Text } from "./text";
import { usePalette } from "./theme";
import { control, rounded, spacing } from "./tokens";

const advice = "Revisa tu conexión e inténtalo de nuevo.";

export const Retry = ({
  title,
  onRetry,
}: Readonly<{ title: string; onRetry: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <AnnouncedOnIos
      message={`${title} ${advice}`}
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={{
        gap: spacing.md,
        padding: spacing.md,
        alignItems: "flex-start",
        borderRadius: rounded.control,
        backgroundColor: palette.errorSubtle,
      }}
    >
      <Text variant="label" tone="primary" style={{ color: palette.errorForeground }}>
        {title}
      </Text>
      <Text variant="body" tone="primary">
        {advice}
      </Text>
      <Control
        onPress={onRetry}
        accessibilityRole="button"
        style={({ pressed }) => ({
          minHeight: control.minimumHeight,
          paddingHorizontal: spacing.lg,
          justifyContent: "center",
          borderRadius: rounded.control,
          borderWidth: 1,
          borderColor: pressed ? palette.primaryPressedBorder : palette.primaryBorder,
          backgroundColor: pressed ? palette.primaryPressed : palette.primary,
        })}
      >
        <Text variant="label" tone="primary" style={{ color: palette.onPrimary }}>
          Reintentar
        </Text>
      </Control>
    </AnnouncedOnIos>
  );
};
