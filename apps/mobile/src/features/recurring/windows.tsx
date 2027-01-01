import type { TransactionId } from "@fidy/server/client";
import { Option } from "effect";
import type { JSX } from "react";
import { ActivityIndicator, View } from "react-native";
import { dayLabel } from "@/features/quick-record/contract";
import { DetailRow } from "@/features/quick-record/feature";
import type { FeedRow } from "@/features/transactions/contract";
import { Button, QuietDanger } from "@/ui/button";
import { CategoryTile } from "@/ui/category-tile";
import { Control } from "@/ui/control";
import { Confirmation, Window } from "@/ui/popup";
import { Retry } from "@/ui/retry";
import { useStacked } from "@/ui/stacked";
import { Amount, Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, spacing } from "@/ui/tokens";
import type { RecurringEditing, RecurringWindow, RecurringWindowView } from "./contract";

export type RecurringWindowsProps = Readonly<{
  window: RecurringWindow;
  view: RecurringWindowView;
  reading: RecurringEditing["readingCandidates"];
  today: string;
  covered: boolean;
  onOpenWindow: (window: RecurringWindow) => void;
  onAnswer: (confirmed: boolean) => void;
  onMark: (transaction: Option.Option<TransactionId>) => void;
  onUnmark: () => void;
  onEdit: () => void;
  onStop: () => void;
  onClose: () => void;
}>;

const amountText = { fontSize: 26, lineHeight: 34 } as const;

const Facts = ({ amount, facts }: Pick<RecurringWindowView, "amount" | "facts">): JSX.Element => (
  <>
    <Amount variant="amount" tone="primary" style={amountText}>
      {amount}
    </Amount>
    <View style={{ borderBottomWidth: 1, borderColor: usePalette().border }}>
      {facts.map((fact) => (
        <DetailRow key={fact.label} {...fact} kind="fixed" />
      ))}
    </View>
  </>
);

const half = { flexGrow: 1 } as const;

const DetectedWindow = ({
  view,
  covered,
  onAnswer,
  onClose,
}: RecurringWindowsProps): JSX.Element => (
  <Window title={view.name} warning={Option.none()} done="Cancelar" {...{ covered, onClose }}>
    <Facts amount={view.amount} facts={view.facts} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
      <View style={half}>
        <Button
          testID="dismiss-detected"
          kind="outline"
          label="Descartar"
          onPress={() => onAnswer(false)}
        />
      </View>
      <View style={half}>
        <Button
          testID="confirm-detected"
          kind="primary"
          label="Confirmar"
          onPress={() => onAnswer(true)}
        />
      </View>
    </View>
  </Window>
);

const markLabels: Readonly<Record<RecurringWindowView["kind"], string>> = {
  expense: "Marcar como pagado",
  income: "Marcar como recibido",
  transfer: "Marcar como hecha",
};

const PaymentWindow = ({
  view,
  covered,
  onOpenWindow,
  onMark,
  onUnmark,
  onEdit,
  onClose,
}: RecurringWindowsProps): JSX.Element => (
  <Window title={view.name} warning={Option.none()} done="Cerrar" {...{ covered, onClose }}>
    <Facts amount={view.amount} facts={view.facts} />
    {view.canMark ? (
      <Button
        testID="mark-payment"
        kind="primary"
        label={markLabels[view.kind]}
        onPress={() => (view.takesTransaction ? onOpenWindow("mark") : onMark(Option.none()))}
      />
    ) : null}
    {view.canUnmark ? (
      <Button testID="unmark-payment" kind="outline" label="Quitar marca" onPress={onUnmark} />
    ) : null}
    <Button testID="edit-recurring" kind="outline" label="Editar" onPress={onEdit} />
    {view.canStop ? (
      <QuietDanger
        testID="stop-recurring"
        label="Dejar de seguir"
        onPress={() => onOpenWindow("stop")}
      />
    ) : null}
  </Window>
);

const rowGap = 12;

const wideAmountLength = 18;

const Candidate = ({
  row: { counterparty, categoryId, categoryLabel, day, amount },
  today,
  onPress,
}: Readonly<{ row: FeedRow; today: string; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();
  const stacked = useStacked() || amount.length >= wideAmountLength;

  return (
    <Control
      testID="candidate"
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: rowGap,
        minHeight: control.recordRowHeight,
        paddingVertical: spacing.sm,
        borderTopWidth: 1,
        borderColor: palette.border,
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <CategoryTile category={categoryId} />
      <View
        style={{
          flex: 1,
          flexDirection: stacked ? "column" : "row",
          alignItems: stacked ? "stretch" : "center",
          columnGap: rowGap,
        }}
      >
        <View style={stacked ? null : { flex: 1 }}>
          <Text variant="label" tone="primary">
            {Option.getOrElse(counterparty, () => categoryLabel)}
          </Text>
          <Text variant="caption" tone="secondary">
            {dayLabel({ chosen: Option.some(day), today })}
          </Text>
        </View>
        <Amount variant="label" tone="primary">
          {amount}
        </Amount>
      </View>
    </Control>
  );
};

const Candidates = ({
  view: { candidates },
  reading,
  today,
  onMark,
  onOpenWindow,
}: RecurringWindowsProps): JSX.Element => {
  const { border, text } = usePalette();

  if (reading === "Loading") {
    return <ActivityIndicator accessibilityLabel="Cargando movimientos" color={text} />;
  }

  if (reading === "Failed") {
    return (
      <Retry title="No pudimos cargar tus movimientos." onRetry={() => onOpenWindow("mark")} />
    );
  }

  return candidates.length === 0 ? (
    <Text variant="body" tone="secondary">
      No encontramos movimientos para este pago.
    </Text>
  ) : (
    <View style={{ borderBottomWidth: 1, borderColor: border }}>
      {candidates.map((row) => (
        <Candidate key={row.id} {...{ row, today }} onPress={() => onMark(Option.some(row.id))} />
      ))}
    </View>
  );
};

const MarkWindow = (props: RecurringWindowsProps): JSX.Element => {
  const { view, covered, onMark, onClose } = props;

  return (
    <Window
      title="¿Cuál fue el movimiento?"
      warning={Option.none()}
      done="Cancelar"
      {...{ covered, onClose }}
    >
      <Candidates {...props} />
      {view.marksWithoutTransaction ? (
        <Button
          testID="mark-without-transaction"
          kind="outline"
          label="Marcar sin movimiento"
          onPress={() => onMark(Option.none())}
        />
      ) : null}
    </Window>
  );
};

const StopWindow = ({
  view: { name },
  covered,
  onOpenWindow,
  onStop,
}: RecurringWindowsProps): JSX.Element => (
  <Confirmation
    title={`¿Dejar de seguir ${name}?`}
    body={Option.some(
      "Fidy ya no mostrará sus próximas fechas. Lo que ya pasó se conserva. Esto no cancela el servicio."
    )}
    accept="Dejar de seguir"
    kind="destructive"
    busy={false}
    failure={Option.none()}
    covered={covered}
    onAnswer={(accepted) => (accepted ? onStop() : onOpenWindow("payment"))}
  />
);

const windows: Readonly<Record<RecurringWindow, (props: RecurringWindowsProps) => JSX.Element>> = {
  detected: DetectedWindow,
  payment: PaymentWindow,
  mark: MarkWindow,
  stop: StopWindow,
};

export const RecurringWindows = (props: RecurringWindowsProps): JSX.Element => {
  const Shown = windows[props.window];

  return <Shown {...props} />;
};
