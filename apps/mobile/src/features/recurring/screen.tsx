import { Option, Predicate } from "effect";
import type { JSX } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { monthLabel } from "@/features/quick-record/contract";
import { Button } from "@/ui/button";
import { CategoryTile, EmojiTile } from "@/ui/category-tile";
import { Control } from "@/ui/control";
import { AddIcon, ArrowLeftIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { HeaderLine, MonthLine } from "@/ui/month-line";
import { Overline } from "@/ui/overline";
import { takeReaderFocus } from "@/ui/reader-focus";
import { Retry } from "@/ui/retry";
import { useStacked } from "@/ui/stacked";
import { Amount, Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { ScreenHeader } from "@/ui/toast-host";
import { fontFamily, rounded, spacing } from "@/ui/tokens";
import type { OpenedRecurring, RecurringEntry, RecurringState, RecurringView } from "./contract";
import { statusLabels, uncategorizedEmoji } from "./labels";
import { RecurringCalendar } from "./month-calendar";
import { monthOf } from "./state";

export type RecurringScreenProps = Readonly<{
  state: RecurringState;
  view: Option.Option<RecurringView>;
  today: string;
  failing: boolean;
  refreshing: boolean;
  onBack: () => void;
  onRefresh: () => void;
  onChangeMonth: (offset: number) => void;
  onPick: (day: RecurringView["picked"]) => void;
  onNew: () => void;
  onOpen: (opened: OpenedRecurring) => void;
}>;

const rowGap = 12;

const wideAmountLength = 21;

const badgeHeight = 20;

const noticeText = { fontSize: 14, lineHeight: 21 } as const;

const Badge = ({
  text,
  fill,
  color,
}: Readonly<{ text: string; fill: string; color: string }>): JSX.Element => (
  <Text
    variant="caption"
    tone="primary"
    style={{
      overflow: "hidden",
      paddingHorizontal: spacing.sm,
      borderRadius: rounded.label,
      lineHeight: badgeHeight,
      backgroundColor: fill,
      color,
      fontFamily: fontFamily.semibold,
    }}
  >
    {text}
  </Text>
);

const Status = ({ status }: Pick<RecurringEntry, "status">): JSX.Element => {
  const {
    successSubtle,
    successForeground,
    warning,
    chart,
    onPastel,
    errorSubtle,
    errorForeground,
  } = usePalette();

  if (status === "completed") {
    return <Badge text={statusLabels.completed} fill={successSubtle} color={successForeground} />;
  }

  if (status === "unsaved") {
    return <Badge text={statusLabels.unsaved} fill={errorSubtle} color={errorForeground} />;
  }

  if (status === "unconfirmed" || status === "partial") {
    return <Badge text={statusLabels[status]} fill={warning} color={onPastel} />;
  }

  if (status === "detected") {
    return <Badge text={statusLabels.detected} fill={chart.lavender} color={onPastel} />;
  }

  return (
    <Text variant="caption" tone="secondary">
      {statusLabels.upcoming}
    </Text>
  );
};

const Row = ({
  entry,
  onOpen,
}: Pick<RecurringScreenProps, "onOpen"> & Readonly<{ entry: RecurringEntry }>): JSX.Element => {
  const { key, name, category, amount, approximate, status } = entry;
  const palette = usePalette();
  const stacked = useStacked() || amount.length >= wideAmountLength;

  return (
    <Control
      testID="recurring-entry"
      accessibilityRole="button"
      onPress={() => onOpen({ window: status === "detected" ? "detected" : "payment", key })}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: rowGap,
        paddingVertical: rowGap,
        borderTopWidth: 1,
        borderColor: palette.border,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      {Option.match(category, {
        onNone: () => <EmojiTile emoji={uncategorizedEmoji} tone="lavender" />,
        onSome: (each) => <CategoryTile category={each} />,
      })}
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: stacked ? "column" : "row", columnGap: spacing.sm }}>
          <Text variant="label" tone="primary" style={stacked ? null : { flex: 1 }}>
            {name}
          </Text>
          <Amount variant="label" tone="primary">
            {amount}
          </Amount>
        </View>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            columnGap: spacing.sm,
          }}
        >
          <Status status={status} />
          {approximate ? (
            <Text variant="caption" tone="secondary">
              Aprox.
            </Text>
          ) : null}
        </View>
      </View>
    </Control>
  );
};

const totalGap = { flexDirection: "row", flexWrap: "wrap", columnGap: spacing.sm } as const;

const Totals = ({ totals }: Pick<RecurringView, "totals">): JSX.Element => {
  const { border } = usePalette();

  return (
    <>
      {totals.map(({ currency, pending, paid }) => (
        <View
          key={currency}
          accessible
          style={{
            gap: spacing.sm,
            paddingVertical: spacing.md,
            borderBottomWidth: 1,
            borderColor: border,
          }}
        >
          <View style={[totalGap, { justifyContent: "space-between" }]}>
            <Text variant="label" tone="primary">
              Por pagar
            </Text>
            <Amount variant="label" tone="primary">
              {pending}
            </Amount>
          </View>
          <View style={[totalGap, { justifyContent: "space-between" }]}>
            <Text variant="caption" tone="secondary">
              Pagado
            </Text>
            <Amount variant="caption" tone="secondary">
              {paid}
            </Amount>
          </View>
        </View>
      ))}
    </>
  );
};

const Nothing = ({
  hasPlans,
  onNew,
}: Pick<RecurringView, "hasPlans"> & Pick<RecurringScreenProps, "onNew">): JSX.Element => (
  <View style={{ alignItems: "flex-start", gap: spacing.md, paddingVertical: spacing.lg }}>
    <Text variant="body" tone="secondary">
      {hasPlans ? "No tienes recurrentes en este mes." : "Aún no tienes recurrentes."}
    </Text>
    {hasPlans ? null : <Button kind="primary" label="Crear recurrente" onPress={onNew} />}
  </View>
);

const MayMissPayments = (): JSX.Element => (
  <View
    accessible
    style={{ paddingVertical: rowGap, borderBottomWidth: 1, borderColor: usePalette().border }}
  >
    <Text variant="body" tone="secondary" style={noticeText}>
      Puede que algún pago ya esté hecho y no aparezca. Revisa tus movimientos.
    </Text>
  </View>
);

const Month = ({
  view,
  today,
  onPick,
  onNew,
  onOpen,
}: Pick<RecurringScreenProps, "today" | "onPick" | "onNew" | "onOpen"> &
  Readonly<{ view: RecurringView }>): JSX.Element => {
  const { days, picked, totals, hasPlans, mayMissPayments } = view;

  const shown = days.filter(({ day }) =>
    Option.match(picked, { onNone: () => true, onSome: (chosen) => chosen === day })
  );

  return (
    <>
      <RecurringCalendar {...{ view, today, onPick }} />
      {days.length === 0 ? <Nothing {...{ hasPlans, onNew }} /> : null}
      {Option.isNone(picked) ? <Totals totals={totals} /> : null}
      {mayMissPayments ? <MayMissPayments /> : null}
      {shown.map(({ day, label, entries }) => (
        <View key={day}>
          <View
            accessible
            accessibilityRole="header"
            style={{ paddingTop: spacing.md, paddingBottom: spacing.sm }}
          >
            <Overline>{label}</Overline>
          </View>
          {entries.map((entry) => (
            <Row key={entry.key} {...{ entry, onOpen }} />
          ))}
        </View>
      ))}
    </>
  );
};

const Loading = ({
  state,
  failing,
  onRefresh,
}: Pick<RecurringScreenProps, "state" | "failing" | "onRefresh">): JSX.Element => {
  const { text } = usePalette();

  if (Predicate.isTagged(state, "Failed")) {
    return <Retry title="No pudimos cargar tus recurrentes." onRetry={onRefresh} />;
  }

  if (Predicate.isTagged(state, "Loading")) {
    return <ActivityIndicator accessibilityLabel="Cargando recurrentes" color={text} />;
  }

  return Predicate.isTagged(state, "Ready") && state.refreshFailed && !failing ? (
    <View style={{ paddingBottom: spacing.md }}>
      <Retry title="No pudimos actualizar tus recurrentes." onRetry={onRefresh} />
    </View>
  ) : (
    <></>
  );
};

const Head = ({
  state,
  onBack,
  onNew,
  onChangeMonth,
}: Pick<RecurringScreenProps, "state" | "onBack" | "onNew" | "onChangeMonth">): JSX.Element => (
  <>
    <HeaderLine>
      <IconButton
        testID="close-recurring"
        label="Volver a Presupuestos"
        icon={ArrowLeftIcon}
        onPress={onBack}
      />
      <Text
        variant="sectionTitle"
        tone="primary"
        accessibilityRole="header"
        onLayout={takeReaderFocus}
        style={{ flex: 1, paddingLeft: spacing.xs }}
      >
        Recurrentes
      </Text>
      {Predicate.isTagged(state, "Ready") ? (
        <IconButton
          testID="new-recurring"
          label="Nuevo recurrente"
          icon={AddIcon}
          onPress={onNew}
        />
      ) : null}
    </HeaderLine>
    {Option.match(monthOf(state), {
      onNone: () => null,
      onSome: (month) => (
        <MonthLine month={monthLabel(`${month}-01`)} onChangeMonth={onChangeMonth} />
      ),
    })}
  </>
);

export const RecurringScreen = (props: RecurringScreenProps): JSX.Element => {
  const { state, view, failing, refreshing, onRefresh } = props;

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      <View style={{ paddingTop: useSafeAreaInsets().top }}>
        <ScreenHeader screen="recurrentes" above={0}>
          <View
            style={{
              gap: spacing.sm,
              paddingVertical: spacing.sm,
              paddingLeft: spacing.sm,
              paddingRight: spacing.md,
            }}
          >
            <Head {...props} />
          </View>
        </ScreenHeader>
      </View>
      <ScrollView
        testID="recurrentes"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
        <Loading {...{ state, failing, onRefresh }} />
        {Option.match(view, {
          onNone: () => null,
          onSome: (shown) => <Month {...props} view={shown} />,
        })}
      </ScrollView>
    </View>
  );
};
