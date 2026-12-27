import type { JSX } from "react";
import { View, useWindowDimensions } from "react-native";
import { Control } from "@/ui/control";
import { ArrowRightIcon } from "@/ui/icon";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, fontFamily, largestFontScale, rounded, spacing } from "@/ui/tokens";
import { waitingTitle } from "./presentation";

const countSize = 20;

const arrowSize = 24;

export const WaitingNotice = ({
  count,
  onPress,
}: Readonly<{ count: number; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();
  const title = waitingTitle(count);
  const { fontScale } = useWindowDimensions();

  return (
    <Control
      testID="open-reviews"
      accessibilityRole="button"
      accessibilityLabel={`${count} ${title.toLocaleLowerCase("es-CO")}`}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm + spacing.xs,
        minHeight: control.recordRowHeight,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.sm,
        borderRadius: rounded.card,
        backgroundColor: pressed ? palette.secondaryPressed : palette.surface,
      })}
    >
      <View
        style={{
          minWidth: countSize * Math.min(fontScale, largestFontScale.caption),
          alignItems: "center",
          paddingHorizontal: spacing.xs,
          borderRadius: rounded.full,
          backgroundColor: palette.primary,
        }}
      >
        <Text
          variant="caption"
          tone="primary"
          style={{
            fontFamily: fontFamily.semibold,
            lineHeight: countSize,
            color: palette.onPrimary,
          }}
        >
          {count}
        </Text>
      </View>
      <Text variant="label" tone="primary" style={{ flex: 1 }}>
        {title}
      </Text>
      <ArrowRightIcon size={arrowSize} color={palette.text} />
    </Control>
  );
};
