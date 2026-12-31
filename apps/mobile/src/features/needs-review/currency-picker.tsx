import type { Currency } from "@fidy/server/client";
import { Option } from "effect";
import type { JSX } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { Control } from "@/ui/control";
import { TickIcon } from "@/ui/icon";
import { Pill, Pills } from "@/ui/pill";
import { SearchField } from "@/ui/search-field";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, largestFontScale, spacing } from "@/ui/tokens";
import { currenciesMatching, suggestedCurrencies } from "./currencies";

type CurrencyPickerProps = Readonly<{
  chosen: Option.Option<Currency>;
  unavailable: ReadonlyArray<Currency>;
  search: string;
  onSearch: (text: string) => void;
  onChoose: (currency: Currency) => void;
}>;

const longestList = 230;

const tickSize = 20;

const codeWidth = 44;

const CurrencyRow = ({
  code,
  name,
  selected,
  onPress,
}: Readonly<{
  code: Currency;
  name: string;
  selected: boolean;
  onPress: () => void;
}>): JSX.Element => {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const minWidth = codeWidth * Math.min(fontScale, largestFontScale.label);

  return (
    <Control
      testID={`currency-${code}`}
      accessibilityRole="button"
      accessibilityLabel={`${name}, ${code}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        minHeight: control.minimumHeight,
        borderBottomWidth: 1,
        borderColor: palette.border,
        backgroundColor: pressed ? palette.secondaryPressed : palette.surface,
      })}
    >
      <Text variant="label" tone="primary" style={{ minWidth }}>
        {code}
      </Text>
      <Text variant="body" tone="primary" style={{ flex: 1, fontSize: 14, lineHeight: 20 }}>
        {name}
      </Text>
      {selected ? <TickIcon size={tickSize} color={palette.text} /> : null}
    </Control>
  );
};

const noMatch = "Ninguna moneda coincide.";

const CurrencyList = ({
  chosen,
  unavailable,
  search,
  onChoose,
}: Omit<CurrencyPickerProps, "onSearch">): JSX.Element => {
  const { border } = usePalette();
  const matching = currenciesMatching(search);
  const found = matching.filter(({ code }) => !unavailable.includes(code));
  const [first] = matching;

  const nothing =
    first === undefined ? noMatch : `${first.code} no está disponible para este grupo.`;

  return found.length === 0 ? (
    <AnnouncedOnIos message={nothing}>
      <Text variant="body" tone="secondary" accessibilityLiveRegion="polite">
        {nothing}
      </Text>
    </AnnouncedOnIos>
  ) : (
    <ScrollView
      nestedScrollEnabled
      keyboardShouldPersistTaps="handled"
      style={{ maxHeight: longestList, borderTopWidth: 1, borderColor: border }}
    >
      {found.map(({ code, name }) => (
        <CurrencyRow
          key={code}
          {...{ code, name }}
          selected={Option.contains(chosen, code)}
          onPress={() => onChoose(code)}
        />
      ))}
    </ScrollView>
  );
};

export const SuggestedCurrencies = ({
  chosen,
  unavailable,
  onChoose,
}: Pick<CurrencyPickerProps, "chosen" | "unavailable" | "onChoose">): JSX.Element => {
  const { chart } = usePalette();

  return (
    <Pills>
      {suggestedCurrencies(chosen)
        .filter((code) => !unavailable.includes(code))
        .map((code) => (
          <Pill
            key={code}
            text={code}
            fill={chart.peach}
            selected={Option.contains(chosen, code)}
            onPress={() => onChoose(code)}
          />
        ))}
    </Pills>
  );
};

export const CurrencyPicker = ({ onSearch, ...picker }: CurrencyPickerProps): JSX.Element => {
  const { search } = picker;

  return (
    <View style={{ gap: spacing.md }}>
      {search === "" ? <SuggestedCurrencies {...picker} /> : null}
      <View style={{ flexDirection: "row" }}>
        <SearchField
          testID="search-currency"
          label="Buscar otra moneda"
          placeholder="Buscar otra moneda"
          text={search}
          wantsFocus={false}
          mark={null}
          onSearch={onSearch}
          onClear={() => onSearch("")}
          onFocusChange={() => {}}
        />
      </View>
      <CurrencyList {...picker} />
    </View>
  );
};
