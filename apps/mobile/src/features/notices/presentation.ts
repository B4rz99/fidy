import type { Category, ListedNotice } from "@fidy/server/client";
import { ManualForwardResult, ReadableNotice } from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { Array as Arr, type DateTime, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { dayAt, groupByDay } from "@/features/quick-record/contract";
import { quickRecordAtom, todayAtom } from "@/features/quick-record/model";
import type { SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import type { NoticeAction, NoticeCard, NoticesView } from "./contract";
import { noticesRecordAtom, unseenIds } from "./state";

type Shown = Readonly<{
  user: SignedInUser;
  today: string;
  categories: ReadonlyArray<Category>;
  newIds: ReadonlyArray<string>;
}>;

type Wording = Readonly<{ text: string; action: Option.Option<NoticeAction> }>;

type Expense = Omit<typeof ManualForwardResult.cases.Duplicate.Type, "_tag">;

const expenseText = ({ money, counterparty }: Expense, { user: { locale } }: Shown): string =>
  formatMoneyWithCode({ money, locale }) +
  Option.match(counterparty, { onNone: () => "", onSome: (name) => ` en ${name}` });

const categoryText = (id: string, { categories }: Shown): string =>
  Arr.findFirst(categories, (category) => category.id === id).pipe(
    Option.match({ onNone: () => "", onSome: ({ label }) => ` (${label})` })
  );

const forwardWording = (outcome: ManualForwardResult, shown: Shown): Wording =>
  ManualForwardResult.match(outcome, {
    Captured: (captured): Wording => ({
      text: `Registré ${expenseText(captured, shown)}${categoryText(captured.categoryId, shown)}, del correo que reenviaste. Para que los próximos se registren solos, activa el reenvío automático en Gmail.`,
      action: Option.some("GmailGuide"),
    }),
    Duplicate: (duplicate): Wording => ({
      text: `El gasto de ${expenseText(duplicate, shown)} ya estaba registrado, así que no lo registré otra vez.`,
      action: Option.none(),
    }),
    NeedsReview: (): Wording => ({
      text: "Recibí tu correo, pero no pude registrarlo automáticamente, así que lo dejé en Por revisar.",
      action: Option.some("Review"),
    }),
  });

const wordingOf = (notice: ReadableNotice, shown: Shown): Wording =>
  ReadableNotice.match(notice, {
    Welcome: (): Wording => ({
      text: "¡Listo! Ya tienes tu cuenta en Fidy. Cuéntame tus gastos como se los contarías a un amigo y yo los registro. Prueba: «almuerzo 25 mil».",
      action: Option.none(),
    }),
    ForwardingAddress: ({ address }): Wording => ({
      text: `Tu dirección de reenvío es ${address}. Reenvía ahí los correos de tu banco.`,
      action: Option.some("GmailGuide"),
    }),
    ManualForwardOutcome: ({ outcome }) => forwardWording(outcome, shown),
    UnsupportedSender: (): Wording => ({
      text: "Recibí el correo que reenviaste, pero todavía no reconozco correos de ese remitente, así que no lo guardé.",
      action: Option.some("SupportedBanks"),
    }),
    GmailForwardingVerified: (): Wording => ({
      text: "El reenvío de Gmail quedó confirmado. Ahora registro los correos de tu banco apenas lleguen.",
      action: Option.none(),
    }),
    ProviderLinkReminder: (): Wording => ({
      text: "Tu periodo de prueba está por terminar. Vincula Google o Microsoft en app.fidyapp.com para recuperar tu cuenta si cambias o pierdes tu WhatsApp.",
      action: Option.none(),
    }),
    SupportedSendersChanged: (): Wording => ({
      text: "Cambiaron los remitentes que reconozco. Para que los correos de tu banco se sigan registrando solos, actualiza tu filtro de Gmail.",
      action: Option.some("GmailGuide"),
    }),
    OAuthConnectionExpiring: (): Wording => ({
      text: "La conexión de uno de tus agentes con Fidy está por vencer. Para seguir usándolo, vuelve a conectarlo desde ese agente.",
      action: Option.none(),
    }),
    TrialPeriodEnding: (): Wording => ({
      text: "Tu periodo de prueba de Fidy termina en menos de un día.",
      action: Option.none(),
    }),
    CaptureNeedsReview: (): Wording => ({
      text: "Recibí un correo de tu banco, pero no pude registrarlo con certeza, así que lo dejé en Por revisar.",
      action: Option.some("Review"),
    }),
  });

const timeText = (instant: DateTime.Utc, { user: { locale, timeZone } }: Shown): string =>
  new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone })
    .format(instant.epochMilliseconds)
    .replaceAll(/\s/gu, " ")
    .replace(/([ap])\.\s?m\./u, "$1. m.");

const cardOf = ({ id, notice, announcedAt }: ListedNotice, shown: Shown): NoticeCard => ({
  id,
  ...wordingOf(notice, shown),
  time: timeText(announcedAt, shown),
  isNew: shown.newIds.includes(id),
});

const byDay = (notices: ReadonlyArray<ListedNotice>, shown: Shown): NoticesView["days"] =>
  groupByDay({
    entries: notices,
    dayOf: ({ announcedAt }) => dayAt({ instant: announcedAt, timeZone: shown.user.timeZone }),
    today: shown.today,
  }).map(({ label, entries }) => ({
    label,
    cards: entries.map((notice) => cardOf(notice, shown)),
  }));

export const noticesViewAtom = Atom.make((get): Option.Option<NoticesView> => {
  const session = get(sessionAtom);

  if (!Predicate.isTagged(session, "SignedIn")) return Option.none();

  const record = get(noticesRecordAtom);

  const shown: Shown = {
    user: session.user,
    today: get(todayAtom),
    categories: get(quickRecordAtom).categories,
    newIds: record.newIds,
  };

  return Option.some({
    unseen: unseenIds(record).length,
    latest: Option.map(Arr.head(record.notices), ({ notice }) => wordingOf(notice, shown).text),
    days: byDay(record.notices, shown),
  });
});
