import type { JSX, ReactNode } from "react";
import { View } from "react-native";
import { categoryEmoji } from "@/ui/category-tone";
import { Amount, Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { fontFamily, rounded, spacing } from "@/ui/tokens";
import type { Figure, GroupView } from "./contract";
import { balanceWord } from "./presentation";

const nearFill = "#E3B93C";

const overFill = "#E0736A";

const badgePadding = 7;

const Rate = ({ figure: { rate, standing } }: Readonly<{ figure: Figure }>): JSX.Element => {
  const palette = usePalette();

  return standing === "within" ? (
    <></>
  ) : (
    <Amount
      variant="caption"
      tone="primary"
      style={{
        overflow: "hidden",
        paddingHorizontal: badgePadding,
        borderRadius: rounded.label,
        backgroundColor: standing === "over" ? palette.error : palette.warning,
        color: palette.onPastel,
        fontFamily: fontFamily.semibold,
      }}
    >
      {`${rate} %`}
    </Amount>
  );
};

const Pair = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View
    style={{
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      justifyContent: "space-between",
      columnGap: spacing.sm,
    }}
  >
    {children}
  </View>
);

export const Balance = ({
  name,
  variant,
  figure,
}: Readonly<{
  name: string;
  variant: "label" | "sectionTitle";
  figure: Figure;
}>): JSX.Element => {
  const { errorForeground } = usePalette();
  const color = figure.standing === "over" ? { color: errorForeground } : null;

  return (
    <>
      <Pair>
        <View
          style={{
            flexShrink: 1,
            flexDirection: "row",
            alignItems: "center",
            columnGap: spacing.sm,
          }}
        >
          <Text variant={variant} tone="primary" style={{ flexShrink: 1 }}>
            {name}
          </Text>
          <Rate figure={figure} />
        </View>
        <Amount variant={variant} tone="primary" style={color}>
          {figure.left}
        </Amount>
      </Pair>
      <Pair>
        <Amount variant="caption" tone="secondary">
          {figure.spent}
        </Amount>
        <Text variant="caption" tone="secondary" style={color}>
          {balanceWord(figure)}
        </Text>
      </Pair>
    </>
  );
};

const wholePercent = 100;

export const Meter = ({
  figure: { rate, standing },
  height,
}: Readonly<{ figure: Figure; height: number }>): JSX.Element => {
  const palette = usePalette();
  const fill = { within: palette.primary, near: nearFill, over: overFill }[standing];

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={`${rate} % gastado`}
      style={{
        alignSelf: "stretch",
        height,
        borderRadius: height / 2,
        overflow: "hidden",
        backgroundColor: palette.secondaryPressed,
      }}
    >
      <View style={{ height, width: `${Math.min(wholePercent, rate)}%`, backgroundColor: fill }} />
    </View>
  );
};

const partsHeight = 28;

const partsGap = 2;

const narrowestWithEmoji = 8;

const emojiSize = { fontSize: 14, lineHeight: 20 } as const;

export const CategoryParts = ({ budgets }: Pick<GroupView, "budgets">): JSX.Element => {
  const palette = usePalette();

  return (
    <View
      style={{
        flexDirection: "row",
        gap: partsGap,
        height: partsHeight,
        borderRadius: rounded.label,
        overflow: "hidden",
        backgroundColor: palette.secondaryPressed,
      }}
    >
      {budgets.map(({ category, tone, share }) =>
        share > 0 ? (
          <View
            key={category.id}
            style={{
              width: `${share}%`,
              flexShrink: 1,
              alignItems: "center",
              justifyContent: "center",
              overflow: "hidden",
              backgroundColor: palette.chart[tone],
            }}
          >
            {share >= narrowestWithEmoji ? (
              <Text variant="body" tone="primary" maxFontSizeMultiplier={1} style={emojiSize}>
                {categoryEmoji(category.id)}
              </Text>
            ) : null}
          </View>
        ) : null
      )}
    </View>
  );
};
