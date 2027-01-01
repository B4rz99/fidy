import type { JSX } from "react";
import { Control } from "./control";
import { ArrowRightIcon } from "./icon";
import { Text } from "./text";
import { usePalette } from "./theme";
import { control, spacing } from "./tokens";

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
