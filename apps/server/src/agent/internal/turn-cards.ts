import type { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import type { StoreAlarm } from "~/runtime/sqlite/sqlite-contract";
import { Array as Arr, DateTime, Effect, Option, Order, Predicate, Schema } from "effect";
import {
  type HostedCard,
  type ReviewCard,
  type ReviewOutcome,
  maximumCardRows,
} from "~/agent/cards.pure";
import { BudgetWorkspace } from "~/budgets/model.pure";
import type { CanonicalToolOutcome } from "~/agent/model.pure";
import type { HostedTextToolCall } from "~/hosted-inference/declarations";
import { RecurringFilters, type RecurringOccurrence } from "~/recurring-plans/model.pure";
import { RecurringWorkspace } from "~/recurring-plans/declarations";
import { TransactionTotals } from "~/transactions/declarations";
import { Transaction } from "~/transactions/model.pure";
import { type Context, load } from "./confirmation-description";

type Cards = ReadonlyArray<HostedCard>;

const monthLength = 7;

const monthOf = ({ from, timeZone }: Readonly<{ from: DateTime.Utc; timeZone: string }>): string =>
  from
    .pipe(DateTime.setZone(DateTime.zoneMakeNamedUnsafe(timeZone)), DateTime.formatIsoDate)
    .slice(0, monthLength);

const source =
  <Value>(schema: Schema.Codec<Value, unknown>, cards: (data: Value) => Cards) =>
  (output: unknown): Cards =>
    Option.match(
      Schema.decodeUnknownOption(Schema.toCodecJson(Schema.Struct({ data: schema })))(output),
      { onNone: () => [], onSome: ({ data }) => cards(data) }
    );

const wholeMonths: ReadonlyArray<string> = ["this-month", "last-month"];

const spendingCards = ({ period, currencies }: TransactionTotals): Cards =>
  wholeMonths.includes(period.requested)
    ? currencies.flatMap(({ outflow }) =>
        outflow.categories.length === 0
          ? []
          : [
              {
                kind: "spending" as const,
                month: monthOf(period),
                total: outflow.sum,
                rows: outflow.categories
                  .slice(0, maximumCardRows)
                  .map(({ categoryId, sum }) => ({ categoryId, spent: sum })),
              },
            ]
      )
    : [];

const budgetCards = ({ period, statuses }: typeof BudgetWorkspace.Type): Cards =>
  statuses.length === 0
    ? []
    : [
        {
          kind: "budgets",
          month: monthOf(period),
          rows: statuses.slice(0, maximumCardRows).map(({ budget, spent }) => ({
            categoryId: budget.categoryId,
            cap: budget.cap,
            spent,
          })),
        },
      ];

const settledStatuses: ReadonlyArray<string> = ["completed", "skipped"];

const isDue = ({ plan, status }: RecurringOccurrence): boolean =>
  plan.kind === "expense" && !settledStatuses.includes(status);

const byDate = Order.mapInput(
  Order.String,
  ({ expectedDate }: Pick<RecurringOccurrence, "expectedDate">) => expectedDate
);

const recurringCards = ({ month, occurrences, summary }: typeof RecurringWorkspace.Type): Cards => {
  const due = Arr.sort(occurrences.filter(isDue), byDate);

  return summary.flatMap(({ kind, currency, remaining }) => {
    const mine = due.filter(({ plan }) => plan.currency === currency);

    return kind !== "expense" || mine.length === 0
      ? []
      : [
          {
            kind: "recurring" as const,
            month,
            total: remaining,
            rows: mine.slice(0, maximumCardRows).map((item) => ({
              planId: item.planId,
              date: item.expectedDate,
              name: item.plan.name,
              categoryId: Option.fromUndefinedOr(item.plan.categoryId),
              remaining: Option.fromUndefinedOr(item.remaining),
              approximate: item.plan.amountMode === "estimated",
            })),
          },
        ];
  });
};

const sources = new Map<string, (output: unknown) => Cards>([
  ["transactions.summarizeTransactions", source(TransactionTotals, spendingCards)],
  ["budgets.getBudgetStatus", source(BudgetWorkspace, budgetCards)],
  ["recurringPlans.getRecurringWorkspace", source(RecurringWorkspace, recurringCards)],
  [
    "transactions.createTransaction",
    source(Transaction, (transaction) => [{ kind: "transaction", transaction }]),
  ],
]);

const Narrowing = Schema.Struct({ query: RecurringFilters });

const isWholeMonth = ({ params }: HostedTextToolCall): boolean =>
  !Option.exists(Schema.decodeUnknownOption(Narrowing)(params), ({ query }) =>
    Object.keys(query).some((filter) => filter !== "kind")
  );

const cardsOf = (call: HostedTextToolCall, output: unknown): Cards =>
  isWholeMonth(call) ? (sources.get(call.operation)?.(output) ?? []) : [];

export const turnCards = ({
  call,
  outcome,
}: Readonly<{ call: HostedTextToolCall; outcome: CanonicalToolOutcome }>): Cards =>
  Predicate.isTagged(outcome, "Succeeded") ? cardsOf(call, outcome.output) : [];

export const currentCards = ({
  context,
  calls,
}: Readonly<{ context: Context; calls: ReadonlyArray<HostedTextToolCall> }>): Effect.Effect<
  Cards,
  never,
  SqliteClient | StoreAlarm
> =>
  Effect.reduce(
    calls.filter(({ operation }) => sources.has(operation)),
    (): Cards => [],
    (earlier, call) =>
      Effect.fromOption(Schema.decodeUnknownOption(Schema.Json)(call.params)).pipe(
        Effect.flatMap((params) => context.read(call.operation, params)),
        Effect.tapError(() =>
          Effect.logWarning({
            component: "agent",
            operation: "currentCards",
            outcome: "undecoded",
            tool: call.operation,
          })
        ),
        Effect.orElseSucceed(() => Option.none<Schema.Json>()),
        Effect.map(
          Option.match({
            onNone: () => earlier,
            onSome: (output) => latestCards({ earlier, later: cardsOf(call, output) }),
          })
        )
      )
  );

export type CreatedBudget = Readonly<{ id: string; month: string }>;

export const createdBudgetCards = ({
  context,
  created,
}: Readonly<{ context: Context; created: ReadonlyArray<CreatedBudget> }>): Effect.Effect<
  Cards,
  never,
  SqliteClient | StoreAlarm
> => {
  const ids = new Set(created.map(({ id }) => id));

  return Effect.forEach(Arr.dedupe(created.map(({ month }) => month)), (month) =>
    load(context)(
      "budgets.getBudgetStatus",
      { query: { month, timeZone: context.timeZone } },
      Schema.Struct({ data: Schema.toCodecJson(BudgetWorkspace) })
    ).pipe(
      Effect.map(
        Option.match({
          onNone: () => [],
          onSome: ({ data }) =>
            budgetCards({
              ...data,
              statuses: data.statuses.filter(({ budget }) => ids.has(budget.id)),
            }),
        })
      )
    )
  ).pipe(Effect.map((cards) => cards.flat()));
};

const currencyOf = (card: Extract<HostedCard, { month: string }>): string =>
  "total" in card ? card.total.currency : "";

const subjectOf = (card: HostedCard): string => {
  if (card.kind === "transaction") return card.transaction.id;

  return "month" in card ? `${card.kind} ${card.month} ${currencyOf(card)}` : card.kind;
};

export const latestCards = ({
  earlier,
  later,
}: Readonly<{ earlier: Cards; later: Cards }>): Cards => {
  const read = new Set(later.map(subjectOf));

  return [...earlier.filter((card) => !read.has(subjectOf(card))), ...later];
};

const reviewIn = (cards: ReadonlyArray<HostedCard>): Option.Option<ReviewCard> =>
  Arr.findFirst(cards, (card): card is ReviewCard => card.kind === "review");

export const reviewOutcome = ({
  latest,
  previous,
}: Readonly<{
  latest: ReadonlyArray<HostedCard>;
  previous: ReadonlyArray<HostedCard>;
}>): Option.Option<ReviewOutcome> => {
  const confirmed = latest.some(({ kind }) => kind === "confirmed");

  const asked = confirmed ? previous : latest;

  const earlier = Arr.findFirst(asked, (card) =>
    card.kind === "earlier" ? Option.some(card.text) : Option.none()
  );

  return Option.map(reviewIn(asked), ({ change }) => ({ change, confirmed, earlier }));
};
