import type { Category } from "@fidy/server/client";
import { Option } from "effect";
import type { JSX } from "react";
import { View, useWindowDimensions } from "react-native";
import type { Day, Detail, DraftChanges } from "@/features/quick-record/contract";
import { DirectionToggle, DraftForm } from "@/features/quick-record/feature";
import { screenPadding } from "@/ui/brand-screen";
import { ArrowLeftIcon, DeleteIcon } from "@/ui/icon";
import { IconButton } from "@/ui/icon-button";
import { Confirmation, type ConfirmationFailure } from "@/ui/popup";
import { control, spacing } from "@/ui/tokens";
import type { OpenedCorrection, Question } from "./correction";

export type CorrectionScreenProps = Readonly<{
  correction: OpenedCorrection;
  changed: boolean;
  warning: string;
  categories: ReadonlyArray<Category>;
  today: Day;
  covered: boolean;
  onEdit: (changes: DraftChanges) => void;
  onOpenDetail: (detail: Option.Option<Detail>) => void;
  onSave: () => void;
  onBack: () => void;
  onAskDeletion: () => void;
  onAnswer: (accepted: boolean) => void;
}>;

const headerFixedWidth = 2 * (screenPadding + control.minimumHeight + spacing.sm);

const directionsWidth = 170;

const Header = ({
  correction: { draft },
  onEdit,
  onBack,
  onAskDeletion,
}: Pick<
  CorrectionScreenProps,
  "correction" | "onEdit" | "onBack" | "onAskDeletion"
>): JSX.Element => {
  const { width, fontScale } = useWindowDimensions();
  const stacked = width < headerFixedWidth + directionsWidth * fontScale;

  const directions = (
    <DirectionToggle chosen={draft.direction} onChoose={(direction) => onEdit({ direction })} />
  );

  return (
    <View style={{ gap: spacing.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <IconButton
          testID="back"
          label="Volver a Movimientos"
          icon={ArrowLeftIcon}
          onPress={onBack}
        />
        <View style={{ flex: 1 }}>{stacked ? null : directions}</View>
        <IconButton testID="delete" label="Eliminar" icon={DeleteIcon} onPress={onAskDeletion} />
      </View>
      {stacked ? directions : null}
    </View>
  );
};

const deletionFailures: Partial<Record<Question, ConfirmationFailure>> = {
  DeletionFailed: {
    title: "No pudimos eliminar el movimiento",
    body: "Revisa tu conexión e inténtalo de nuevo.",
  },
  DeletionRefused: {
    title: "No pudimos eliminar el movimiento",
    body: "Está vinculado con otro movimiento.",
  },
};

const QuestionPopup = ({
  correction: { question },
  warning,
  covered,
  onAnswer,
}: Pick<CorrectionScreenProps, "correction" | "warning" | "covered" | "onAnswer">): JSX.Element =>
  Option.match(question, {
    onNone: () => <></>,
    onSome: (asked) =>
      asked === "Discard" ? (
        <Confirmation
          title="¿Descartar los cambios?"
          body={Option.none()}
          accept="Descartar"
          kind="destructive"
          busy={false}
          failure={Option.none()}
          covered={covered}
          onAnswer={onAnswer}
        />
      ) : (
        <Confirmation
          title="¿Eliminar este movimiento?"
          body={Option.some(warning)}
          accept="Eliminar"
          kind="destructive"
          busy={asked === "Deleting"}
          failure={Option.fromUndefinedOr(deletionFailures[asked])}
          covered={covered}
          onAnswer={onAnswer}
        />
      ),
  });

export const CorrectionScreen = (props: CorrectionScreenProps): JSX.Element => {
  const { correction, categories, today, covered, onEdit, onOpenDetail } = props;
  const { draft, opened, missingAmount, transaction } = correction;

  return (
    <View style={{ flex: 1 }}>
      <DraftForm
        {...{ draft, opened, missingAmount, categories, today, covered, onEdit, onOpenDetail }}
        testID="correction"
        header={<Header {...props} />}
        currency={transaction.money.currency}
        categoriesFailed={false}
        offersAutomatic={false}
        submit={{
          testID: "save",
          label: "Guardar",
          disabled: !props.changed,
          onPress: props.onSave,
        }}
      />
      <QuestionPopup {...props} />
    </View>
  );
};
