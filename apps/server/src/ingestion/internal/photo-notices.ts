import { freeAllowanceLimits } from "~/quotas/model.pure";
import { Data, type DateTime, Option } from "effect";
import { TranscriptText } from "~/agent/model.pure";
import type { CategoryId } from "~/categories/model.pure";
import type { UserId } from "~/identity/model.pure";
import type { ReadonlyMoney } from "~/kernel/money.pure";
import { Notice } from "~/notices/model.pure";
import type { TransactionExtraction } from "~/transactions/model.pure";
import {
  formatWhatsAppAmount,
  formatWhatsAppCategory,
  formatWhatsAppLocalDate,
  formatWhatsAppMoney,
} from "~/whatsapp/operations";
import { stageNotice } from "~/whatsapp/whatsapp";
import { echoedCounterparty } from "./counterparty-echo";

export type PhotoAnswer = Data.TaggedEnum<{
  Recorded: { readonly extraction: TransactionExtraction; readonly categoryId: CategoryId };
  NeedsReview: {};
  Several: {};
  Unreadable: {};
  Failed: {};
  Exhausted: { readonly resetsAt: DateTime.Utc };
  HourSpent: {};
}>;

export const PhotoAnswer = Data.taggedEnum<PhotoAnswer>();

export const hourlyPhotoLimit = 50;

const money = (value: ReadonlyMoney): string =>
  value.currency === "COP" ? `$ ${formatWhatsAppAmount(value)}` : formatWhatsAppMoney(value);

const resetDay = (resetsAt: DateTime.Utc): string =>
  formatWhatsAppLocalDate({ date: resetsAt, timeZone: "America/Bogota" }).pipe(
    Option.map((date) => date.replace(/ de \d{4}$/u, "")),
    Option.match({ onNone: () => "el próximo mes", onSome: (day) => `desde el ${day}` })
  );

const answerText = (answer: PhotoAnswer): string =>
  PhotoAnswer.$match(answer, {
    Recorded: ({ extraction, categoryId }) =>
      `Registré ${money(extraction.money)}${echoedCounterparty(extraction.counterparty)}${Option.match(
        formatWhatsAppCategory(categoryId),
        { onNone: () => "", onSome: (label) => ` (${label})` }
      )}.`,
    NeedsReview: () =>
      "Leí tu foto, pero no estoy seguro de todos los datos, así que la dejé en Por revisar. Escríbeme «¿Qué tengo por revisar?» y la completamos aquí.",
    Several: () =>
      "Tu foto muestra varios movimientos y no registré ninguno. Envíame una foto de cada uno. Esta no la conté entre tus fotos gratis.",
    Unreadable: () =>
      "No pude leer un recibo en tu foto y no la conté entre tus fotos gratis. Envíame otra con buena luz y el total visible.",
    Failed: () =>
      "No pude leer tu foto por un problema de nuestro lado y no la conté entre tus fotos gratis. Envíamela otra vez en un rato.",
    Exhausted: ({ resetsAt }) =>
      `Ya usaste tus ${freeAllowanceLimits.media_submission} fotos gratis de este mes. Puedes enviarme más ${resetDay(resetsAt)} o pasar a Pro.`,
    HourSpent: () =>
      `Puedo leer hasta ${hourlyPhotoLimit} fotos por hora. No leí las últimas que enviaste. Envíamelas otra vez dentro de una hora.`,
  });

export const answerPhoto = ({
  user,
  message,
  sentAt,
  answer,
  storage,
}: Readonly<{
  user: UserId;
  message: string;
  sentAt: number;
  answer: PhotoAnswer;
  storage: DurableObjectStorage;
}>): ReturnType<typeof stageNotice> =>
  stageNotice(
    user,
    Notice.cases[PhotoAnswer.$is("HourSpent")(answer) ? "HourlyPhotosSpent" : "PhotoOutcome"].make({
      message,
      askedAt: sentAt,
      text: TranscriptText.make(answerText(answer)),
    }),
    storage
  );
