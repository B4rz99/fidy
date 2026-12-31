import type { CategoryId } from "@fidy/server/client";
import type { JSX } from "react";
import { View } from "react-native";
import { type ChartTone, categoryEmoji, categoryTone } from "./category-tone";
import { decorative } from "./decorative";
import { Text } from "./text";
import { usePalette } from "./theme";
import { rounded } from "./tokens";

const tileSize = 40;

export const EmojiTile = ({
  emoji,
  tone,
}: Readonly<{ emoji: string; tone: ChartTone }>): JSX.Element => (
  <View
    {...decorative}
    style={{
      width: tileSize,
      height: tileSize,
      borderRadius: rounded.control,
      backgroundColor: usePalette().chart[tone],
      alignItems: "center",
      justifyContent: "center",
    }}
  >
    <Text variant="body" tone="primary" maxFontSizeMultiplier={1}>
      {emoji}
    </Text>
  </View>
);

export const CategoryTile = ({ category }: Readonly<{ category: CategoryId }>): JSX.Element => (
  <EmojiTile emoji={categoryEmoji(category)} tone={categoryTone(category)} />
);
