import {
  type ListedRecurringSeries,
  type RecurringEdit,
  type RecurringOccurrence,
  RecurringPlanId,
  type RecurringPlanInput,
  type Transaction,
} from "@fidy/server/client";
import { Array as Arr, BigDecimal, DateTime, Option, Order } from "effect";
import { type Day, dayAt, startOfDay } from "@/features/quick-record/contract";
import type { SignedInUser } from "@/session/contract";
import type { RecurringReady, SentRecurringEdit } from "./contract";

type Money = RecurringOccurrence["completed"];

export type RecurringChange = Pick<SentRecurringEdit, "edit" | "outcome">;

export const answeredSeries = ({
  series: { id, counterparty, money, lastOccurredAt, categoryId },
  confirmed,
  newId,
  timeZone,
}: Readonly<{ series: ListedRecurringSeries; confirmed: boolean; newId: string }> &
  Pick<SignedInUser, "timeZone">): RecurringChange => {
  if (!confirmed) {
    return {
      edit: { kind: "suggestion", seriesId: id, action: "dismiss" },
      outcome: "Dismissed",
    };
  }

  const plan: RecurringPlanInput = {
    name: counterparty,
    counterparty,
    kind: "expense",
    currency: money.currency,
    amountMode: "fixed",
    money,
    frequency: "monthly",
    firstDate: dayAt({ instant: lastOccurredAt, timeZone }),
    timeZone,
    ...Option.match(categoryId, {
      onNone: () => ({}),
      onSome: (category) => ({ categoryId: category }),
    }),
  };

  return {
    edit: { kind: "create", id: RecurringPlanId.make(newId), plan, seriesId: id },
    outcome: "Confirmed",
  };
};

const markOutcomes: Readonly<Record<RecurringPlanInput["kind"], RecurringChange["outcome"]>> = {
  expense: "Paid",
  income: "Received",
  transfer: "Transferred",
};

export const moneyLeft = ({ remaining }: RecurringOccurrence): Option.Option<Money> =>
  Option.filter(Option.fromUndefinedOr(remaining), ({ amount }) => BigDecimal.isPositive(amount));

export const takesTransaction = ({
  fulfillments,
}: Pick<RecurringOccurrence, "fulfillments">): boolean =>
  fulfillments.every(({ transactionId }) => transactionId !== undefined);

type Marked = Omit<Extract<RecurringEdit, { kind: "fulfill" }>, "kind">;

export const markedPayment = ({
  item,
  transaction,
  newId,
  today,
}: Readonly<{
  item: RecurringOccurrence;
  transaction: Option.Option<Transaction>;
  newId: string;
  today: Day;
}>): Option.Option<RecurringChange> => {
  const { planId, date, plan, fulfillments } = item;
  const common = { id: newId, planId, date, settled: true };

  const withoutTransaction = moneyLeft(item).pipe(
    Option.map((money): Marked => ({ fulfillment: { ...common, money, actualDate: today } })),
    Option.orElse(() =>
      Option.map(Arr.last(fulfillments), (part): Marked => ({
        fulfillment: { ...part, id: newId, settled: true },
        replaces: part.id,
      }))
    )
  );

  const marked = Option.match(transaction, {
    onNone: () => withoutTransaction,
    onSome: ({ id, money, occurredAt }) =>
      Option.some<Marked>({
        fulfillment: {
          ...common,
          money,
          actualDate: dayAt({ instant: occurredAt, timeZone: plan.timeZone }),
          transactionId: id,
        },
      }),
  });

  return Option.map(marked, (mark) => ({
    edit: { kind: "fulfill", ...mark },
    outcome: markOutcomes[plan.kind],
  }));
};

export const unmarkedPayment = ({
  fulfillments,
  series,
}: Pick<RecurringOccurrence, "fulfillments"> &
  Pick<RecurringReady, "series">): Option.Option<RecurringChange> =>
  Arr.last(fulfillments).pipe(
    Option.filter((mark) => !series.some(({ id }) => id === mark.id)),
    Option.map(({ id }) => ({
      edit: { kind: "reverse", fulfillmentId: id },
      outcome: "Unmarked",
    }))
  );

const plainText = (text: string): string =>
  text
    .normalize("NFD")
    .replaceAll(/\p{Diacritic}/gu, "")
    .toLowerCase();

const mostCandidates = 6;

export const paymentCandidates = ({
  item: { plan, expectedDate },
  transactions,
  used,
}: Readonly<{
  item: RecurringOccurrence;
  transactions: ReadonlyArray<Transaction>;
  used: ReadonlySet<string>;
}>): ReadonlyArray<Transaction> => {
  const name = plainText(plan.name);

  const sameNameFirst = Order.mapInput(Order.flip(Order.Boolean), ({ counterparty }: Transaction) =>
    Option.exists(counterparty, (each) => plainText(each) === name)
  );

  const expected = startOfDay({ day: expectedDate, timeZone: plan.timeZone });

  const closestFirst = Order.mapInput(Order.Number, ({ occurredAt }: Transaction) =>
    Math.abs(DateTime.toEpochMillis(occurredAt) - DateTime.toEpochMillis(expected))
  );

  const newestFirst = Order.mapInput(
    Order.flip(DateTime.Order),
    ({ occurredAt }: Transaction) => occurredAt
  );

  const available = Arr.dedupeWith(transactions, (left, right) => left.id === right.id).filter(
    ({ id, money }) => money.currency === plan.currency && !used.has(id)
  );

  return Arr.sort(
    Arr.sort(available, Order.combine(sameNameFirst, closestFirst)).slice(0, mostCandidates),
    Order.combine(sameNameFirst, newestFirst)
  );
};
