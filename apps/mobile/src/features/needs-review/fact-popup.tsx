import type { Category } from "@fidy/server/client";
import { Option, Struct } from "effect";
import type { JSX, ReactNode } from "react";
import { View } from "react-native";
import { type Day, emptyDraft } from "@/features/quick-record/contract";
import { DetailPopup, DraftAmount, Keypad } from "@/features/quick-record/feature";
import { Pill } from "@/ui/pill";
import { Popup } from "@/ui/popup";
import { usePalette } from "@/ui/theme";
import { spacing } from "@/ui/tokens";
import type { FactChanges, ReviewFact, ReviewFacts } from "./contract";
import { CurrencyPicker } from "./currency-picker";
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

const CurrencyBody = ({
  facts: { currency },
  currencySearch,
  onSearchCurrency,
  onEdit,
  onClose,
}: FactPopupProps): JSX.Element => (
  <CurrencyPicker
    chosen={currency}
    unavailable={[]}
    search={currencySearch}
    onSearch={onSearchCurrency}
    onChoose={(code) => {
      onEdit({ currency: Option.some(code) });
      onClose();
    }}
  />
);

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
