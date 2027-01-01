import type { JSX } from "react";
import { View } from "react-native";
import { Control } from "@/ui/control";
import { CountBadge } from "@/ui/count-badge";
import { decorative } from "@/ui/decorative";
import { ArrowRightIcon, BellIcon } from "@/ui/icon";
import { useStacked } from "@/ui/stacked";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { rounded, spacing } from "@/ui/tokens";

const rowHeight = 64;

const rowGap = 12;

const tileSize = 40;

const bellSize = 20;

const arrowSize = 20;

const stackedLines = 3;

export const NoticesRow = ({
  latest,
  unseen,
  onOpen,
}: Readonly<{ latest: string; unseen: number; onOpen: () => void }>): JSX.Element => {
  const palette = usePalette();
  const stacked = useStacked();

  return (
    <Control
      testID="open-notices"
      accessibilityRole="button"
      accessibilityLabel={unseen > 0 ? `Avisos, ${unseen} sin leer` : "Avisos"}
      onPress={onOpen}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: rowGap,
        minHeight: rowHeight,
        paddingHorizontal: spacing.md,
        paddingVertical: rowGap,
        borderRadius: rounded.card,
        backgroundColor: pressed ? palette.secondaryPressed : palette.surface,
      })}
    >
      <View
        {...decorative}
        style={{
          width: tileSize,
          height: tileSize,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: rounded.control,
          backgroundColor: palette.secondaryPressed,
        }}
      >
        <BellIcon size={bellSize} color={palette.text} />
      </View>
      <View style={{ flex: 1 }}>
        <Text variant="label" tone="primary">
          Avisos
        </Text>
        <Text variant="caption" tone="secondary" numberOfLines={stacked ? stackedLines : 1}>
          {latest}
        </Text>
      </View>
      {unseen > 0 ? (
        <CountBadge count={unseen} />
      ) : (
        <ArrowRightIcon size={arrowSize} color={palette.text} />
      )}
    </Control>
  );
};
