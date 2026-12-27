import type { JSX } from "react";
import { Control } from "./control";
import { Text } from "./text";
import { usePalette } from "./theme";
import { control, rounded, spacing } from "./tokens";

const pillText = { fontSize: 14, lineHeight: 20 } as const;

export const Pill = ({
  text,
  fill,
  selected,
  onPress,
}: Readonly<{
  text: string;
  fill: string;
  selected: boolean;
  onPress: () => void;
}>): JSX.Element => {
  const palette = usePalette();

  const restingFill = (pressed: boolean): string =>
    pressed ? palette.secondaryPressed : palette.canvas;

  return (
    <Control
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: control.minimumHeight,
        justifyContent: "center",
        paddingHorizontal: spacing.sm + spacing.xs,
        borderRadius: rounded.full,
        borderWidth: 1,
        borderColor: selected ? palette.text : palette.border,
        backgroundColor: selected ? fill : restingFill(pressed),
      })}
    >
      <Text
        variant="body"
        tone="primary"
        style={[pillText, selected ? { color: palette.onPastel } : null]}
      >
        {text}
      </Text>
    </Control>
  );
};
