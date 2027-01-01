import { Option } from "effect";
import type { JSX } from "react";
import { View } from "react-native";
import { AmountForm, DetailRow } from "@/features/quick-record/feature";
import { categoryEmoji } from "@/ui/category-tone";
import { ArrowLeftIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control } from "@/ui/tokens";
import type { RecurringFormView, RecurringFormWindow, RecurringScope } from "./contract";
import { amountModeLabels, kindLabels, repeatText } from "./labels";
import { FormWindow, type FormWindowProps } from "./form-windows";
import { labelOf } from "./presentation";

export type RecurringFormScreenProps = Omit<
  FormWindowProps,
  "onOpenWindow" | "onSave" | "onClose" | "hasMarks"
> &
  Readonly<{
    view: RecurringFormView;
    window: Option.Option<RecurringFormWindow>;
    onOpenWindow: (window: Option.Option<RecurringFormWindow>) => void;
    onSave: (scope: Option.Option<RecurringScope>) => void;
    onBack: () => void;
  }>;

type RowProps = Readonly<{
  window: RecurringFormWindow;
  label: string;
  value: string;
  kind: "field" | "hint";
}>;

const Header = ({
  isNew,
  onBack,
}: Pick<RecurringFormScreenProps, "isNew" | "onBack">): JSX.Element => (
  <View style={{ flexDirection: "row", alignItems: "center" }}>
    <IconButton testID="back" label="Volver" icon={ArrowLeftIcon} onPress={onBack} />
    <Text
      variant="sectionTitle"
      tone="primary"
      accessibilityRole="header"
      style={{ flex: 1, textAlign: "center" }}
    >
      {isNew ? "Nuevo recurrente" : "Editar recurrente"}
    </Text>
    <View style={{ width: control.minimumHeight }} />
  </View>
);

const categoryValue = ({
  draft: { category },
  categories,
}: Pick<RecurringFormScreenProps, "draft" | "categories">): Pick<RowProps, "value" | "kind"> =>
  Option.flatMap(category, (id) =>
    Option.fromUndefinedOr(categories.find((each) => each.id === id))
  ).pipe(
    Option.match({
      onNone: () => ({ value: "Opcional", kind: "hint" }),
      onSome: ({ id, label }) => ({ value: `${categoryEmoji(id)} ${label}`, kind: "field" }),
    })
  );

const endValue = ({
  draft: { end },
  today,
}: Pick<RecurringFormScreenProps, "draft" | "today">): Pick<RowProps, "value" | "kind"> =>
  Option.match(end, {
    onNone: () => ({ value: "Nunca", kind: "hint" }),
    onSome: (day) => ({ value: labelOf({ day, today }), kind: "field" }),
  });

const Rows = (props: RecurringFormScreenProps): JSX.Element => {
  const { draft, isNew, view, today, onOpenWindow } = props;
  const dayTitle = isNew ? "Primera fecha" : "Fecha";
  const day = labelOf({ day: draft.day, today });

  const before: ReadonlyArray<RowProps> = [
    {
      window: "name",
      label: "Nombre",
      value: draft.name === "" ? "Escribir" : draft.name,
      kind: draft.name === "" ? "hint" : "field",
    },
    { window: "kind", label: "Tipo", value: kindLabels[draft.kind], kind: "field" },
    { window: "category", label: "Categoría", ...categoryValue(props) },
    {
      window: "money",
      label: "Monto",
      value: `${amountModeLabels[draft.amountMode]}, ${draft.currency}`,
      kind: "field",
    },
    { window: "frequency", label: "Se repite", value: repeatText(draft), kind: "field" },
  ];

  const row = ({ window, ...shown }: RowProps): JSX.Element => (
    <DetailRow key={window} {...shown} onPress={() => onOpenWindow(Option.some(window))} />
  );

  return (
    <View style={{ borderBottomWidth: 1, borderColor: usePalette().border }}>
      {before.map(row)}
      {view.hasMarks ? (
        <DetailRow label={dayTitle} value={day} kind="fixed" />
      ) : (
        row({ window: "day", label: dayTitle, value: day, kind: "field" })
      )}
      {row({ window: "end", label: "Termina", ...endValue(props) })}
    </View>
  );
};

export const RecurringFormScreen = (props: RecurringFormScreenProps): JSX.Element => {
  const { draft, view, window, onEdit, onOpenWindow, onSave } = props;

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      <AmountForm
        testID="recurring-form"
        header={<Header {...props} />}
        amount={draft.amount}
        currency={draft.currency}
        insteadOfAmount={
          draft.amountMode === "unknown" ? Option.some("Por confirmar") : Option.none()
        }
        missingAmount={false}
        rows={<Rows {...props} />}
        submit={{
          testID: "save-recurring",
          label: "Guardar",
          disabled: !view.canSave,
          onPress: () => onSave(Option.none()),
        }}
        onType={(amount) => onEdit({ amount })}
      />
      {Option.match(window, {
        onNone: () => null,
        onSome: (opened) => (
          <FormWindow
            {...props}
            window={opened}
            hasMarks={view.hasMarks}
            onOpenWindow={(next) => onOpenWindow(Option.some(next))}
            onSave={(scope) => onSave(Option.some(scope))}
            onClose={() => onOpenWindow(Option.none())}
          />
        ),
      })}
    </View>
  );
};
