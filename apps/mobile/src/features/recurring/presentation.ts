import {
  type Currency,
  type ListedRecurringSeries,
  type RecurringOccurrence,
} from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { Array as Arr, BigDecimal, Option, Order, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import {
  type Day,
  dayAt,
  dayBefore,
  dayLabel,
  lastDayOf,
  monthLabel,
} from "@/features/quick-record/contract";
import { todayAtom } from "@/features/quick-record/model";
import type { SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import type {
  RecurringEditing,
  RecurringEntry,
  RecurringFormView,
  RecurringReady,
  RecurringView,
} from "./contract";
import { hasMarks, isSavable } from "./form";
import { categoryOf, occurrenceKey, occurrencesOf, paymentIn, undecidedSeries } from "./plan";
import { recurringEditingAtom, shownRecurringAtom, unsavedPaymentsAtom } from "./state";

type Money = RecurringOccurrence["completed"];

type Presented = Readonly<{
  state: RecurringReady;
  user: SignedInUser;
  today: Day;
  picked: RecurringEditing["picked"];
  unsaved: ReadonlySet<string>;
}>;

const nothing = BigDecimal.make(0n, 0);

export const statusOf = ({
  item,
  today,
  unsaved,
}: Pick<Presented, "today" | "unsaved"> &
  Readonly<{ item: RecurringOccurrence }>): RecurringEntry["status"] => {
  const { status, expectedDate } = item;

  if (unsaved.has(occurrenceKey(item))) return "unsaved";

  if (status === "completed" || status === "partial") return status;

  return expectedDate < today ? "unconfirmed" : "upcoming";
};

export const amountOf = ({ plan, status, completed }: RecurringOccurrence): Option.Option<Money> =>
  status === "completed" ? Option.some(completed) : Option.fromUndefinedOr(plan.money);

const signOf = ({ kind }: RecurringOccurrence["plan"]): string => (kind === "income" ? "+" : "−");

const paymentEntry = (
  item: RecurringOccurrence,
  { user, today, unsaved }: Presented
): RecurringEntry => ({
  key: occurrenceKey(item),
  day: item.expectedDate,
  name: item.plan.name,
  category: categoryOf(item.plan.categoryId),
  amount: Option.match(amountOf(item), {
    onNone: () => "Por confirmar",
    onSome: (money) => `${signOf(item.plan)}${formatMoneyWithCode({ money, locale: user.locale })}`,
  }),
  approximate: item.plan.amountMode === "estimated" && item.status !== "completed",
  status: statusOf({ item, today, unsaved }),
});

const dayIn = (month: string, day: Day): Day => {
  const last = lastDayOf(`${month}-01`);
  const same = `${month}${day.slice(month.length)}`;

  return same < last ? same : last;
};

const detectedEntry = (
  { id, counterparty, money, categoryId, lastOccurredAt }: ListedRecurringSeries,
  { state: { month }, user }: Presented
): RecurringEntry => ({
  key: id,
  day: dayIn(month, dayAt({ instant: lastOccurredAt, timeZone: user.timeZone })),
  name: counterparty,
  category: categoryId,
  amount: `−${formatMoneyWithCode({ money, locale: user.locale })}`,
  approximate: false,
  status: "detected",
});

const totalsOf = (
  items: ReadonlyArray<RecurringOccurrence>,
  { locale }: SignedInUser
): RecurringView["totals"] => {
  const expenses = items.filter(({ plan }) => plan.kind === "expense");

  const shown = (amounts: ReadonlyArray<Money["amount"]>, currency: Currency): string =>
    formatMoneyWithCode({ money: { amount: BigDecimal.sumAll(amounts), currency }, locale });

  return Arr.sort(Arr.dedupe(expenses.map(({ plan }) => plan.currency)), Order.String).map(
    (currency) => {
      const mine = expenses.filter(({ plan }) => plan.currency === currency);

      return {
        currency,
        pending: shown(
          mine.map(({ remaining }) => remaining?.amount ?? nothing),
          currency
        ),
        paid: shown(
          mine.map(({ completed }) => completed.amount),
          currency
        ),
      };
    }
  );
};

export const labelOf = ({ day, today }: Readonly<{ day: Day; today: Day }>): string =>
  dayBefore(day) === today ? "Mañana" : dayLabel({ chosen: Option.some(day), today });

const daysOf = (entries: ReadonlyArray<RecurringEntry>, today: Day): RecurringView["days"] =>
  Arr.isReadonlyArrayNonEmpty(entries)
    ? Arr.groupWith(entries, (left, right) => left.day === right.day).map((group) => ({
        day: group[0].day,
        label: labelOf({ day: group[0].day, today }),
        entries: group,
      }))
    : [];

const byDay = Order.mapInput(Order.String, ({ day }: RecurringEntry) => day);

const presentMonth = (presented: Presented): RecurringView => {
  const { state, user, today, picked } = presented;
  const items = occurrencesOf(state);
  const detected = undecidedSeries(state);

  const shown = detected.filter(
    ({ lastOccurredAt }) =>
      dayAt({ instant: lastOccurredAt, timeZone: user.timeZone }) <= lastDayOf(`${state.month}-01`)
  );

  const entries = [
    ...items.map((item) => paymentEntry(item, presented)),
    ...shown.map((series) => detectedEntry(series, presented)),
  ];

  const days = daysOf(Arr.sort(entries, byDay), today);

  return {
    month: monthLabel(`${state.month}-01`),
    firstDay: `${state.month}-01`,
    picked: Option.filter(picked, (chosen) => days.some(({ day }) => day === chosen)),
    totals: totalsOf(items, user),
    days,
    mayMissPayments: !state.matchesComplete,
    hasDetected: detected.length > 0,
    hasPlans: state.document.plans.length > 0,
  };
};

export const recurringViewAtom = Atom.make((get): Option.Option<RecurringView> => {
  const state = get(shownRecurringAtom);
  const session = get(sessionAtom);
  const today = get(todayAtom);
  const { picked } = get(recurringEditingAtom);
  const unsaved = get(unsavedPaymentsAtom);

  return Predicate.isTagged(state, "Ready") && Predicate.isTagged(session, "SignedIn")
    ? Option.some(presentMonth({ state, user: session.user, today, picked, unsaved }))
    : Option.none();
});

export const recurringFormViewAtom = Atom.make((get): Option.Option<RecurringFormView> => {
  const state = get(shownRecurringAtom);
  const { form } = get(recurringEditingAtom);

  return Option.map(form, ({ payment, opened, draft }) => {
    const item = Option.flatMap(payment, (key) => paymentIn({ state, key }));

    return {
      canSave: isSavable({ opened, draft }) && Option.isSome(payment) === Option.isSome(item),
      hasMarks: Option.exists(item, hasMarks),
    };
  });
});
