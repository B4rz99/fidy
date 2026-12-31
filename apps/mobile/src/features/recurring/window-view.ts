import type {
  ListedRecurringSeries,
  RecurringOccurrence,
  RecurringPlanInput,
} from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { Array as Arr, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { type Day, dayAt, dayOfYear, weekdayName } from "@/features/quick-record/contract";
import { todayAtom } from "@/features/quick-record/model";
import { presentFeedRows } from "@/features/transactions/contract";
import type { SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import type { RecurringEditing, RecurringReady, RecurringWindowView } from "./contract";
import { moneyLeft, takesTransaction, unmarkedPayment } from "./edits";
import { hasMarks } from "./form";
import { monthDaysText, statusLabels } from "./labels";
import { basePlan, isFollowed, paymentIn, undecidedSeries } from "./plan";
import { amountOf, labelOf, statusOf } from "./presentation";
import { recurringEditingAtom, shownRecurringAtom, unsavedPaymentsAtom } from "./state";

type Schedule = Pick<RecurringPlanInput, "frequency" | "monthDays" | "firstDate">;

const dayNumber = (day: Day): string => String(Number(day.slice("YYYY-MM-".length)));

const repeatLabels: Readonly<Record<Schedule["frequency"], (schedule: Schedule) => string>> = {
  weekly: ({ firstDate }) => `Cada ${weekdayName(firstDate)}`,
  fortnightly: ({ firstDate }) => `Cada 2 semanas, el ${weekdayName(firstDate)}`,
  "twice-monthly": ({ firstDate, monthDays = [Number(dayNumber(firstDate)), "last"] }) =>
    `${monthDaysText({ monthDays, last: "último día" })} de cada mes`,
  monthly: ({ firstDate }) => `Cada mes, el ${dayNumber(firstDate)}`,
  quarterly: ({ firstDate }) => `Cada 3 meses, el ${dayNumber(firstDate)}`,
  "half-yearly": ({ firstDate }) => `Cada 6 meses, el ${dayNumber(firstDate)}`,
  yearly: ({ firstDate }) => `Cada año, el ${dayOfYear(firstDate)}`,
};

const repeatLabel = (schedule: Schedule): string => repeatLabels[schedule.frequency](schedule);

type Presented = Readonly<{
  state: RecurringReady;
  today: Day;
  user: SignedInUser;
  candidates: RecurringEditing["candidates"];
  unsaved: ReadonlySet<string>;
}>;

const movementLabel = (
  { fulfillments, plan }: RecurringOccurrence,
  { state: { linked }, today }: Presented
): Option.Option<string> =>
  Option.map(Arr.last(fulfillments), ({ transactionId, actualDate, automatic }) => {
    if (transactionId === undefined && automatic !== true) return "Ninguno";

    const name =
      automatic === true
        ? Option.fromUndefinedOr(plan.counterparty)
        : Option.flatMap(
            Option.fromUndefinedOr(linked.find(({ id }) => id === transactionId)),
            ({ counterparty }) => counterparty
          );

    return [...Option.toArray(name), labelOf({ day: actualDate, today })].join(", ");
  });

const lastFact = (
  item: RecurringOccurrence,
  presented: Presented
): Option.Option<RecurringWindowView["facts"][number]> =>
  item.status === "partial"
    ? Option.map(moneyLeft(item), (money) => ({
        label: "Falta",
        value: formatMoneyWithCode({ money, locale: presented.user.locale }),
      }))
    : Option.map(movementLabel(item, presented), (value) => ({ label: "Movimiento", value }));

const paymentWindow = (
  key: string,
  item: RecurringOccurrence,
  presented: Presented
): RecurringWindowView => {
  const { state, today, user, candidates, unsaved } = presented;
  const { document, series } = state;

  const facts = [
    { label: "Fecha", value: labelOf({ day: item.expectedDate, today }) },
    { label: "Se repite", value: repeatLabel(basePlan({ document, item })) },
    { label: "Estado", value: statusLabels[statusOf({ item, today, unsaved })] },
    ...Option.toArray(lastFact(item, presented)),
  ];

  return {
    key,
    name: item.plan.name,
    kind: item.plan.kind,
    amount: Option.match(amountOf(item), {
      onNone: () => "Por confirmar",
      onSome: (money) => formatMoneyWithCode({ money, locale: user.locale }),
    }),
    facts,
    canMark: item.status !== "completed",
    takesTransaction: takesTransaction(item),
    canUnmark: Option.isSome(unmarkedPayment({ fulfillments: item.fulfillments, series })),
    canStop: isFollowed({ document, planId: item.planId }),
    marksWithoutTransaction: Option.isSome(moneyLeft(item)) || hasMarks(item),
    candidates: presentFeedRows({
      transactions: candidates,
      categories: state.categories,
      user,
    }),
  };
};

const detectedWindow = (
  { id, counterparty, money, firstOccurredAt, lastOccurredAt }: ListedRecurringSeries,
  { today, user: { timeZone, locale } }: Presented
): RecurringWindowView => {
  const first = dayAt({ instant: firstOccurredAt, timeZone });
  const last = dayAt({ instant: lastOccurredAt, timeZone });

  return {
    key: id,
    name: counterparty,
    kind: "expense",
    amount: formatMoneyWithCode({ money, locale }),
    facts: [
      { label: "Se repite", value: repeatLabel({ frequency: "monthly", firstDate: last }) },
      { label: "Primer cobro", value: labelOf({ day: first, today }) },
      { label: "Último cobro", value: labelOf({ day: last, today }) },
    ],
    canMark: false,
    takesTransaction: false,
    canUnmark: false,
    canStop: false,
    marksWithoutTransaction: false,
    candidates: [],
  };
};

export const recurringWindowViewAtom = Atom.make((get): Option.Option<RecurringWindowView> => {
  const state = get(shownRecurringAtom);
  const session = get(sessionAtom);
  const today = get(todayAtom);

  if (!Predicate.isTagged(state, "Ready") || !Predicate.isTagged(session, "SignedIn")) {
    return Option.none();
  }

  const { opened, candidates } = get(recurringEditingAtom);
  const unsaved = get(unsavedPaymentsAtom);
  const presented = { state, today, user: session.user, candidates, unsaved };

  return Option.flatMap(opened, ({ window, key }) =>
    window === "detected"
      ? Option.fromUndefinedOr(undecidedSeries(state).find(({ id }) => id === key)).pipe(
          Option.map((series) => detectedWindow(series, presented))
        )
      : Option.map(paymentIn({ state, key }), (item) => paymentWindow(key, item, presented))
  );
});
