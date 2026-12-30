import {
  BudgetMonth,
  CategoryId,
  DashboardPeriod,
  Direction,
  type Transaction,
  budgetMonthPeriod,
  maximumSearchLength,
  minimumSearchLength,
  resolveDashboardPeriod,
} from "@fidy/server/client";
import { DateTime, Option, Schema, Struct } from "effect";
import { Atom } from "effect/reactivity";
import type { SignedInUser } from "@/session/contract";

export const HistoryPeriod = Schema.Union([DashboardPeriod, BudgetMonth]);

export type HistoryPeriod = typeof HistoryPeriod.Type;

export const HistoryFilters = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(maximumSearchLength)),
  period: Schema.OptionFromNullOr(HistoryPeriod),
  direction: Schema.OptionFromNullOr(Direction),
  category: Schema.OptionFromNullOr(CategoryId),
});

export type HistoryFilters = typeof HistoryFilters.Type;

export const FilterChanges = HistoryFilters.mapFields(Struct.map(Schema.optionalKey));

export type FilterChanges = typeof FilterChanges.Type;

export const noFilters: HistoryFilters = {
  text: "",
  period: Option.none(),
  direction: Option.none(),
  category: Option.none(),
};

export const historyFiltersAtom = Atom.make<HistoryFilters>(noFilters).pipe(Atom.keepAlive);

export const HistoryPanel = Schema.Literals(["filters", "search"]);

export type HistoryPanel = typeof HistoryPanel.Type;

export const historyPanelAtom = Atom.make<Option.Option<HistoryPanel>>(Option.none()).pipe(
  Atom.keepAlive
);

export const searched = ({ text }: Pick<HistoryFilters, "text">): Option.Option<string> =>
  Option.liftPredicate(text.trim(), ({ length }) => length >= minimumSearchLength);

export const appliedFilters = (filters: HistoryFilters): HistoryFilters => ({
  ...filters,
  text: Option.getOrElse(searched(filters), () => ""),
});

type PeriodBounds = Readonly<{ from: DateTime.Utc; to: DateTime.Utc }>;

type Moment = Readonly<{ timeZone: SignedInUser["timeZone"]; now: DateTime.Utc }>;

const isDashboardPeriod = Schema.is(DashboardPeriod);

export const periodBounds = ({
  period,
  timeZone,
  now,
}: Moment & Readonly<{ period: HistoryPeriod }>): PeriodBounds => {
  if (!isDashboardPeriod(period)) return budgetMonthPeriod({ month: period, timeZone });

  const { from, toExclusive } = resolveDashboardPeriod({ now, period, timeZone });

  return { from, to: toExclusive };
};

export const matchesFilters = ({
  filters: { period, direction, category },
  timeZone,
  now,
}: Moment & Readonly<{ filters: HistoryFilters }>): ((transaction: Transaction) => boolean) => {
  const bounds = Option.map(period, (chosen) => periodBounds({ period: chosen, timeZone, now }));

  return (transaction) =>
    Option.match(bounds, {
      onNone: () => true,
      onSome: ({ from, to }) =>
        DateTime.isGreaterThanOrEqualTo(transaction.occurredAt, from) &&
        DateTime.isLessThan(transaction.occurredAt, to),
    }) &&
    Option.match(direction, {
      onNone: () => true,
      onSome: (chosen) => transaction.direction === chosen,
    }) &&
    Option.match(category, {
      onNone: () => true,
      onSome: (chosen) => transaction.categoryId === chosen,
    });
};
