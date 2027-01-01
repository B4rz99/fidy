import {
  type Category,
  CategoryId,
  Direction,
  type Transaction,
  TransactionId,
} from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { Array as Arr, Option, Schema } from "effect";
import { Day, dayAt, dayLabel } from "@/features/quick-record/contract";
import type { SignedInUser } from "@/session/contract";
import { ChartTone, categoryTone } from "@/ui/category-tone";

export const FeedRow = Schema.Struct({
  id: TransactionId,
  counterparty: Schema.OptionFromNullOr(Schema.String),
  categoryId: CategoryId,
  categoryLabel: Schema.String,
  tone: ChartTone,
  amount: Schema.String,
  direction: Direction,
  day: Day,
});

export type FeedRow = typeof FeedRow.Type;

export const uncategorized = "Sin categoría";

export const presentFeedRows = ({
  transactions,
  categories,
  user,
}: Readonly<{
  transactions: ReadonlyArray<Transaction>;
  categories: ReadonlyArray<Category>;
  user: SignedInUser;
}>): ReadonlyArray<FeedRow> => {
  const labels = new Map<CategoryId, string>(
    categories.map((category) => [category.id, category.label])
  );

  return transactions.map((transaction) => {
    const categoryLabel = labels.get(transaction.categoryId) ?? uncategorized;

    return {
      id: transaction.id,
      counterparty: transaction.counterparty,
      categoryId: transaction.categoryId,
      categoryLabel,
      tone: categoryTone(transaction.categoryId),
      amount: formatMoneyWithCode({ money: transaction.money, locale: user.locale }),
      direction: transaction.direction,
      day: dayAt({ instant: transaction.occurredAt, timeZone: user.timeZone }),
    };
  });
};

export const signedAmount = ({
  direction,
  amount,
}: Pick<FeedRow, "direction" | "amount">): string =>
  `${direction === "inflow" ? "+" : "−"}${amount}`;

export type FeedDay = Readonly<{ label: string; rows: ReadonlyArray<FeedRow> }>;

export const feedDays = ({
  rows,
  today,
}: Readonly<{ rows: ReadonlyArray<FeedRow>; today: Day }>): ReadonlyArray<FeedDay> =>
  Arr.isReadonlyArrayNonEmpty(rows)
    ? Arr.groupWith(rows, (left, right) => left.day === right.day).map((group) => ({
        label: dayLabel({ chosen: Option.some(group[0].day), today }),
        rows: group,
      }))
    : [];
