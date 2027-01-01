import type { JSX } from "react";
import { Control } from "@/ui/control";
import { CountBadge } from "@/ui/count-badge";
import { ArrowRightIcon } from "@/ui/icon";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, rounded, spacing } from "@/ui/tokens";
import { waitingTitle } from "./presentation";

const arrowSize = 24;

export const WaitingNotice = ({
  count,
  onPress,
}: Readonly<{ count: number; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();
  const title = waitingTitle(count);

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
      <CountBadge count={count} />
      <Text variant="label" tone="primary" style={{ flex: 1 }}>
        {title}
      </Text>
      <ArrowRightIcon size={arrowSize} color={palette.text} />
    </Control>
  );
};
