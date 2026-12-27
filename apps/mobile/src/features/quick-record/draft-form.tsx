import type { Category, Currency } from "@fidy/server/client";
import { Option } from "effect";
import type { JSX, ReactNode } from "react";
import { AccessibilityInfo, Platform, ScrollView, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AnnouncedOnIos } from "@/ui/announced-on-ios";
import { screenPadding } from "@/ui/brand-screen";
import { Button } from "@/ui/button";
import { Control } from "@/ui/control";
import { BackspaceIcon } from "@/ui/icon";
import { useStacked } from "@/ui/stacked";
import { Amount, Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, fontFamily, rounded, spacing } from "@/ui/tokens";
import { type AmountKey, amountKeys, pressKey } from "./amount";
import type { Day, Detail, Draft, DraftChanges } from "./contract";
import { dayLabel } from "./day";
import { DetailPopup } from "./details";
import { amountShown, categoryText, detailLabels, optionalText } from "./presentation";

export type DraftFormProps = Readonly<{
  testID: string;
  header: ReactNode;
  draft: Draft;
  currency: Currency;
  opened: Option.Option<Detail>;
  missingAmount: boolean;
  categories: ReadonlyArray<Category>;
  categoriesFailed: boolean;
  offersAutomatic: boolean;
  today: Day;
  covered: boolean;
  submit: Readonly<{ testID: string; label: string; disabled: boolean; onPress: () => void }>;
  onEdit: (changes: DraftChanges) => void;
  onOpenDetail: (detail: Option.Option<Detail>) => void;
}>;

const directions = [
  { direction: "outflow", label: "Gasto" },
  { direction: "inflow", label: "Ingreso" },
] as const;

export const DirectionToggle = ({
  chosen,
  onChoose,
}: Readonly<{
  chosen: Draft["direction"];
  onChoose: (direction: Draft["direction"]) => void;
}>): JSX.Element => {
  const palette = usePalette();

  const restingFill = (pressed: boolean): string =>
    pressed ? palette.secondaryPressed : "transparent";

  return (
    <View
      style={{
        flexDirection: "row",
        gap: spacing.xs,
        padding: spacing.xs,
        borderRadius: rounded.control + spacing.xs,
        backgroundColor: palette.surface,
      }}
    >
      {directions.map(({ direction, label }) => (
        <Control
          key={direction}
          accessibilityRole="button"
          accessibilityState={{ selected: chosen === direction }}
          onPress={() => onChoose(direction)}
          style={({ pressed }) => ({
            flex: 1,
            minHeight: control.minimumHeight,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: rounded.control,
            backgroundColor: chosen === direction ? palette.selected : restingFill(pressed),
          })}
        >
          <Text variant="label" tone="primary">
            {label}
          </Text>
        </Control>
      ))}
    </View>
  );
};

const roomySizes = {
  top: spacing.md,
  gap: spacing.sm + spacing.xs,
  amount: { fontSize: 48, lineHeight: 60 },
  keyHeight: 48,
  bottom: spacing.md,
} as const;

const compactSizes = {
  top: spacing.sm,
  gap: spacing.sm,
  amount: { fontSize: 40, lineHeight: 48 },
  keyHeight: control.minimumHeight,
  bottom: spacing.md,
} as const;

const smallestSizes = {
  ...compactSizes,
  amount: { fontSize: 32, lineHeight: 40 },
  keyHeight: 36,
  bottom: spacing.sm,
} as const;

const shortestRoomyHeight = 740;

const shortestCompactHeight = 660;

const useSizes = (): typeof roomySizes | typeof compactSizes | typeof smallestSizes => {
  const { height } = useWindowDimensions();

  if (height < shortestCompactHeight) return smallestSizes;

  return height < shortestRoomyHeight ? compactSizes : roomySizes;
};

const largestAmountScale = 1.2;

export const DraftAmount = ({
  shown,
  isEmpty,
}: Readonly<{ shown: string; isEmpty: boolean }>): JSX.Element => (
  <Amount
    testID="amount"
    variant="amount"
    tone={isEmpty ? "secondary" : "primary"}
    numberOfLines={1}
    adjustsFontSizeToFit
    maxFontSizeMultiplier={largestAmountScale}
    accessibilityLabel={`Monto ${shown}`}
    accessibilityLiveRegion="polite"
    style={[{ textAlign: "center" }, useSizes().amount]}
  >
    {shown}
  </Amount>
);

const missingAmount = "Ingresa un monto mayor que cero.";

const MissingAmountError = (): JSX.Element => (
  <AnnouncedOnIos
    message={missingAmount}
    accessible
    accessibilityRole="alert"
    accessibilityLiveRegion="polite"
  >
    <Text
      variant="body"
      tone="primary"
      style={{ textAlign: "center", color: usePalette().errorForeground }}
    >
      {missingAmount}
    </Text>
  </AnnouncedOnIos>
);

const MissingMark = (): JSX.Element => {
  const palette = usePalette();

  return (
    <Text
      variant="caption"
      tone="primary"
      style={{
        overflow: "hidden",
        paddingHorizontal: spacing.sm,
        borderRadius: rounded.label,
        backgroundColor: palette.warning,
        color: palette.onPastel,
        fontFamily: fontFamily.semibold,
      }}
    >
      Falta
    </Text>
  );
};

export const DetailRow = ({
  label,
  value,
  missing,
  onPress,
}: Readonly<{
  label: string;
  value: string;
  missing: boolean;
  onPress: () => void;
}>): JSX.Element => {
  const palette = usePalette();
  const { fontScale } = useWindowDimensions();
  const stacked = useStacked();
  const singleLine = fontScale > 1 ? null : { numberOfLines: 1 };

  return (
    <Control
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${missing ? "Falta" : value}`}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: control.minimumHeight,
        flexDirection: stacked ? "column" : "row",
        alignItems: stacked ? "stretch" : "center",
        gap: stacked ? 0 : spacing.md,
        borderTopWidth: 1,
        borderColor: palette.border,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <Text variant="label" tone="primary">
        {label}
      </Text>
      {missing ? (
        <View style={stacked ? { alignItems: "flex-start" } : { flex: 1, alignItems: "flex-end" }}>
          <MissingMark />
        </View>
      ) : (
        <Text
          variant="body"
          tone="primary"
          {...singleLine}
          style={stacked ? null : { flex: 1, textAlign: "right" }}
        >
          {value}
        </Text>
      )}
    </Control>
  );
};

const backspaceSize = 28;

const keyNames = new Map<AmountKey, string>([
  [",", "Coma"],
  ["backspace", "Borrar"],
]);

export const Keypad = ({
  amount: typed,
  currency,
  announced,
  onType,
}: Readonly<{
  amount: string;
  currency: Currency;
  announced: (amount: string) => string;
  onType: (amount: string) => void;
}>): JSX.Element => {
  const palette = usePalette();
  const { keyHeight } = useSizes();

  const press = (key: AmountKey): void => {
    const amount = pressKey({ amount: typed, currency, key });

    onType(amount);

    if (Platform.OS === "ios") {
      AccessibilityInfo.announceForAccessibility(announced(amount));
    }
  };

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
      {amountKeys.map((key) => (
        <Control
          key={key}
          testID={`key-${key}`}
          accessibilityRole="button"
          accessibilityLabel={keyNames.get(key) ?? key}
          onPress={() => press(key)}
          style={({ pressed }) => ({
            width: "33.33%",
            height: keyHeight,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: rounded.control,
            backgroundColor: pressed ? palette.secondaryPressed : "transparent",
          })}
        >
          {key === "backspace" ? (
            <BackspaceIcon size={backspaceSize} color={palette.text} />
          ) : (
            <Text
              variant="screenTitle"
              tone="primary"
              maxFontSizeMultiplier={largestAmountScale}
              style={{ fontFamily: fontFamily.regular }}
            >
              {key}
            </Text>
          )}
        </Control>
      ))}
    </View>
  );
};

const DetailRows = ({
  draft,
  categories,
  today,
  onOpenDetail,
}: Pick<DraftFormProps, "draft" | "categories" | "today" | "onOpenDetail">): JSX.Element => {
  const rows: ReadonlyArray<readonly [Detail, string]> = [
    ["day", dayLabel({ chosen: draft.day, today })],
    ["category", categoryText({ chosen: draft.category, categories })],
    ["counterparty", optionalText(draft.counterparty)],
    ["notes", optionalText(draft.notes)],
  ];

  return (
    <View style={{ borderBottomWidth: 1, borderColor: usePalette().border }}>
      {rows.map(([detail, value]) => (
        <DetailRow
          key={detail}
          label={detailLabels[detail]}
          value={value}
          missing={false}
          onPress={() => onOpenDetail(Option.some(detail))}
        />
      ))}
    </View>
  );
};

const AmountArea = ({
  draft,
  currency,
  missingAmount: isMissing,
}: Pick<DraftFormProps, "draft" | "currency" | "missingAmount">): JSX.Element => (
  <View style={{ flexGrow: 1, justifyContent: "center", gap: spacing.sm }}>
    <DraftAmount
      shown={amountShown({ amount: draft.amount, currency })}
      isEmpty={draft.amount === ""}
    />
    {isMissing ? <MissingAmountError /> : null}
  </View>
);

const SubmitBar = ({ submit }: Pick<DraftFormProps, "submit">): JSX.Element => {
  const insets = useSafeAreaInsets();
  const bottom = Platform.OS === "ios" ? insets.bottom : 0;

  return (
    <View
      style={{
        paddingHorizontal: screenPadding,
        paddingTop: spacing.sm,
        paddingBottom: bottom + useSizes().bottom,
      }}
    >
      <Button kind="primary" {...submit} />
    </View>
  );
};

export const DraftForm = (props: DraftFormProps): JSX.Element => {
  const { draft, currency, today, covered, onEdit, onOpenDetail } = props;
  const { categories, categoriesFailed, offersAutomatic } = props;
  const insets = useSafeAreaInsets();
  const { top, gap } = useSizes();

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      <ScrollView
        testID={props.testID}
        contentInsetAdjustmentBehavior="never"
        alwaysBounceVertical={false}
        contentContainerStyle={{
          flexGrow: 1,
          gap,
          paddingTop: insets.top + top,
          paddingHorizontal: screenPadding,
        }}
      >
        {props.header}
        <AmountArea draft={draft} currency={currency} missingAmount={props.missingAmount} />
        <DetailRows {...{ draft, categories, today, onOpenDetail }} />
      </ScrollView>
      <View style={{ paddingTop: gap, paddingHorizontal: screenPadding }}>
        <Keypad
          amount={draft.amount}
          currency={currency}
          announced={(amount) => amountShown({ amount, currency })}
          onType={(amount) => onEdit({ amount })}
        />
      </View>
      <SubmitBar submit={props.submit} />
      {Option.match(props.opened, {
        onNone: () => null,
        onSome: (detail) => (
          <DetailPopup
            {...{ detail, draft, categories, categoriesFailed, offersAutomatic }}
            {...{ today, covered, onEdit }}
            onClose={() => onOpenDetail(Option.none())}
          />
        ),
      })}
    </View>
  );
};
