import type { JSX } from "react";
import { ActivityIndicator, View, type ViewProps } from "react-native";
import { Text } from "./text";
import { usePalette } from "./theme";
import { spacing } from "./tokens";

export const WaitingRow = ({
  children,
  style,
  ...props
}: Readonly<ViewProps & { children: string }>): JSX.Element => {
  const palette = usePalette();

  return (
    <View
      {...props}
      accessibilityRole="progressbar"
      style={[{ flexDirection: "row", alignItems: "center", gap: spacing.md }, style]}
    >
      <ActivityIndicator color={palette.text} />
      <Text variant="body" tone="primary" style={{ flexShrink: 1 }}>
        {children}
      </Text>
    </View>
  );
};
