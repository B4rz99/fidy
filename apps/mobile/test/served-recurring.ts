import {
  type CanonicalInput,
  type CanonicalSuccess,
  type CategoryId,
  type Currency,
  ListedRecurringSeries,
  type RecurringDocument,
  RecurringPlanId,
  type RecurringPlanInput,
  User,
  automaticFulfillments,
  projectRecurringMonth,
  recurringAfter,
  recurringEditOver,
  withoutStaleMarks,
} from "@fidy/server/client";
import { BigDecimal, DateTime, Option, Schema } from "effect";

type Workspace = CanonicalSuccess<"recurringPlans.getRecurringWorkspace">["data"];

type Command = CanonicalInput<"recurringPlans.applyRecurringEdit">["payload"];

export type ServedRecurring = Readonly<{
  document: RecurringDocument;
  series: ReadonlyArray<ListedRecurringSeries>;
  invalid: Workspace["invalidFulfillmentIds"];
  matches: Workspace["matches"];
  matchesComplete: boolean;
}>;

const uuidSuffixLength = 12;

const numbered = (prefix: string, index: number): string =>
  `${prefix}-0000-4000-8000-${String(index).padStart(uuidSuffixLength, "0")}`;

export const planIdOf = (index: number): RecurringPlanId =>
  RecurringPlanId.make(numbered("60000001", index));

export const seriesIdOf = (index: number): string => numbered("70000001", index);

type Planned = Readonly<{ index: number; name: string; firstDate: string; amount: string }> &
  Partial<Omit<RecurringPlanInput, "name" | "firstDate" | "money">>;

export const plannedPayment = ({
  index,
  amount,
  currency = "COP",
  ...facts
}: Planned): RecurringDocument["plans"][number] => {
  const plan: RecurringPlanInput = {
    kind: "expense",
    amountMode: "fixed",
    frequency: "monthly",
    timeZone: User.fields.timeZone.make("America/Bogota"),
    currency,
    money: { amount: BigDecimal.fromStringUnsafe(amount), currency },
    ...facts,
  };

  return { id: planIdOf(index), revisions: [{ from: plan.firstDate, plan }], pauses: [] };
};

export const detectedSeries = ({
  index,
  name,
  amount,
  currency = "COP",
  categoryId,
  last,
}: Readonly<{
  index: number;
  name: string;
  amount: string;
  last: string;
  categoryId: CategoryId;
}> &
  Partial<Readonly<{ currency: Currency }>>): ListedRecurringSeries =>
  Schema.decodeSync(Schema.toCodecJson(ListedRecurringSeries))({
    id: seriesIdOf(index),
    counterparty: name,
    cadence: { kind: "monthly" },
    money: { amount, currency },
    firstOccurredAt: "2025-12-05T15:00:00.000Z",
    lastOccurredAt: `${last}T15:00:00.000Z`,
    confirmedAt: `${last}T15:00:00.000Z`,
    announcement: { kind: "eligible" },
    categoryId,
  });

export const servedRecurring = ({
  plans = [],
  series = [],
}: Partial<
  Readonly<{
    plans: RecurringDocument["plans"];
    series: ServedRecurring["series"];
  }>
> = {}): ServedRecurring => ({
  series,
  invalid: [],
  matches: [],
  matchesComplete: true,
  document: {
    revision: plans.length,
    plans,
    exceptions: [],
    fulfillments: [],
    excludedTransactionIds: [],
    suggestions: [],
  },
});

export const readRecurring = ({
  recurring: { document, invalid, matches, matchesComplete },
  transactions,
  month,
  now,
  timeZone,
}: Readonly<{
  recurring: ServedRecurring;
  transactions: Workspace["linkedTransactions"];
  month: string;
  now: DateTime.Utc;
  timeZone: User["timeZone"];
}>): Workspace => ({
  document,
  month,
  today: DateTime.formatIsoDate(DateTime.makeZonedUnsafe(now, { timeZone })),
  occurrences: projectRecurringMonth({ document, month, now }),
  previous: [],
  summary: [],
  linkedTransactions: transactions.filter(({ id }) =>
    document.fulfillments.some(({ transactionId }) => transactionId === id)
  ),
  invalidFulfillmentIds: invalid,
  matches: matches.filter(({ item }) => item.expectedDate.startsWith(month)),
  matchesComplete: false,
  monthMatchesComplete: matchesComplete,
});

const isMarked = ({ document, matches }: ServedRecurring, id: string): boolean =>
  document.fulfillments.some((mark) => mark.id === id) ||
  matches.some(({ fact }) => fact.id === id);

const validMarks = ({
  document: { fulfillments, excludedTransactionIds },
  invalid,
  matches,
}: ServedRecurring): RecurringDocument["fulfillments"] => {
  const valid = fulfillments.filter(({ id }) => !invalid.includes(id));

  const isFree = ({ id, planId, date }: RecurringDocument["fulfillments"][number]): boolean =>
    !excludedTransactionIds.includes(id) &&
    !fulfillments.some((mark) => mark.planId === planId && mark.date === date);

  return [...valid, ...automaticFulfillments(matches).filter(isFree)];
};

const editLeft = (
  recurring: ServedRecurring,
  { expectedRevision, edit }: Command
): Option.Option<Command["edit"]> => {
  if (expectedRevision !== "latest") return Option.some(edit);

  if (edit.kind === "reverse" && !isMarked(recurring, edit.fulfillmentId)) return Option.none();

  return recurringEditOver({
    document: { ...recurring.document, fulfillments: validMarks(recurring) },
    edit,
  });
};

const isRefused = (recurring: ServedRecurring, { expectedRevision, edit }: Command): boolean =>
  expectedRevision !== "latest" &&
  (recurring.document.revision !== expectedRevision ||
    (edit.kind === "reverse" && !isMarked(recurring, edit.fulfillmentId)));

export const editedRecurring = ({
  recurring,
  payload,
}: Readonly<{ recurring: ServedRecurring; payload: Command }>): Option.Option<ServedRecurring> => {
  if (isRefused(recurring, payload)) return Option.none();

  return Option.match(editLeft(recurring, payload), {
    onNone: () => Option.some(recurring),
    onSome: (edit) =>
      Option.map(
        recurringAfter({ document: withoutStaleMarks({ ...recurring, edit }), edit }),
        (next) => ({
          ...recurring,
          document: { ...next, revision: recurring.document.revision + 1 },
        })
      ),
  });
};
