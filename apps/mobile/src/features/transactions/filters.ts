import {
  CategoryId,
  DashboardPeriod,
  Direction,
  type Transaction,
  maximumSearchLength,
  minimumSearchLength,
  resolveDashboardPeriod,
} from "@fidy/server/client";
import { DateTime, Option, Schema, Struct } from "effect";
import { Atom } from "effect/reactivity";
import type { SignedInUser } from "@/session/contract";

export const HistoryFilters = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(maximumSearchLength)),
  period: Schema.OptionFromNullOr(DashboardPeriod),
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

export const matchesFilters = ({
  filters: { period, direction, category },
  timeZone,
  now,
}: Readonly<{
  filters: HistoryFilters;
  timeZone: SignedInUser["timeZone"];
  now: DateTime.Utc;
}>): ((transaction: Transaction) => boolean) => {
  const bounds = Option.map(period, (chosen) =>
    resolveDashboardPeriod({ now, period: chosen, timeZone })
  );

  return (transaction) =>
    Option.match(bounds, {
      onNone: () => true,
      onSome: ({ from, toExclusive }) =>
        DateTime.isGreaterThanOrEqualTo(transaction.occurredAt, from) &&
        DateTime.isLessThan(transaction.occurredAt, toExclusive),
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
