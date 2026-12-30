import { maximumBudgetGroupNameLength } from "@fidy/server/client";
import { Option } from "effect";
import { type JSX, type ReactNode, useState } from "react";
import { View } from "react-native";
import { CurrencyPicker } from "@/features/needs-review/feature";
import { CategoryPills, DetailRow } from "@/features/quick-record/feature";
import { Button, Link } from "@/ui/button";
import { Control } from "@/ui/control";
import { Pill } from "@/ui/pill";
import { ActionPopup, Confirmation, type ConfirmationFailure, PopupBody } from "@/ui/popup";
import { Text } from "@/ui/text";
import { TextField } from "@/ui/text-field";
import { usePalette } from "@/ui/theme";
import { control, spacing } from "@/ui/tokens";
import type {
  BudgetChanges,
  BudgetEditing,
  BudgetEditor,
  BudgetEditorView,
  BudgetGroupChanges,
  BudgetGroupDraftView,
  BudgetGroupKey,
  BudgetWindow,
  GroupView,
} from "./contract";

type Closing = Readonly<{ covered: boolean; onClose: () => void }>;

const Window = ({
  children,
  ...props
}: Closing &
  Readonly<{
    title: string;
    warning: Option.Option<string>;
    children: ReactNode;
  }>): JSX.Element => (
  <ActionPopup
    {...props}
    done="Cancelar"
    onDone={props.onClose}
    footer={null}
    onGone={Option.none()}
  >
    <PopupBody>
      <View style={{ gap: spacing.md }}>{children}</View>
    </PopupBody>
  </ActionPopup>
);

const Pills = ({ children }: Readonly<{ children: ReactNode }>): JSX.Element => (
  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>{children}</View>
);

type GroupDraftProps = Closing &
  Readonly<{
    drafted: BudgetGroupDraftView;
    onEditGroup: (changes: BudgetGroupChanges) => void;
    onSaveGroup: () => void;
    onOpenWindow: (window: BudgetWindow) => void;
  }>;

const GroupForm = ({
  title,
  drafted,
  choosesCurrency,
  save,
  footer,
  onEditGroup,
  onSaveGroup,
  onOpenWindow,
  ...closing
}: GroupDraftProps &
  Readonly<{
    title: string;
    choosesCurrency: boolean;
    save: Readonly<{ testID: string; label: string }>;
    footer: ReactNode;
  }>): JSX.Element => {
  const { name, currency, usedIn, canSave } = drafted;
  const { border } = usePalette();

  return (
    <Window
      {...closing}
      title={title}
      warning={Option.map(
        usedIn,
        (used) => `Ya tienes un grupo ${name.trim()}${used === currency ? "" : ` en ${used}`}.`
      )}
    >
      <View style={{ gap: spacing.sm }}>
        <Text variant="label" tone="primary">
          Nombre
        </Text>
        <TextField
          label="Nombre"
          initial={name}
          lines={1}
          maxLength={maximumBudgetGroupNameLength}
          onChange={(typed) => onEditGroup({ name: typed })}
        />
      </View>
      {choosesCurrency ? (
        <View style={{ borderBottomWidth: 1, borderColor: border }}>
          <DetailRow
            label="Moneda"
            value={currency}
            kind="field"
            onPress={() => onOpenWindow("currency")}
          />
        </View>
      ) : null}
      <Button {...save} kind="primary" disabled={!canSave} onPress={onSaveGroup} />
      {footer}
    </Window>
  );
};

const CurrencyWindow = ({
  drafted: { currency, unavailable },
  covered,
  onEditGroup,
  onClose,
}: GroupDraftProps): JSX.Element => {
  const [search, setSearch] = useState("");

  return (
    <Window title="Moneda" warning={Option.none()} {...{ covered, onClose }}>
      <CurrencyPicker
        chosen={Option.some(currency)}
        onSearch={setSearch}
        onChoose={(chosen) => onEditGroup({ currency: chosen })}
        {...{ unavailable, search }}
      />
    </Window>
  );
};

type EditorWindowProps = Omit<GroupDraftProps, "drafted"> &
  Readonly<{
    editor: BudgetEditor;
    view: BudgetEditorView;
    drafted: Option.Option<BudgetGroupDraftView>;
    onEdit: (changes: BudgetChanges) => void;
    onDelete: () => void;
  }>;

const CategoryWindow = ({
  editor,
  view,
  onEdit,
  covered,
  onClose,
}: EditorWindowProps): JSX.Element => (
  <Window {...{ covered, onClose }} title="Categoría" warning={Option.none()}>
    <CategoryPills
      none={Option.none()}
      chosen={editor.category}
      categories={view.categories}
      onChoose={(chosen) => Option.map(chosen, (category) => onEdit({ category }))}
    />
  </Window>
);

const GroupWindow = ({
  editor,
  view: { groups },
  onEdit,
  onOpenWindow,
  covered,
  onClose,
}: EditorWindowProps): JSX.Element => {
  const { chart } = usePalette();

  const isRepeated = ({ name }: BudgetGroupKey): boolean =>
    groups.filter((each) => each.name === name).length > 1;

  return (
    <Window {...{ covered, onClose }} title="Grupo" warning={Option.none()}>
      <Pills>
        {groups.map((group) => (
          <Pill
            key={`${group.name} ${group.currency}`}
            text={isRepeated(group) ? `${group.name} (${group.currency})` : group.name}
            fill={chart.peach}
            selected={Option.exists(
              editor.group,
              ({ name, currency }) => name === group.name && currency === group.currency
            )}
            onPress={() => onEdit({ group })}
          />
        ))}
      </Pills>
      <View style={{ alignItems: "flex-start" }}>
        <Link
          testID="new-group"
          accessibilityRole="button"
          onPress={() => onOpenWindow("new-group")}
        >
          Nuevo grupo
        </Link>
      </View>
    </Window>
  );
};

const DeletionWindow = ({
  title,
  body,
  covered,
  onDelete,
  onClose,
}: Closing & Readonly<{ title: string; body: string; onDelete: () => void }>): JSX.Element => (
  <Confirmation
    title={title}
    body={Option.some(`${body} Tus movimientos se conservan.`)}
    accept="Eliminar"
    kind="destructive"
    busy={false}
    failure={Option.none()}
    covered={covered}
    onAnswer={(accepted) => (accepted ? onDelete() : onClose())}
  />
);

const newGroup = { testID: "create-group", label: "Listo" };

export const EditorWindow = ({
  window,
  category,
  drafted,
  ...props
}: EditorWindowProps & Readonly<{ window: BudgetWindow; category: string }>): JSX.Element => {
  if (window === "category") {
    return <CategoryWindow {...props} drafted={drafted} />;
  }

  if (window === "group") {
    return <GroupWindow {...props} drafted={drafted} />;
  }

  if (window === "delete-budget") {
    return (
      <DeletionWindow
        {...props}
        title={`¿Eliminar el presupuesto de ${category}?`}
        body="Se elimina de todos los meses y no se puede recuperar."
      />
    );
  }

  return Option.match(drafted, {
    onNone: () => <></>,
    onSome: (group) =>
      window === "currency" ? (
        <CurrencyWindow
          {...props}
          drafted={group}
          onClose={() => props.onOpenWindow("new-group")}
        />
      ) : (
        <GroupForm
          {...props}
          drafted={group}
          title="Nuevo grupo"
          choosesCurrency={Option.isNone(props.editor.original)}
          save={newGroup}
          footer={null}
        />
      ),
  });
};

const groupDeletion = (count: number): string =>
  count === 1
    ? "Su presupuesto se elimina de todos los meses y no se puede recuperar."
    : `Sus ${count} presupuestos se eliminan de todos los meses y no se pueden recuperar.`;

type OpenedGroupWindowProps = GroupDraftProps &
  Readonly<{
    window: BudgetWindow;
    currencyChange: BudgetEditing["currencyChange"];
    count: number;
    onDelete: () => void;
  }>;

const DeleteGroup = ({ onPress }: Readonly<{ onPress: () => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <Control
      testID="delete-group"
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: control.minimumHeight,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? palette.secondaryPressed : "transparent",
      })}
    >
      <Text variant="label" tone="primary" style={{ color: palette.errorForeground }}>
        Eliminar grupo
      </Text>
    </Control>
  );
};

const currencyNotChanged = "No pudimos cambiar la moneda.";

const currencyFailures: Readonly<
  Record<BudgetEditing["currencyChange"], Option.Option<ConfirmationFailure>>
> = {
  Idle: Option.none(),
  Sending: Option.none(),
  Failed: Option.some({
    title: currencyNotChanged,
    body: "Revisa tu conexión e inténtalo de nuevo.",
  }),
  Refused: Option.some({
    title: currencyNotChanged,
    body: "Tus presupuestos cambiaron. Cancela y vuelve a intentarlo.",
  }),
};

const savedGroup = { testID: "save-group", label: "Guardar" };

export const OpenedGroupWindow = ({
  window,
  currencyChange,
  count,
  onDelete,
  ...props
}: OpenedGroupWindowProps): JSX.Element => {
  const { drafted, covered, onSaveGroup, onOpenWindow } = props;
  const backToGroup = (): void => onOpenWindow("group-settings");

  if (window === "group-settings") {
    return (
      <GroupForm
        {...props}
        title="Grupo"
        choosesCurrency
        save={savedGroup}
        footer={<DeleteGroup onPress={() => onOpenWindow("delete-group")} />}
      />
    );
  }

  if (window === "currency") {
    return <CurrencyWindow {...props} onClose={backToGroup} />;
  }

  if (window === "confirm-currency") {
    return (
      <Confirmation
        title={`¿Cambiar la moneda a ${drafted.currency}?`}
        body={Option.some(drafted.change)}
        accept="Cambiar"
        kind="primary"
        busy={currencyChange === "Sending"}
        failure={currencyFailures[currencyChange]}
        covered={covered}
        onAnswer={(accepted) => (accepted ? onSaveGroup() : backToGroup())}
      />
    );
  }

  if (window === "delete-group") {
    return (
      <DeletionWindow
        {...{ covered, onDelete }}
        title="¿Eliminar este grupo?"
        body={groupDeletion(count)}
        onClose={backToGroup}
      />
    );
  }

  return <></>;
};
