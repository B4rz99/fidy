import type { Category, Currency } from "@fidy/server/client";
import { Option, Struct } from "effect";
import type { JSX, ReactNode } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { type Day, emptyDraft } from "@/features/quick-record/contract";
import { DetailPopup, DraftAmount, Keypad } from "@/features/quick-record/feature";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { Control } from "@/ui/control";
import { TickIcon } from "@/ui/icon";
import { Pill } from "@/ui/pill";
import { Popup } from "@/ui/popup";
import { SearchField } from "@/ui/search-field";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, largestFontScale, spacing } from "@/ui/tokens";
import type { FactChanges, ReviewFact, ReviewFacts } from "./contract";
import { currenciesMatching, suggestedCurrencies } from "./currencies";
import { currencyWhileTyping } from "./facts";
import { directionLabels, factLabels, typedAmount } from "./presentation";

const Pills = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>{children}</View>
);

type FactPopupProps = Readonly<{
  fact: ReviewFact;
  facts: ReviewFacts;
  categories: ReadonlyArray<Category>;
  categoriesFailed: boolean;
  today: Day;
  covered: boolean;
  currencySearch: string;
  onSearchCurrency: (text: string) => void;
  onEdit: (changes: FactChanges) => void;
  onClose: () => void;
}>;

const AmountBody = ({ facts, onEdit }: Pick<FactPopupProps, "facts" | "onEdit">): JSX.Element => {
  const { amount } = facts;
  const currency = currencyWhileTyping(facts);

  return (
    <View style={{ gap: spacing.md }}>
      <DraftAmount shown={typedAmount(facts)} isEmpty={amount === ""} />
      <Keypad
        amount={amount}
        currency={currency}
        announced={(typed) => typedAmount({ ...facts, amount: typed })}
        onType={(typed) => onEdit({ amount: typed })}
      />
    </View>
  );
};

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
  search,
  currency,
  choose,
}: Pick<ReviewFacts, "currency"> &
  Readonly<{ search: string; choose: (code: Currency) => () => void }>): JSX.Element => {
  const { border } = usePalette();
  const found = currenciesMatching(search);

  return found.length === 0 ? (
    <AnnouncedOnIos message={noMatch}>
      <Text variant="body" tone="secondary" accessibilityLiveRegion="polite">
        {noMatch}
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
          selected={Option.contains(currency, code)}
          onPress={choose(code)}
        />
      ))}
    </ScrollView>
  );
};

const CurrencyBody = ({
  facts: { currency },
  currencySearch: search,
  onSearchCurrency,
  onEdit,
  onClose,
}: FactPopupProps): JSX.Element => {
  const { chart } = usePalette();

  const choose = (code: Currency) => (): void => {
    onEdit({ currency: Option.some(code) });
    onClose();
  };

  return (
    <View style={{ gap: spacing.md }}>
      {search === "" ? (
        <Pills>
          {suggestedCurrencies(currency).map((code) => (
            <Pill
              key={code}
              text={code}
              fill={chart.peach}
              selected={Option.contains(currency, code)}
              onPress={choose(code)}
            />
          ))}
        </Pills>
      ) : null}
      <View style={{ flexDirection: "row" }}>
        <SearchField
          testID="search-currency"
          label="Buscar otra moneda"
          placeholder="Buscar otra moneda"
          text={search}
          wantsFocus={false}
          mark={null}
          onSearch={onSearchCurrency}
          onClear={() => onSearchCurrency("")}
          onFocusChange={() => {}}
        />
      </View>
      <CurrencyList {...{ search, currency, choose }} />
    </View>
  );
};

const DirectionBody = ({
  facts: { direction },
  onEdit,
  onClose,
}: Pick<FactPopupProps, "facts" | "onEdit" | "onClose">): JSX.Element => {
  const { chart } = usePalette();

  return (
    <Pills>
      {(["outflow", "inflow"] as const).map((choice) => (
        <Pill
          key={choice}
          text={directionLabels[choice]}
          fill={chart.peach}
          selected={Option.contains(direction, choice)}
          onPress={() => {
            onEdit({ direction: Option.some(choice) });
            onClose();
          }}
        />
      ))}
    </Pills>
  );
};

const ownBodies = { amount: AmountBody, currency: CurrencyBody, direction: DirectionBody } as const;

export const FactPopup = (props: FactPopupProps): JSX.Element => {
  const { fact, facts, covered, onEdit, onClose } = props;

  if (fact === "day" || fact === "category" || fact === "counterparty") {
    return (
      <DetailPopup
        {...Struct.pick(props, ["categories", "categoriesFailed", "today", "covered", "onClose"])}
        detail={fact}
        draft={{ ...emptyDraft, ...Struct.pick(facts, ["day", "category", "counterparty"]) }}
        offersAutomatic
        onEdit={(changes) => onEdit(Struct.pick(changes, ["day", "category", "counterparty"]))}
      />
    );
  }

  const Body = ownBodies[fact];

  return (
    <Popup title={factLabels[fact]} covered={covered} onDone={onClose} onClose={onClose}>
      <Body {...props} />
    </Popup>
  );
};
