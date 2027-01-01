import {
  CategoryId,
  type RecurringEdit,
  type RecurringOccurrence,
  type RecurringPlanInput,
  planAt,
  projectRecurringMonth,
  recurringAfter,
} from "@fidy/server/client";
import { DateTime, Option, Predicate, Schema } from "effect";
import type { RecurringReady, RecurringState } from "./contract";

export const categoryOf = Schema.decodeUnknownOption(CategoryId);

export const occurrenceKey = ({
  planId,
  date,
}: Pick<RecurringOccurrence, "planId" | "date">): string => `${planId} ${date}`;

export type ReadRecurring = Pick<RecurringReady, "document" | "matched" | "invalid">;

export const validDocument = ({
  document,
  matched,
  invalid,
}: ReadRecurring): RecurringReady["document"] => {
  const excluded = new Set(document.excludedTransactionIds);
  const known = new Set(document.fulfillments.map(({ id }) => id));

  return {
    ...document,
    fulfillments: [
      ...document.fulfillments.filter(({ id }) => !invalid.includes(id)),
      ...matched.filter(({ id }) => !excluded.has(id) && !known.has(id)),
    ],
  };
};

export const occurrencesOf = ({
  month,
  ...read
}: ReadRecurring & Pick<RecurringReady, "month">): ReadonlyArray<RecurringOccurrence> =>
  projectRecurringMonth({
    document: validDocument(read),
    month,
    now: DateTime.nowUnsafe(),
  }).filter(({ status }) => status !== "skipped");

export const undecidedSeries = ({
  document,
  series,
}: Pick<RecurringReady, "document" | "series">): RecurringReady["series"] => {
  const decided = new Set(document.suggestions.map(({ seriesId }) => seriesId));

  return series.filter(({ id }) => !decided.has(id));
};

export const isFollowed = ({
  document,
  planId,
}: Pick<RecurringReady, "document"> & Readonly<{ planId: string }>): boolean =>
  document.plans.some(({ id, stoppedOn }) => id === planId && stoppedOn === undefined);

export const basePlan = ({
  document,
  item: { planId, date, plan },
}: Readonly<{
  document: Pick<RecurringReady["document"], "plans">;
  item: Pick<RecurringOccurrence, "planId" | "date" | "plan">;
}>): RecurringPlanInput =>
  Option.match(Option.fromUndefinedOr(document.plans.find(({ id }) => id === planId)), {
    onNone: () => plan,
    onSome: (followed) => planAt({ plan: followed, date }),
  });

const latestCharge = (edit: RecurringEdit): RecurringReady["matched"] => {
  if (edit.kind !== "create" || edit.seriesId === undefined || edit.plan.money === undefined) {
    return [];
  }

  const { firstDate, money } = edit.plan;

  return [
    {
      id: edit.seriesId,
      planId: edit.id,
      date: firstDate,
      actualDate: firstDate,
      money,
      settled: true,
      automatic: true,
    },
  ];
};

export const withRecurringEdit = ({
  state,
  edit,
}: Readonly<{ state: RecurringReady; edit: RecurringEdit }>): RecurringReady =>
  Option.match(recurringAfter({ document: state.document, edit }), {
    onNone: () => state,
    onSome: (document) => ({
      ...state,
      document,
      matched: [...state.matched, ...latestCharge(edit)],
    }),
  });

export const paymentIn = ({
  state,
  key,
}: Readonly<{ state: RecurringState; key: string }>): Option.Option<RecurringOccurrence> =>
  Predicate.isTagged(state, "Ready")
    ? Option.fromUndefinedOr(occurrencesOf(state).find((item) => occurrenceKey(item) === key))
    : Option.none();
