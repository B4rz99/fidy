import type {
  AppliedDashboardPeriod,
  Category,
  CategoryId,
  CurrencyTotals,
} from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { DateTime, Option } from "effect";
import { categoryTone } from "@/ui/category-tone";
import type { SignedInUser } from "@/session/contract";
import type { InicioSummary } from "./contract";

type Locale = SignedInUser["locale"];

const periodLabel = (period: AppliedDashboardPeriod, locale: Locale): string => {
  const month = period.requested === "this-month" || period.requested === "last-month";

  const format = new Intl.DateTimeFormat(
    locale,
    month
      ? { month: "long", year: "numeric", timeZone: period.timeZone }
      : { day: "numeric", month: "short", year: "numeric", timeZone: period.timeZone }
  );

  const start = format.format(DateTime.toEpochMillis(period.from));

  return month
    ? start
    : `${start} – ${format.format(DateTime.toEpochMillis(period.toExclusive) - 1)}`;
};

export const presentSummary = ({
  currencies,
  categories,
  period,
  locale,
}: Readonly<{
  currencies: ReadonlyArray<CurrencyTotals>;
  categories: ReadonlyArray<Category>;
  period: AppliedDashboardPeriod;
  locale: Locale;
}>): InicioSummary => {
  const known = new Map<CategoryId, Category>(
    categories.map((category) => [category.id, category])
  );

  return {
    requested: period.requested,
    period: periodLabel(period, locale),
    currencies: currencies.map(({ currency, outflow, inflow }) => ({
      currency,
      spent: formatMoneyWithCode({ money: outflow.sum, locale }),
      inflow: formatMoneyWithCode({ money: inflow.sum, locale }),
      bars: outflow.categories.flatMap(({ categoryId, sum, share }) =>
        Option.match(Option.fromUndefinedOr(known.get(categoryId)), {
          onNone: () => [],
          onSome: (category) => [
            {
              category,
              tone: categoryTone(category.id),
              amount: formatMoneyWithCode({ money: sum, locale }),
              share,
            },
          ],
        })
      ),
    })),
  };
};
