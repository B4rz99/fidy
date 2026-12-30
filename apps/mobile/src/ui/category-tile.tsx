import type { CategoryId } from "@fidy/server/client";
import type { JSX } from "react";
import { View } from "react-native";
import { categoryEmoji, categoryTone } from "./category-tone";
import { decorative } from "./decorative";
import { Text } from "./text";
import { usePalette } from "./theme";
import { rounded } from "./tokens";

const tileSize = 40;

export const CategoryTile = ({ category }: Readonly<{ category: CategoryId }>): JSX.Element => (
  <View
    {...decorative}
    style={{
      width: tileSize,
      height: tileSize,
      borderRadius: rounded.control,
      backgroundColor: usePalette().chart[categoryTone(category)],
      alignItems: "center",
      justifyContent: "center",
    }}
  >
    <Text variant="body" tone="primary" maxFontSizeMultiplier={1}>
      {categoryEmoji(category)}
    </Text>
  </View>
);
