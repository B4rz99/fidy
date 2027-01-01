import type { JSX } from "react";
import { View, useWindowDimensions } from "react-native";
import { Text } from "./text";
import { usePalette } from "./theme";
import { fontFamily, largestFontScale, rounded, spacing } from "./tokens";

const countSize = 20;

export const CountBadge = ({ count }: Readonly<{ count: number }>): JSX.Element => {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();

  return (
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
        style={{ fontFamily: fontFamily.semibold, lineHeight: countSize, color: palette.onPrimary }}
      >
        {count}
      </Text>
    </View>
  );
};
