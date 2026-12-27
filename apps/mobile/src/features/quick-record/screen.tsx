import { type Option, Predicate } from "effect";
import type { JSX } from "react";
import { View, useWindowDimensions } from "react-native";
import { Heading, screenPadding } from "@/ui/brand-screen";
import { spacing } from "@/ui/tokens";
import type { Day, Detail, Draft, DraftChanges, QuickRecordState } from "./contract";
import { DirectionToggle, DraftForm } from "./draft-form";

export type QuickRecordScreenProps = Readonly<{
  state: QuickRecordState;
  today: Day;
  covered: boolean;
  onEdit: (changes: DraftChanges) => void;
  onRecord: () => void;
  onOpenDetail: (detail: Option.Option<Detail>) => void;
}>;

const headerFixedWidth = 2 * screenPadding + 2 * spacing.md;

const headerTextWidth = 240;

const useStackedHeader = (): boolean => {
  const { width, fontScale } = useWindowDimensions();

  return width < headerFixedWidth + headerTextWidth * fontScale;
};

const Header = ({
  direction,
  onChoose,
}: Readonly<{
  direction: Draft["direction"];
  onChoose: (direction: Draft["direction"]) => void;
}>): JSX.Element => {
  const stacked = useStackedHeader();

  return (
    <View
      style={{
        flexDirection: stacked ? "column" : "row",
        alignItems: stacked ? "stretch" : "center",
        gap: spacing.md,
      }}
    >
      <Heading title="Registrar" />
      <View style={stacked ? null : { flex: 1 }}>
        <DirectionToggle chosen={direction} onChoose={onChoose} />
      </View>
    </View>
  );
};

export const QuickRecordScreen = ({
  state: { draft, opened, progress, categories, categoriesFailed },
  onRecord,
  ...form
}: QuickRecordScreenProps): JSX.Element => (
  <DraftForm
    {...form}
    {...{ draft, opened, categories, categoriesFailed }}
    testID="quick-record"
    header={
      <Header direction={draft.direction} onChoose={(direction) => form.onEdit({ direction })} />
    }
    currency="COP"
    missingAmount={Predicate.isTagged(progress, "MissingAmount")}
    offersAutomatic
    submit={{ testID: "record", label: "Registrar", disabled: false, onPress: onRecord }}
  />
);
