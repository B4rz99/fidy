import type { Category } from "@fidy/server/client";
import { Option } from "effect";
import type { JSX } from "react";
import { View } from "react-native";
import { AmountForm, DetailRow } from "@/features/quick-record/feature";
import { categoryEmoji } from "@/ui/category-tone";
import { ArrowLeftIcon, DeleteIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control } from "@/ui/tokens";
import type {
  BudgetChanges,
  BudgetEditor,
  BudgetEditorView,
  BudgetGroupChanges,
  BudgetGroupDraftView,
  BudgetWindow,
} from "./contract";
import { EditorWindow } from "./windows";

export type BudgetEditorScreenProps = Readonly<{
  editor: BudgetEditor;
  view: BudgetEditorView;
  window: Option.Option<BudgetWindow>;
  drafted: Option.Option<BudgetGroupDraftView>;
  categories: ReadonlyArray<Category>;
  covered: boolean;
  onEdit: (changes: BudgetChanges) => void;
  onOpenWindow: (window: Option.Option<BudgetWindow>) => void;
  onEditGroup: (changes: BudgetGroupChanges) => void;
  onSaveGroup: () => void;
  onOpenMovements: () => void;
  onSave: () => void;
  onDelete: () => void;
  onBack: () => void;
}>;

const unchosen = "Elegir";

const categoryIn = ({
  editor: { category },
  categories,
}: Pick<BudgetEditorScreenProps, "editor" | "categories">): Option.Option<Category> =>
  Option.flatMap(category, (id) =>
    Option.fromUndefinedOr(categories.find((each) => each.id === id))
  );

const shownCategory = ({ id, label }: Category): string => `${categoryEmoji(id)} ${label}`;

const Header = (props: BudgetEditorScreenProps): JSX.Element => {
  const { editor, onBack, onOpenWindow } = props;
  const isNew = Option.isNone(editor.original);

  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <IconButton testID="back" label="Volver" icon={ArrowLeftIcon} onPress={onBack} />
      <Text
        variant="sectionTitle"
        tone="primary"
        accessibilityRole="header"
        style={{ flex: 1, textAlign: "center" }}
      >
        {isNew
          ? "Nuevo presupuesto"
          : Option.match(categoryIn(props), { onNone: () => "", onSome: shownCategory })}
      </Text>
      {isNew ? (
        <View style={{ width: control.minimumHeight }} />
      ) : (
        <IconButton
          testID="delete"
          label="Eliminar"
          icon={DeleteIcon}
          onPress={() => onOpenWindow(Option.some("delete-budget"))}
        />
      )}
    </View>
  );
};

const Rows = (props: BudgetEditorScreenProps): JSX.Element => {
  const { editor, view, onOpenWindow, onOpenMovements } = props;
  const isNew = Option.isNone(editor.original);

  return (
    <View style={{ borderBottomWidth: 1, borderColor: usePalette().border }}>
      <DetailRow label="Mes" value={view.month} kind="fixed" />
      {isNew ? (
        <DetailRow
          label="Categoría"
          value={Option.match(categoryIn(props), { onNone: () => unchosen, onSome: shownCategory })}
          kind="field"
          onPress={() => onOpenWindow(Option.some("category"))}
        />
      ) : null}
      <DetailRow
        label="Grupo"
        value={Option.match(editor.group, { onNone: () => unchosen, onSome: ({ name }) => name })}
        kind="field"
        onPress={() => onOpenWindow(Option.some("group"))}
      />
      {isNew ? null : (
        <DetailRow
          label="Gastado"
          value={Option.getOrElse(view.spent, () => "")}
          kind="link"
          onPress={onOpenMovements}
        />
      )}
    </View>
  );
};

export const BudgetEditorScreen = (props: BudgetEditorScreenProps): JSX.Element => {
  const { editor, view, window, drafted, covered, onEdit, onOpenWindow, onSave, onDelete } = props;
  const { onEditGroup, onSaveGroup } = props;

  return (
    <View style={{ flex: 1, backgroundColor: usePalette().canvas }}>
      <AmountForm
        testID="budget-editor"
        header={<Header {...props} />}
        amount={editor.amount}
        currency={editor.currency}
        insteadOfAmount={Option.none()}
        missingAmount={false}
        rows={<Rows {...props} />}
        submit={{
          testID: "save-budget",
          label: "Guardar",
          disabled: !view.canSave,
          onPress: onSave,
        }}
        onType={(amount) => onEdit({ amount })}
      />
      {Option.match(window, {
        onNone: () => null,
        onSome: (opened) => (
          <EditorWindow
            {...{ editor, view, drafted, covered, onEdit, onEditGroup, onSaveGroup, onDelete }}
            window={opened}
            category={Option.match(categoryIn(props), {
              onNone: () => "",
              onSome: ({ label }) => label,
            })}
            onOpenWindow={(next) => onOpenWindow(Option.some(next))}
            onClose={() => onOpenWindow(Option.none())}
          />
        ),
      })}
    </View>
  );
};
