import type { Category, Direction, Transaction } from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { DateTime, Equal, Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { periodChoices } from "@/features/dashboard/contract";
import { monthLabel } from "@/features/quick-record/contract";
import { quickRecordAtom } from "@/features/quick-record/model";
import type { SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import { categoryEmoji } from "@/ui/category-tone";
import {
  type OpenedCorrection,
  correctionsAtom,
  sentCorrectionsAtom,
  withCorrections,
} from "./correction";
import {
  type FilterChanges,
  type HistoryFilters,
  type HistoryPeriod,
  matchesFilters,
  noFilters,
} from "./filters";
import { historyAtom } from "./history-model";
import { type FeedRow, presentFeedRows, uncategorized } from "./rows";

export const historyRowsAtom = Atom.make((get): ReadonlyArray<FeedRow> => {
  const history = get(historyAtom);
  const session = get(sessionAtom);

  if (!Predicate.isTagged(history, "Ready") || !Predicate.isTagged(session, "SignedIn")) return [];

  const { user } = session;
  const now = DateTime.nowUnsafe();

  return presentFeedRows({
    transactions: withCorrections({
      transactions: history.transactions,
      sent: get(sentCorrectionsAtom),
    }).filter(matchesFilters({ filters: history.filters, timeZone: user.timeZone, now })),
    categories: history.categories,
    user,
  });
});

export const categoriesAtom = Atom.make((get): ReadonlyArray<Category> => {
  const history = get(historyAtom);

  const { categories } = Predicate.isTagged(history, "Ready") ? history : get(quickRecordAtom);

  return categories.length > 0
    ? categories
    : Option.getOrElse(get.self<ReadonlyArray<Category>>(), () => categories);
});

export const categoriesFailedAtom = Atom.make(
  (get): boolean =>
    get(categoriesAtom).length === 0 && Predicate.isTagged(get(historyAtom), "Failed")
);

export const shownCorrectionAtom = Atom.make((get): Option.Option<OpenedCorrection> =>
  Option.orElse(get(correctionsAtom).open, () =>
    get.self<Option.Option<OpenedCorrection>>().pipe(
      Option.flatten,
      Option.map((last) => ({ ...last, opened: Option.none(), question: Option.none() }))
    )
  )
);

export const signedAmount = ({
  direction,
  amount,
}: Pick<FeedRow, "direction" | "amount">): string =>
  `${direction === "inflow" ? "+" : "−"}${amount}`;

export const transactionName = ({
  transaction: { counterparty, categoryId },
  categories,
}: Readonly<{
  transaction: Transaction;
  categories: ReadonlyArray<Category>;
}>): string =>
  Option.getOrElse(
    counterparty,
    () => categories.find(({ id }) => id === categoryId)?.label ?? uncategorized
  );

export const deletionWarning = ({
  transaction,
  categories,
  user,
}: Readonly<{
  transaction: Transaction;
  categories: ReadonlyArray<Category>;
  user: Pick<SignedInUser, "locale">;
}>): string =>
  `${transactionName({ transaction, categories })}, ${formatMoneyWithCode({
    money: transaction.money,
    locale: user.locale,
  })}. No se puede recuperar.`;

export const directionChoices: ReadonlyArray<
  Readonly<{ direction: Option.Option<Direction>; label: string }>
> = [
  { direction: Option.none(), label: "Todos" },
  { direction: Option.some("outflow"), label: "Gastos" },
  { direction: Option.some("inflow"), label: "Ingresos" },
];

export type ActiveFilter = Readonly<{ label: string; removal: FilterChanges }>;

const periodLabel = (period: HistoryPeriod): string =>
  periodChoices.find((choice) => choice.period === period)?.label ?? monthLabel(`${period}-01`);

export const activeFilters = ({
  filters: { period, direction, category },
  categories,
}: Readonly<{
  filters: HistoryFilters;
  categories: ReadonlyArray<Category>;
}>): ReadonlyArray<ActiveFilter> => [
  ...Option.toArray(period).map((chosen) => ({
    label: periodLabel(chosen),
    removal: { period: noFilters.period },
  })),
  ...directionChoices.flatMap((choice) =>
    Option.isSome(direction) && Equal.equals(choice.direction, direction)
      ? [{ label: choice.label, removal: { direction: noFilters.direction } }]
      : []
  ),
  ...Option.toArray(category).map((chosen) => ({
    label: `${categoryEmoji(chosen)} ${categories.find(({ id }) => id === chosen)?.label ?? "Categoría"}`,
    removal: { category: noFilters.category },
  })),
];
