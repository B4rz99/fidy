import type { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import type { StoreAlarm } from "~/runtime/sqlite/sqlite-contract";
import { BigDecimal, DateTime, Effect, Option, Schema } from "effect";
import type { ReviewCard, ReviewFact } from "~/agent/cards.pure";
import { Budget, BudgetWorkspace, UpdateBudgetInput } from "~/budgets/model.pure";
import type { ReadonlyMoney } from "~/kernel/money.pure";
import { ApplyRecurringCanonicalInput, RecurringWorkspace } from "~/recurring-plans/declarations";
import { planAt } from "~/recurring-plans/decisions.pure";
import type { RecurringEdit, RecurringPlanInput } from "~/recurring-plans/model.pure";
import { Transaction, UpdateTransactionInput } from "~/transactions/model.pure";
import { type Context, addressed, load } from "./confirmation-description";

type Facts = ReadonlyArray<ReviewFact>;

type Found = Effect.Effect<Option.Option<ReviewCard>, never, SqliteClient | StoreAlarm>;

type Sides<Value> = Readonly<{ before: Option.Option<Value>; after: Option.Option<Value> }>;

const sides = <Value>(
  { before, after }: Sides<Value>,
  same: (left: Value, right: Value) => boolean
): Option.Option<Sides<Value>> => {
  if (Option.isNone(before) && Option.isNone(after)) return Option.none();

  const isKept = Option.isSome(before) && Option.isSome(after) && same(before.value, after.value);

  return Option.some({ before: isKept ? Option.none() : before, after });
};

const legible = (text: string): string => text.replaceAll(/[\p{Cc}\p{Cf}]/gu, " ");

const textFact = (
  fact: Exclude<ReviewFact["fact"], "money" | "frequency">,
  { before, after }: Sides<string>
): Facts =>
  Option.match(
    sides(
      { before: Option.map(before, legible), after: Option.map(after, legible) },
      (left, right) => left === right
    ),
    { onNone: () => [], onSome: (shown) => [{ fact, ...shown }] }
  );

const sameMoney = (left: ReadonlyMoney, right: ReadonlyMoney): boolean =>
  left.currency === right.currency && BigDecimal.equals(left.amount, right.amount);

const moneyFact = (values: Sides<ReadonlyMoney>, approximate = false): Facts =>
  Option.match(sides(values, sameMoney), {
    onNone: () => [],
    onSome: (shown) => [{ fact: "money", ...shown, approximate }],
  });

const isEstimated = ({ amountMode }: RecurringPlanInput): boolean => amountMode === "estimated";

const frequencyFact = (values: Sides<RecurringPlanInput["frequency"]>): Facts =>
  Option.match(
    sides(values, (left, right) => left === right),
    { onNone: () => [], onSome: (shown) => [{ fact: "frequency", ...shown }] }
  );

const kept = <Value>(value: Value): Sides<Value> => ({
  before: Option.none(),
  after: Option.some(value),
});

export const payloadOf = <Payload>({
  schema,
  input,
}: Readonly<{ schema: Schema.Codec<Payload, unknown>; input: unknown }>): Option.Option<Payload> =>
  Option.map(
    Schema.decodeUnknownOption(Schema.Struct({ payload: Schema.toCodecJson(schema) }))(input),
    ({ payload }) => payload
  );

const review = (change: ReviewCard["change"], facts: Facts): ReviewCard => ({
  kind: "review",
  change,
  facts,
});

const changesSomething = (facts: Facts): boolean =>
  facts.some(({ before }) => Option.isSome<unknown>(before));

const localDate = (date: DateTime.Utc, timeZone: string): string =>
  date.pipe(DateTime.setZone(DateTime.zoneMakeNamedUnsafe(timeZone)), DateTime.formatIsoDate);

const transactionFacts = (before: Transaction, after: Transaction, timeZone: string): Facts => {
  const both = <Value>(read: (transaction: Transaction) => Option.Option<Value>): Sides<Value> => ({
    before: read(before),
    after: read(after),
  });

  return [
    ...textFact(
      "counterparty",
      both(({ counterparty }) => counterparty)
    ),
    ...moneyFact(both(({ money }) => Option.some(money))),
    ...textFact(
      "category",
      both(({ categoryId }) => Option.some(categoryId))
    ),
    ...textFact(
      "date",
      both(({ occurredAt }) => Option.some(localDate(occurredAt, timeZone)))
    ),
    ...textFact(
      "notes",
      both(({ notes }) => notes)
    ),
  ];
};

const corrected = (
  transaction: Transaction,
  { counterparty, notes, ...changes }: UpdateTransactionInput["changes"]
): Transaction => ({
  ...transaction,
  ...changes,
  counterparty:
    counterparty === undefined ? transaction.counterparty : Option.fromNullOr(counterparty),
  notes: notes === undefined ? transaction.notes : Option.fromNullOr(notes),
});

const target = (input: unknown): Option.Option<string> =>
  Option.map(Schema.decodeUnknownOption(addressed)(input), ({ params }) => params.id);

const findTransaction = (
  context: Context,
  input: unknown
): Effect.Effect<Option.Option<Transaction>, never, SqliteClient | StoreAlarm> =>
  Option.match(target(input), {
    onNone: () => Effect.succeedNone,
    onSome: (id) =>
      load(context)(
        "transactions.getTransaction",
        { params: { id } },
        Schema.Struct({ data: Schema.toCodecJson(Transaction) })
      ).pipe(Effect.map(Option.map(({ data }) => data))),
  });

const hidesHour = (before: DateTime.Utc, after: DateTime.Utc, timeZone: string): boolean =>
  !DateTime.Equivalence(before, after) &&
  localDate(before, timeZone) === localDate(after, timeZone);

const correctTransaction = Effect.fnUntraced(function* (context: Context, input: unknown) {
  const found = yield* findTransaction(context, input);

  const change = payloadOf({ schema: UpdateTransactionInput, input });

  return Option.all([found, change]).pipe(
    Option.filter(
      ([{ direction, occurredAt }, { changes }]) =>
        (changes.direction ?? direction) === direction &&
        !hidesHour(occurredAt, changes.occurredAt ?? occurredAt, context.timeZone)
    ),
    Option.map(([before, { changes }]) =>
      transactionFacts(before, corrected(before, changes), context.timeZone)
    ),
    Option.filter(changesSomething),
    Option.map((facts) => review("correct-transaction", facts))
  );
});

const deleteTransaction = (context: Context, input: unknown): Found =>
  findTransaction(context, input).pipe(
    Effect.map(
      Option.map((found) =>
        review("delete-transaction", transactionFacts(found, found, context.timeZone))
      )
    )
  );

const changeBudget = Effect.fnUntraced(function* (context: Context, input: unknown) {
  const change = payloadOf({ schema: UpdateBudgetInput, input });
  const id = target(input);

  if (Option.isNone(change) || change.value.group !== undefined) return Option.none();
  const { month, cap, categoryId, groupName } = change.value;

  const planned = yield* load(context)(
    "budgets.getBudgetStatus",
    { query: { month, timeZone: context.timeZone } },
    Schema.Struct({ data: Schema.toCodecJson(BudgetWorkspace) })
  );

  return planned.pipe(
    Option.flatMap(({ data }) =>
      Option.fromUndefinedOr(data.budgets.find((budget) => Option.contains(id, budget.id)))
    ),
    Option.map((budget) => [
      ...textFact("category", {
        before: Option.some(budget.categoryId),
        after: Option.some(categoryId ?? budget.categoryId),
      }),
      ...moneyFact({ before: Option.some(budget.cap), after: Option.some(cap ?? budget.cap) }),
      ...textFact("month", kept(month)),
      ...textFact("group", {
        before: Option.some(budget.groupName),
        after: Option.some(groupName ?? budget.groupName),
      }),
    ]),
    Option.filter(changesSomething),
    Option.map((facts) => review("change-budget", facts))
  );
});

const deleteBudget = Effect.fnUntraced(function* (context: Context, input: unknown) {
  const id = target(input);

  if (Option.isNone(id)) return Option.none();

  const found = yield* load(context)(
    "budgets.getBudget",
    { params: { id: id.value } },
    Schema.Struct({ data: Schema.toCodecJson(Budget) })
  );

  return Option.map(found, ({ data }) =>
    review("delete-budget", [
      ...textFact("category", kept(data.categoryId)),
      ...moneyFact(kept(data.cap)),
      ...textFact("group", kept(data.groupName)),
    ])
  );
});

const planFacts = (before: Option.Option<RecurringPlanInput>, after: RecurringPlanInput): Facts => {
  const both = <Value>(read: (plan: RecurringPlanInput) => Option.Option<Value>): Sides<Value> => ({
    before: Option.flatMap(before, read),
    after: read(after),
  });

  return [
    ...textFact(
      "name",
      both(({ name }) => Option.some(name))
    ),
    ...textFact(
      "counterparty",
      both(({ counterparty }) => Option.fromUndefinedOr(counterparty))
    ),
    ...moneyFact(
      both(({ money }) => Option.fromUndefinedOr(money)),
      isEstimated(after)
    ),
    ...textFact(
      "category",
      both(({ categoryId }) => Option.fromUndefinedOr(categoryId))
    ),
    ...frequencyFact(both(({ frequency }) => Option.some(frequency))),
  ];
};

const loadPlanAt = (
  context: Context,
  { planId, date }: Readonly<{ planId: string; date: string }>
): Effect.Effect<Option.Option<RecurringPlanInput>, never, SqliteClient | StoreAlarm> =>
  load(context)(
    "recurringPlans.getRecurringWorkspace",
    { query: { month: date.slice(0, "2026-01".length) } },
    Schema.Struct({ data: Schema.toCodecJson(RecurringWorkspace) })
  ).pipe(
    Effect.map(
      Option.flatMap(({ data }) =>
        Option.orElse(
          Option.fromUndefinedOr(
            data.occurrences.find((item) => item.planId === planId && item.date === date)?.plan
          ),
          () =>
            Option.map(
              Option.fromUndefinedOr(data.document.plans.find(({ id }) => id === planId)),
              (plan) => planAt({ plan, date })
            )
        )
      )
    )
  );

const isPlain = (plan: RecurringPlanInput, { timeZone }: Context): boolean =>
  plan.kind === "expense" &&
  plan.timeZone === timeZone &&
  plan.amountMode !== "unknown" &&
  [plan.endDate, plan.monthDays, plan.accountId].every((detail) => detail === undefined);

const createRecurring = (
  context: Context,
  { plan, seriesId }: Extract<RecurringEdit, { kind: "create" }>
): Option.Option<ReviewCard> =>
  isPlain(plan, context) && seriesId === undefined
    ? Option.some(
        review("create-recurring", [
          ...planFacts(Option.none(), plan),
          ...textFact("since", kept(plan.firstDate)),
        ])
      )
    : Option.none();

const hiddenDetails = (plan: RecurringPlanInput): string =>
  [
    plan.kind,
    plan.amountMode,
    plan.cardPayment === true,
    plan.endDate,
    plan.monthDays?.join("-"),
    plan.accountId,
    plan.timeZone,
  ].join("|");

const changeRecurring = (context: Context, edit: Extract<RecurringEdit, { kind: "edit" }>): Found =>
  loadPlanAt(context, edit).pipe(
    Effect.map((found) =>
      found.pipe(
        Option.filter(
          (before) =>
            hiddenDetails(before) === hiddenDetails(edit.plan) &&
            (edit.plan.money !== undefined || before.currency === edit.plan.currency) &&
            [before.firstDate, edit.date].includes(edit.plan.firstDate)
        ),
        Option.map((before) => planFacts(Option.some(before), edit.plan)),
        Option.filter(changesSomething),
        Option.map((facts) =>
          review("change-recurring", [
            ...facts,
            ...textFact(edit.scope === "once" ? "occurrence" : "since", kept(edit.date)),
          ])
        )
      )
    )
  );

const markPayment = (
  context: Context,
  { fulfillment, replaces }: Extract<RecurringEdit, { kind: "fulfill" }>
): Found =>
  fulfillment.settled && replaces === undefined
    ? loadPlanAt(context, fulfillment).pipe(
        Effect.map(
          Option.map(({ name }) =>
            review("mark-payment", [
              ...textFact("name", kept(name)),
              ...moneyFact(kept(fulfillment.money)),
              ...textFact("occurrence", kept(fulfillment.date)),
              ...textFact("date", {
                before: Option.none(),
                after: Option.liftPredicate(
                  fulfillment.actualDate,
                  (paidOn) => paidOn !== fulfillment.date
                ),
              }),
            ])
          )
        )
      )
    : Effect.succeedNone;

const stopRecurring = (
  context: Context,
  edit: Extract<RecurringEdit, { kind: "lifecycle" }>
): Found =>
  edit.action === "stop"
    ? loadPlanAt(context, edit).pipe(
        Effect.map(
          Option.map((plan) =>
            review("stop-recurring", [
              ...textFact("name", kept(plan.name)),
              ...moneyFact(
                { before: Option.none(), after: Option.fromUndefinedOr(plan.money) },
                isEstimated(plan)
              ),
              ...textFact("since", kept(edit.date)),
            ])
          )
        )
      )
    : Effect.succeedNone;

const editRecurring = Effect.fnUntraced(function* (context: Context, input: unknown) {
  const command = payloadOf({ schema: ApplyRecurringCanonicalInput.fields.payload, input });

  if (Option.isNone(command)) return Option.none();
  const { edit, expectedRevision } = command.value;

  if (edit.kind === "create") return createRecurring(context, edit);

  if (expectedRevision === "latest") return Option.none();

  if (edit.kind === "edit") return yield* changeRecurring(context, edit);

  if (edit.kind === "fulfill") return yield* markPayment(context, edit);

  return edit.kind === "lifecycle" ? yield* stopRecurring(context, edit) : Option.none();
});

const reviews = new Map<string, (context: Context, input: unknown) => Found>([
  ["transactions.updateTransaction", correctTransaction],
  ["transactions.deleteTransaction", deleteTransaction],
  ["budgets.updateBudget", changeBudget],
  ["budgets.deleteBudget", deleteBudget],
  ["recurringPlans.applyRecurringEdit", editRecurring],
]);

const deletions: ReadonlyArray<string> = [
  "transactions.deleteTransaction",
  "budgets.deleteBudget",
  "categories.deleteKeywordRule",
  "memory.forget",
  "ingestion.skipNeedsReviewItem",
  "ingestion.abandonStatementSubmission",
];

const Batch = Schema.Struct({
  payload: Schema.Struct({ calls: Schema.Array(Schema.Struct({ operation: Schema.String })) }),
});

const deletes = (operation: string, input: unknown): boolean =>
  deletions.includes(operation) ||
  (Schema.is(Batch)(input) &&
    input.payload.calls.some((call) => deletions.includes(call.operation)));

export const reviewCard = ({
  context,
  operation,
  input,
}: Readonly<{ context: Context; operation: string; input: unknown }>): Effect.Effect<
  ReviewCard,
  never,
  SqliteClient | StoreAlarm
> =>
  (reviews.get(operation)?.(context, input) ?? Effect.succeedNone).pipe(
    Effect.map(
      Option.getOrElse(() => review(deletes(operation, input) ? "other-deletion" : "other", []))
    )
  );
