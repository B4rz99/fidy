import { Match, Option, Predicate } from "effect";
import type { FileSource, Recorded, Upload, UploadFailure, UploadOutcome } from "./contract";

const counted = (count: number, one: string, many: string): string =>
  `${count.toLocaleString("es-CO")} ${count === 1 ? one : many}`;

export const recordedTitle = (count: number): string =>
  counted(count, "movimiento registrado", "movimientos registrados");

export const arrivalTitle = ({
  recorded,
  toReview,
}: Pick<typeof Recorded.Type, "recorded" | "toReview">): string =>
  recorded === 0 && toReview > 0
    ? counted(toReview, "movimiento por revisar", "movimientos por revisar")
    : recordedTitle(recorded);

export const partialWarning = (outcome: UploadOutcome): Option.Option<string> =>
  Predicate.isTagged(outcome, "Recorded") && outcome.isPartial
    ? Option.some("No pudimos leer el resto")
    : Option.none();

export const readingTitle = (source: FileSource): string =>
  source === "statement" ? "Leyendo el extracto" : "Leyendo el recibo";

export const reviewAction = (count: number): string => `Revisar ${count.toLocaleString("es-CO")}`;

const failureTitles: Readonly<Record<Exclude<UploadFailure, "Unavailable">, string>> = {
  SeveralMovements: "La foto muestra varios movimientos",
  UnreadablePhoto: "No pudimos leer un recibo en la foto",
  UnreadableFile: "No pudimos leer el archivo",
  PhotosSpent: "Ya usaste tus fotos gratis de este mes",
  StatementSpent: "Ya usaste tu extracto gratis",
};

export const failureTitle = ({
  source,
  reason,
}: Readonly<{ source: FileSource; reason: UploadFailure }>): string => {
  if (reason !== "Unavailable") return failureTitles[reason];

  return source === "statement" ? "No pudimos leer el archivo" : "No pudimos leer la foto";
};

export const delayedTitle = (source: FileSource): string =>
  source === "statement" ? "Fidy sigue leyendo el archivo" : "Fidy sigue leyendo la foto";

export type Recovery = "Otra foto" | "Elegir otro" | "Reintentar" | "None";

export const recoveries: Readonly<Record<UploadFailure, Recovery>> = {
  SeveralMovements: "Otra foto",
  UnreadablePhoto: "Otra foto",
  UnreadableFile: "Elegir otro",
  Unavailable: "Reintentar",
  PhotosSpent: "None",
  StatementSpent: "None",
};

export const recoveryOf = (outcome: UploadOutcome): Recovery =>
  Match.value(outcome).pipe(
    Match.withReturnType<Recovery>(),
    Match.tagsExhaustive({
      Reading: () => "None",
      Recorded: () => "None",
      Delayed: () => "Reintentar",
      Failed: ({ reason }) => recoveries[reason],
    })
  );

export const shownName = ({ source, name }: Pick<Upload, "source" | "name">): string =>
  source === "statement" ? name : "";
