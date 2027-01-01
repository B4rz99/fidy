import { type Category, RecurringPlanInput } from "@fidy/server/client";
import { Option } from "effect";
import { type JSX, useState } from "react";
import { View } from "react-native";
import { SuggestedCurrencies } from "@/features/needs-review/feature";
import { CategoryPills, MonthCalendar } from "@/features/quick-record/feature";
import { Button } from "@/ui/button";
import { Control } from "@/ui/control";
import { Pill, Pills } from "@/ui/pill";
import { Window } from "@/ui/popup";
import { Text } from "@/ui/text";
import { TextField } from "@/ui/text-field";
import { usePalette } from "@/ui/theme";
import { control, rounded, spacing } from "@/ui/tokens";
import type {
  RecurringDraft,
  RecurringDraftChanges,
  RecurringFormWindow,
  RecurringScope,
} from "./contract";
import { daysOfTwice } from "./form";
import { amountModeLabels, frequencyLabels, kindLabels } from "./labels";

export type FormWindowProps = Readonly<{
  draft: RecurringDraft;
  isNew: boolean;
  hasMarks: boolean;
  categories: ReadonlyArray<Category>;
  today: string;
  covered: boolean;
  onEdit: (changes: RecurringDraftChanges) => void;
  onOpenWindow: (window: RecurringFormWindow) => void;
  onSave: (scope: RecurringScope) => void;
  onClose: () => void;
}>;

const longestName = 120;

const cancelable = { warning: Option.none(), done: "Cancelar" } as const;

const NameWindow = ({ draft, covered, onEdit, onClose }: FormWindowProps): JSX.Element => {
  const [name, setName] = useState(draft.name);

  return (
    <Window title="Nombre" {...cancelable} {...{ covered, onClose }}>
      <TextField
        label="Nombre"
        initial={draft.name}
        lines={1}
        maxLength={longestName}
        onChange={setName}
      />
      <Button
        testID="accept-name"
        kind="primary"
        label="Listo"
        disabled={name.trim() === ""}
        onPress={() => {
          onEdit({ name: name.trim() });
          onClose();
        }}
      />
    </Window>
  );
};

const OptionPills = <Value extends string>({
  options,
  labels,
  chosen,
  onChoose,
}: Readonly<{
  options: ReadonlyArray<Value>;
  labels: Readonly<Record<Value, string>>;
  chosen: Value;
  onChoose: (value: Value) => void;
}>): JSX.Element => {
  const { chart } = usePalette();

  return (
    <Pills>
      {options.map((option) => (
        <Pill
          key={option}
          text={labels[option]}
          fill={chart.peach}
          selected={option === chosen}
          onPress={() => onChoose(option)}
        />
      ))}
    </Pills>
  );
};

const { fields } = RecurringPlanInput;

const KindWindow = ({ draft, covered, onEdit, onClose }: FormWindowProps): JSX.Element => (
  <Window title="Tipo" {...cancelable} {...{ covered, onClose }}>
    <OptionPills
      options={["expense", "income", "transfer"]}
      labels={kindLabels}
      chosen={draft.kind}
      onChoose={(kind) => {
        onEdit({ kind });
        onClose();
      }}
    />
  </Window>
);

const CategoryWindow = ({
  draft,
  categories,
  covered,
  onEdit,
  onClose,
}: FormWindowProps): JSX.Element => (
  <Window title="Categoría" {...cancelable} {...{ covered, onClose }}>
    <CategoryPills
      none={Option.some({ text: "Sin categoría", tone: "peach" })}
      chosen={draft.category}
      categories={categories}
      onChoose={(category) => {
        onEdit({ category });
        onClose();
      }}
    />
  </Window>
);

const MoneyWindow = ({ draft, covered, onEdit, onClose }: FormWindowProps): JSX.Element => (
  <Window title="Monto" warning={Option.none()} done="Listo" {...{ covered, onClose }}>
    <OptionPills
      options={fields.amountMode.literals}
      labels={amountModeLabels}
      chosen={draft.amountMode}
      onChoose={(amountMode) => onEdit({ amountMode })}
    />
    <View style={{ gap: spacing.sm }}>
      <Text variant="label" tone="primary">
        Moneda
      </Text>
      <SuggestedCurrencies
        chosen={Option.some(draft.currency)}
        unavailable={[]}
        onChoose={(currency) => onEdit({ currency })}
      />
    </View>
  </Window>
);

const FrequencyWindow = ({
  draft,
  covered,
  onEdit,
  onOpenWindow,
  onClose,
}: FormWindowProps): JSX.Element => (
  <Window title="Se repite" {...cancelable} {...{ covered, onClose }}>
    <OptionPills
      options={fields.frequency.literals}
      labels={frequencyLabels}
      chosen={draft.frequency}
      onChoose={(frequency) => {
        if (frequency === "twice-monthly") return onOpenWindow("month-days");

        onEdit({ frequency });

        return onClose();
      }}
    />
  </Window>
);

type MonthDay = RecurringDraft["monthDays"][number];

const longestMonth = 31;

const numberedDays = Array.from({ length: longestMonth }, (_, index) => index + 1);

const dayWidth = "14.28%";

const lastDayWidth = "42.84%";

const dayHeight = 38;

const dayHitSlop = (control.minimumHeight - dayHeight) / 2;

const largestDayScale = 1.3;

const MonthDayButton = ({
  day,
  selected,
  onPress,
}: Readonly<{ day: MonthDay; selected: boolean; onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  const restingFill = (pressed: boolean): string =>
    pressed ? palette.secondaryPressed : "transparent";

  return (
    <View style={{ width: day === "last" ? lastDayWidth : dayWidth, alignItems: "center" }}>
      <Control
        testID={`month-day-${day}`}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        hitSlop={dayHitSlop}
        onPress={onPress}
        style={({ pressed }) => ({
          width: day === "last" ? "100%" : dayHeight,
          height: dayHeight,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: rounded.full,
          backgroundColor: selected ? palette.primaryPressed : restingFill(pressed),
        })}
      >
        <Text
          variant="label"
          tone="primary"
          maxFontSizeMultiplier={largestDayScale}
          style={selected ? { color: palette.onPrimary } : null}
        >
          {day === "last" ? "Último día" : day}
        </Text>
      </Control>
    </View>
  );
};

const MonthDaysWindow = ({ draft, covered, onEdit, onClose }: FormWindowProps): JSX.Element => {
  const [days, setDays] = useState(draft.monthDays);

  const flip = (day: MonthDay): void =>
    setDays(
      days.includes(day) ? days.filter((each) => each !== day) : [...days, day].slice(-daysOfTwice)
    );

  return (
    <Window title="¿Qué dos días?" {...cancelable} {...{ covered, onClose }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", rowGap: spacing.xs }}>
        {[...numberedDays, "last" as const].map((day) => (
          <MonthDayButton
            key={day}
            day={day}
            selected={days.includes(day)}
            onPress={() => flip(day)}
          />
        ))}
      </View>
      <Button
        testID="accept-days"
        kind="primary"
        label="Listo"
        disabled={days.length !== daysOfTwice}
        onPress={() => {
          onEdit({ monthDays: days, frequency: "twice-monthly" });
          onClose();
        }}
      />
    </Window>
  );
};

const DayWindow = ({
  draft: { day, end },
  isNew,
  today,
  covered,
  onEdit,
  onClose,
}: FormWindowProps): JSX.Element => (
  <Window title={isNew ? "Primera fecha" : "Fecha"} {...cancelable} {...{ covered, onClose }}>
    <MonthCalendar
      start={day}
      chosen={Option.some(day)}
      today={today}
      min={Option.none()}
      max={end}
      onChoose={(chosen) => {
        onEdit({ day: chosen });
        onClose();
      }}
    />
  </Window>
);

const EndWindow = ({
  draft: { day, end },
  today,
  covered,
  onEdit,
  onClose,
}: FormWindowProps): JSX.Element => {
  const choose = (chosen: RecurringDraft["end"]): void => {
    onEdit({ end: chosen });
    onClose();
  };

  return (
    <Window title="Termina" {...cancelable} {...{ covered, onClose }}>
      <MonthCalendar
        start={Option.getOrElse(end, () => day)}
        chosen={end}
        today={today}
        min={Option.some(day)}
        max={Option.none()}
        onChoose={(chosen) => choose(Option.some(chosen))}
      />
      <Button
        testID="never-ends"
        kind="outline"
        label="Nunca"
        onPress={() => choose(Option.none())}
      />
    </Window>
  );
};

const ScopeWindow = ({ hasMarks, covered, onSave, onClose }: FormWindowProps): JSX.Element => (
  <Window title="¿Qué quieres cambiar?" {...cancelable} {...{ covered, onClose }}>
    {hasMarks ? null : (
      <Button
        testID="save-once"
        kind="outline"
        label="Solo este pago"
        onPress={() => onSave("once")}
      />
    )}
    <Button
      testID="save-forward"
      kind="primary"
      label={hasMarks ? "Los próximos" : "Este y los próximos"}
      onPress={() => onSave("forward")}
    />
  </Window>
);

const windows: Readonly<Record<RecurringFormWindow, (props: FormWindowProps) => JSX.Element>> = {
  name: NameWindow,
  kind: KindWindow,
  category: CategoryWindow,
  money: MoneyWindow,
  frequency: FrequencyWindow,
  "month-days": MonthDaysWindow,
  day: DayWindow,
  end: EndWindow,
  scope: ScopeWindow,
};

export const FormWindow = ({
  window,
  ...props
}: FormWindowProps & Readonly<{ window: RecurringFormWindow }>): JSX.Element => {
  const Shown = windows[window];

  return <Shown {...props} />;
};
