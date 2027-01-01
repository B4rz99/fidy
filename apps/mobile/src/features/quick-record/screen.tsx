import { type Option, Predicate } from "effect";
import type { JSX, ReactNode } from "react";
import { View, useWindowDimensions } from "react-native";
import { Heading, screenPadding } from "@/ui/brand-screen";
import { ScreenHeader } from "@/ui/toast-host";
import { control, spacing } from "@/ui/tokens";
import type { Day, Detail, Draft, DraftChanges, QuickRecordState } from "./contract";
import { DirectionToggle, DraftForm } from "./draft-form";

export type QuickRecordScreenProps = Readonly<{
  state: QuickRecordState;
  action: ReactNode;
  today: Day;
  covered: boolean;
  onEdit: (changes: DraftChanges) => void;
  onRecord: () => void;
  onOpenDetail: (detail: Option.Option<Detail>) => void;
}>;

const headerFixedWidth = 2 * screenPadding + 2 * spacing.md + control.minimumHeight;

const headerTextWidth = 240;

const useStackedHeader = (): boolean => {
  const { width, fontScale } = useWindowDimensions();

  return width < headerFixedWidth + headerTextWidth * fontScale;
};

const Header = ({
  direction,
  action,
  onChoose,
}: Readonly<{
  action: ReactNode;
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
      <View style={stacked ? { flexDirection: "row", justifyContent: "space-between" } : null}>
        <Heading title="Registrar" />
        {stacked ? action : null}
      </View>
      <View style={stacked ? null : { flex: 1 }}>
        <DirectionToggle chosen={direction} onChoose={onChoose} />
      </View>
      {stacked ? null : action}
    </View>
  );
};

const shortestHeightWithRoom = 840;

const largestFontScaleWithRoom = 1.2;

const ToastRoom = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => {
  const { height, fontScale } = useWindowDimensions();

  if (height >= shortestHeightWithRoom && fontScale < largestFontScaleWithRoom) {
    return (
      <ScreenHeader screen="registrar" above={spacing.md}>
        {children}
      </ScreenHeader>
    );
  }

  return (
    <View>
      <ScreenHeader screen="registrar" above={0}>
        {null}
      </ScreenHeader>
      {children}
    </View>
  );
};

export const QuickRecordScreen = ({
  state: { draft, opened, progress, categories, categoriesFailed },
  action,
  onRecord,
  ...form
}: QuickRecordScreenProps): JSX.Element => (
  <DraftForm
    {...form}
    {...{ draft, opened, categories, categoriesFailed }}
    testID="quick-record"
    header={
      <ToastRoom>
        <Header
          direction={draft.direction}
          action={action}
          onChoose={(direction) => form.onEdit({ direction })}
        />
      </ToastRoom>
    }
    currency="COP"
    missingAmount={Predicate.isTagged(progress, "MissingAmount")}
    offersAutomatic
    submit={{ testID: "record", label: "Registrar", disabled: false, onPress: onRecord }}
  />
);
