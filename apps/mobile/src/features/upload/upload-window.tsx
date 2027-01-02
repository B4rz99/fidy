import { Option, Predicate } from "effect";
import type { JSX } from "react";
import { ActivityIndicator, View } from "react-native";
import { TransactionFacts } from "@/features/transactions/feature";
import type { FeedRow } from "@/features/transactions/contract";
import { Button } from "@/ui/button";
import { Control } from "@/ui/control";
import { CameraIcon, FileIcon, ImageIcon } from "@/ui/icon";
import { ActionPopup, PopupBody, PopupList } from "@/ui/popup";
import { Retry } from "@/ui/retry";
import { Text } from "@/ui/text";
import { usePalette } from "@/ui/theme";
import { control, spacing } from "@/ui/tokens";
import type { FileSource, MovementsListed, UploadMovements } from "./contract";
import { recordedTitle, reviewAction } from "./presentation";

type WindowProps = Readonly<{ covered: boolean; onClose: () => void }>;

type PickingProps = WindowProps & Readonly<{ onGone: Option.Option<() => void> }>;

const optionIconSize = 24;

const options: ReadonlyArray<
  Readonly<{ source: FileSource; label: string; icon: typeof FileIcon }>
> = [
  { source: "statement", label: "Extracto en Excel o CSV", icon: FileIcon },
  { source: "camera", label: "Tomar foto de un recibo", icon: CameraIcon },
  { source: "photo", label: "Elegir foto de un recibo", icon: ImageIcon },
];

export const SourcesPopup = ({
  onChoose,
  ...window
}: PickingProps & Readonly<{ onChoose: (source: FileSource) => void }>): JSX.Element => {
  const palette = usePalette();

  return (
    <ActionPopup
      closable
      {...window}
      title="Subir"
      warning={Option.none()}
      done="Cancelar"
      footer={null}
      onDone={window.onClose}
    >
      <PopupBody>
        <View style={{ borderBottomWidth: 1, borderColor: palette.border }}>
          {options.map(({ source, label, icon: Icon }) => (
            <Control
              key={source}
              testID={`upload-${source}`}
              accessibilityRole="button"
              onPress={() => onChoose(source)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: spacing.md,
                minHeight: control.recordRowHeight,
                paddingVertical: spacing.sm,
                borderTopWidth: 1,
                borderColor: palette.border,
                backgroundColor: pressed ? palette.secondaryPressed : "transparent",
              })}
            >
              <Icon size={optionIconSize} color={palette.text} />
              <Text variant="label" tone="primary" style={{ flex: 1 }}>
                {label}
              </Text>
            </Control>
          ))}
        </View>
      </PopupBody>
    </ActionPopup>
  );
};

export const CameraDeniedPopup = ({
  onChoosePhoto,
  onOpenSettings,
  ...window
}: PickingProps &
  Readonly<{ onChoosePhoto: () => void; onOpenSettings: () => void }>): JSX.Element => (
  <ActionPopup
    closable
    {...window}
    title="Fidy no tiene permiso para usar la cámara"
    warning={Option.none()}
    done="Cancelar"
    footer={null}
    onDone={window.onClose}
  >
    <PopupBody>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
        <View style={{ flexGrow: 1 }}>
          <Button
            testID="choose-photo"
            kind="outline"
            label="Elegir foto"
            onPress={onChoosePhoto}
          />
        </View>
        <View style={{ flexGrow: 1 }}>
          <Button
            testID="open-settings"
            kind="primary"
            label="Abrir Ajustes"
            onPress={onOpenSettings}
          />
        </View>
      </View>
    </PopupBody>
  </ActionPopup>
);

const Awaited = ({
  failed,
  onRetry,
}: Readonly<{ failed: boolean; onRetry: () => void }>): JSX.Element => {
  const { text } = usePalette();

  return failed ? (
    <Retry title="No pudimos cargar tus movimientos." onRetry={onRetry} />
  ) : (
    <ActivityIndicator accessibilityLabel="Cargando movimientos" color={text} />
  );
};

const RecordedRow = ({ row, isLast }: Readonly<{ row: FeedRow; isLast: boolean }>): JSX.Element => (
  <View
    accessible
    style={{
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      minHeight: control.recordRowHeight,
      paddingVertical: spacing.sm,
      borderTopWidth: 1,
      borderBottomWidth: isLast ? 1 : 0,
      borderColor: usePalette().border,
    }}
  >
    <TransactionFacts row={row} />
  </View>
);

const RecordedList = ({
  movements,
  rows,
  onLoadMore,
}: Readonly<{
  movements: typeof MovementsListed.Type;
  rows: ReadonlyArray<FeedRow>;
  onLoadMore: () => void;
}>): JSX.Element => (
  <PopupList
    data={rows}
    keyExtractor={(row) => row.id}
    onEndReached={() => {
      if (!movements.moreFailed) onLoadMore();
    }}
    ListFooterComponent={
      Option.isNone(movements.cursor) ? (
        <></>
      ) : (
        <View style={{ paddingTop: spacing.md }}>
          <Awaited failed={movements.moreFailed} onRetry={onLoadMore} />
        </View>
      )
    }
    renderItem={({ item, index }) => <RecordedRow row={item} isLast={index === rows.length - 1} />}
  />
);

export const RecordedPopup = ({
  recorded,
  toReview,
  movements,
  rows,
  onReview,
  onRetry,
  onLoadMore,
  ...window
}: WindowProps &
  Readonly<{
    recorded: number;
    warning: Option.Option<string>;
    toReview: number;
    movements: UploadMovements;
    rows: ReadonlyArray<FeedRow>;
    onReview: () => void;
    onRetry: () => void;
    onLoadMore: () => void;
  }>): JSX.Element => (
  <ActionPopup
    closable
    {...window}
    title={recordedTitle(recorded)}
    done="Listo"
    onDone={window.onClose}
    onGone={Option.none()}
    footer={
      toReview === 0 ? null : (
        <Button
          testID="review-upload"
          kind="primary"
          label={reviewAction(toReview)}
          onPress={onReview}
        />
      )
    }
  >
    {Predicate.isTagged(movements, "Listed") ? (
      <RecordedList movements={movements} rows={rows} onLoadMore={onLoadMore} />
    ) : (
      <PopupBody>
        <Awaited failed={Predicate.isTagged(movements, "Failed")} onRetry={onRetry} />
      </PopupBody>
    )}
  </ActionPopup>
);
