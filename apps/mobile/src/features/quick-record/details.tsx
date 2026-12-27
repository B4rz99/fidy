import {
  type Category,
  maximumCounterpartyLength,
  maximumTransactionNotesLength,
} from "@fidy/server/client";
import { Option } from "effect";
import { type JSX, useState } from "react";
import { TextInput, View } from "react-native";
import { focusInput } from "@/ui/focus-input";
import { NoticeView } from "@/ui/notice";
import { Popup } from "@/ui/popup";
import { usePalette } from "@/ui/theme";
import { rounded, spacing, typography } from "@/ui/tokens";
import { Calendar } from "./calendar";
import { CategoryPills } from "./category-pills";
import type { Day, Detail, Draft, DraftChanges } from "./contract";
import { automatic, detailLabels } from "./presentation";

const focusRing = 2;

const fieldPadding = 11;

const DetailInput = ({
  label,
  initial,
  lines,
  maxLength,
  onChange,
}: Readonly<{
  label: string;
  initial: string;
  lines: number;
  maxLength: number;
  onChange: (text: string) => void;
}>): JSX.Element => {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);

  return (
    <View
      collapsable={false}
      style={{
        borderRadius: rounded.control,
        outlineColor: palette.focus,
        outlineStyle: "solid",
        outlineWidth: focused ? focusRing : 0,
        outlineOffset: focusRing,
      }}
    >
      <TextInput
        accessibilityLabel={label}
        ref={focusInput}
        multiline
        defaultValue={initial}
        maxLength={maxLength}
        submitBehavior={lines === 1 ? "blurAndSubmit" : "newline"}
        returnKeyType={lines === 1 ? "done" : "default"}
        selectionColor={palette.primaryPressed}
        onChangeText={onChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={{
          minHeight: lines * typography.body.lineHeight + 2 * (fieldPadding + 1),
          paddingVertical: fieldPadding,
          paddingHorizontal: spacing.md,
          borderRadius: rounded.control,
          borderWidth: 1,
          borderColor: palette.borderControl,
          backgroundColor: palette.canvas,
          color: palette.text,
          fontFamily: typography.body.fontFamily,
          fontSize: typography.body.fontSize,
          textAlignVertical: "top",
        }}
      />
    </View>
  );
};

const notesLines = 5;

type DetailBodyProps = Readonly<{
  detail: Detail;
  draft: Draft;
  categories: ReadonlyArray<Category>;
  categoriesFailed: boolean;
  offersAutomatic: boolean;
  today: Day;
  onEdit: (changes: DraftChanges) => void;
  onClose: () => void;
}>;

const detailBodies: Readonly<Record<Detail, (props: DetailBodyProps) => JSX.Element>> = {
  day: ({ draft, today, onEdit }) => (
    <Calendar
      day={Option.getOrElse(draft.day, () => today)}
      today={today}
      onChoose={(day) => onEdit({ day: Option.some(day) })}
    />
  ),
  category: ({ draft, categories, categoriesFailed, offersAutomatic, onEdit, onClose }) => (
    <View style={{ gap: spacing.md }}>
      <CategoryPills
        none={offersAutomatic ? Option.some({ text: automatic, tone: "butter" }) : Option.none()}
        chosen={draft.category}
        categories={categories}
        onChoose={(category) => {
          onEdit({ category });
          onClose();
        }}
      />
      {categoriesFailed ? (
        <NoticeView
          tone="error"
          title="No pudimos cargar las categorías"
          body="Revisa tu conexión y vuelve a abrir esta ventana."
        />
      ) : null}
    </View>
  ),
  counterparty: ({ draft, onEdit }) => (
    <DetailInput
      label={detailLabels.counterparty}
      initial={draft.counterparty}
      lines={1}
      maxLength={maximumCounterpartyLength}
      onChange={(counterparty) => onEdit({ counterparty })}
    />
  ),
  notes: ({ draft, onEdit }) => (
    <DetailInput
      label={detailLabels.notes}
      initial={draft.notes}
      lines={notesLines}
      maxLength={maximumTransactionNotesLength}
      onChange={(notes) => onEdit({ notes })}
    />
  ),
};

export const DetailPopup = ({
  covered,
  ...props
}: DetailBodyProps & Readonly<{ covered: boolean }>): JSX.Element => {
  const { detail, draft, today, onEdit, onClose } = props;

  const acceptShown = (): void => {
    if (detail === "day" && Option.isNone(draft.day)) onEdit({ day: Option.some(today) });

    onClose();
  };

  return (
    <Popup title={detailLabels[detail]} covered={covered} onDone={acceptShown} onClose={onClose}>
      {detailBodies[detail](props)}
    </Popup>
  );
};
