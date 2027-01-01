import type { JSX } from "react";
import { Control } from "@/ui/control";
import { ArrowRightIcon } from "@/ui/icon";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, spacing } from "@/ui/tokens";

const smallIcon = 20;

export const OpenRow = ({
  testID,
  label,
  onPress,
}: Readonly<{ testID: string; label: string; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      testID={testID}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: control.minimumHeight + spacing.xs,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: spacing.sm,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <Text variant="label" tone="primary" style={{ flexShrink: 1 }}>
        {label}
      </Text>
      <ArrowRightIcon size={smallIcon} color={palette.text} />
    </Control>
  );
};
