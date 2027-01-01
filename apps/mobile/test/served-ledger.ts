import {
  type AppliedDashboardPeriod,
  type CanonicalInput,
  type CategoryId,
  type Currency,
  type CurrencyTotals,
  NormalizedSearchText,
  type Transaction,
} from "@fidy/server/client";
import { Array as Arr, BigDecimal, DateTime, Equal, Option, Order, Schema } from "effect";

type Query = CanonicalInput<"transactions.listTransactions">["query"] &
  Partial<Readonly<{ q: string }>>;

type Correction = CanonicalInput<"transactions.updateTransaction">["payload"];

export type Ledger = {
  transactions: ReadonlyArray<Transaction>;
  version: number;
};

export const changeLedger = ({
  ledger,
  change,
}: Readonly<{
  ledger: Ledger;
  change: (transactions: ReadonlyArray<Transaction>) => ReadonlyArray<Transaction>;
}>): void => {
  ledger.transactions = change(ledger.transactions);
  ledger.version += 1;
};

const newestFirst = Order.combineAll<Transaction>([
  Order.mapInput(Order.flip(DateTime.Order), ({ occurredAt }) => occurredAt),
  Order.mapInput(Order.flip(DateTime.Order), ({ createdAt }) => createdAt),
  Order.mapInput(Order.flip(Order.String), ({ id }) => id),
]);

const normalized = Schema.decodeSync(NormalizedSearchText);

const mentions = ({ counterparty, notes }: Transaction, text: string): boolean =>
  [counterparty, notes].some((fact) =>
    Option.exists(fact, (written) => normalized(written).includes(normalized(text)))
  );

const isAllowed = <Value>(
  wanted: Option.Option<Value>,
  matches: (value: Value) => boolean
): boolean => Option.isNone(wanted) || matches(wanted.value);

const isSelected = ({
  from,
  to,
  direction,
  categoryId,
  q: text,
}: Query): ((transaction: Transaction) => boolean) => {
  const start = Option.fromUndefinedOr(from);
  const end = Option.fromUndefinedOr(to);
  const chosen = Option.fromUndefinedOr(direction);
  const category = Option.fromUndefinedOr(categoryId);
  const searched = Option.fromUndefinedOr(text);

  return (transaction) =>
    isAllowed(start, DateTime.isLessThanOrEqualTo(transaction.occurredAt)) &&
    isAllowed(end, DateTime.isGreaterThan(transaction.occurredAt)) &&
    isAllowed(chosen, (wanted) => transaction.direction === wanted) &&
    isAllowed(category, (wanted) => transaction.categoryId === wanted) &&
    isAllowed(searched, (wanted) => mentions(transaction, wanted));
};

const cursorAt = ({ version }: Ledger, { occurredAt, createdAt, id }: Transaction): string =>
  [DateTime.formatIso(occurredAt), DateTime.formatIso(createdAt), id, version].join("|");

type LedgerPage = Readonly<{
  data: ReadonlyArray<Transaction>;
  cursor: Option.Option<string>;
  restarted: boolean;
}>;

export const readLedger = ({
  ledger,
  query,
}: Readonly<{ ledger: Ledger; query: Query }>): LedgerPage => {
  const { cursor, limit = 100 } = query;
  const selected = ledger.transactions.filter(isSelected(query)).toSorted(newestFirst);
  const previous = selected.findIndex((each) => cursorAt(ledger, each) === cursor);
  const left = selected.slice(previous + 1);
  const data = left.slice(0, limit);

  return {
    data,
    cursor: Arr.last(data).pipe(
      Option.filter(() => left.length > limit),
      Option.map((last) => cursorAt(ledger, last))
    ),
    restarted: cursor !== undefined && previous === -1,
  };
};

export const corrected = ({
  transaction,
  payload: { expectedRevision, changes },
  now,
}: Readonly<{
  transaction: Transaction;
  payload: Correction;
  now: DateTime.Utc;
}>): Option.Option<Transaction> => {
  const { counterparty, notes, ...others } = changes;

  const facts: Transaction = {
    ...transaction,
    ...others,
    counterparty:
      counterparty === undefined ? transaction.counterparty : Option.fromNullOr(counterparty),
    notes: notes === undefined ? transaction.notes : Option.fromNullOr(notes),
  };

  const isAccepted =
    transaction.revision === expectedRevision &&
    !Equal.equals(facts, transaction) &&
    DateTime.isLessThanOrEqualTo(facts.occurredAt, now);

  return isAccepted ? Option.some({ ...facts, revision: facts.revision + 1 }) : Option.none();
};

const none = BigDecimal.make(0n, 0);

const totalOf = (transactions: ReadonlyArray<Transaction>): BigDecimal.BigDecimal =>
  transactions.reduce((sum, { money }) => BigDecimal.sum(sum, money.amount), none);

const largestFirst = Order.mapInput(
  Order.flip(BigDecimal.Order),
  ({ sum }: CurrencyTotals["outflow"]["categories"][number]) => sum.amount
);

const directionTotal = (
  transactions: ReadonlyArray<Transaction>,
  direction: Transaction["direction"],
  currency: Currency
): CurrencyTotals["outflow"] => {
  const moved = transactions.filter((each) => each.direction === direction);
  const total = totalOf(moved);
  const byCategory = new Map<CategoryId, ReadonlyArray<Transaction>>();

  for (const each of moved) {
    const others = byCategory.get(each.categoryId) ?? [];

    byCategory.set(each.categoryId, [...others, each]);
  }

  return {
    sum: { amount: total, currency },
    categories: [...byCategory]
      .map(([categoryId, spent]) => ({
        categoryId,
        sum: { amount: totalOf(spent), currency },
        share: totalOf(spent).pipe(BigDecimal.divideUnsafe(total), BigDecimal.toNumberUnsafe),
      }))
      .toSorted(largestFirst),
  };
};

export const totalsIn = ({
  ledger: { transactions },
  period: { from, toExclusive },
}: Readonly<{
  ledger: Ledger;
  period: AppliedDashboardPeriod;
}>): ReadonlyArray<CurrencyTotals> => {
  const inPeriod = transactions.filter(isSelected({ from, to: toExclusive }));

  const currencies = Arr.dedupe(inPeriod.map(({ money }) => money.currency));

  return currencies.toSorted(Order.String).map((currency) => {
    const moved = inPeriod.filter(({ money }) => money.currency === currency);

    return {
      currency,
      outflow: directionTotal(moved, "outflow", currency),
      inflow: directionTotal(moved, "inflow", currency),
    };
  });
};
