import {
  type Category,
  maximumCounterpartyLength,
  maximumTransactionNotesLength,
} from "@fidy/server/client";
import { Option } from "effect";
import type { JSX } from "react";
import { View } from "react-native";
import { NoticeView } from "@/ui/notice";
import { Popup } from "@/ui/popup";
import { TextField } from "@/ui/text-field";
import { spacing } from "@/ui/tokens";
import { Calendar } from "./calendar";
import { CategoryPills } from "./category-pills";
import type { Day, Detail, Draft, DraftChanges } from "./contract";
import { automatic, detailLabels } from "./presentation";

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
    <TextField
      label={detailLabels.counterparty}
      initial={draft.counterparty}
      lines={1}
      maxLength={maximumCounterpartyLength}
      onChange={(counterparty) => onEdit({ counterparty })}
    />
  ),
  notes: ({ draft, onEdit }) => (
    <TextField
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
