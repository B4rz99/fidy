import type { Category, CategoryId } from "@fidy/server/client";
import { Option } from "effect";
import type { JSX } from "react";
import { View } from "react-native";
import { type ChartTone, categoryTone } from "@/ui/category-tone";
import { Pill } from "@/ui/pill";
import { usePalette } from "@/ui/theme";
import { spacing } from "@/ui/tokens";
import { categoryText } from "./presentation";

export const CategoryPills = ({
  none,
  chosen,
  categories,
  onChoose,
}: Readonly<{
  none: Option.Option<Readonly<{ text: string; tone: ChartTone }>>;
  chosen: Option.Option<CategoryId>;
  categories: ReadonlyArray<Category>;
  onChoose: (category: Option.Option<CategoryId>) => void;
}>): JSX.Element => {
  const { chart } = usePalette();

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
      {Option.match(none, {
        onNone: () => null,
        onSome: ({ text, tone }) => (
          <Pill
            text={text}
            fill={chart[tone]}
            selected={Option.isNone(chosen)}
            onPress={() => onChoose(Option.none())}
          />
        ),
      })}
      {categories.map(({ id }) => (
        <Pill
          key={id}
          text={categoryText({ chosen: Option.some(id), categories })}
          fill={chart[categoryTone(id)]}
          selected={Option.contains(chosen, id)}
          onPress={() => onChoose(Option.some(id))}
        />
      ))}
    </View>
  );
};
