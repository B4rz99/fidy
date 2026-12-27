import { expect, it } from "@effect/vitest";
import { BigDecimal, Effect, Schema } from "effect";
import { type Currency, Money, encodeMoneyAmount } from "~/kernel/money.pure";
import { CategoryId } from "~/categories/model.pure";
import type { Direction, EffectiveTransactionAggregate } from "./model.pure";
import { summarizeTransactionTotals } from "./decisions.pure";

const housing = Schema.decodeSync(CategoryId)("10000000-0000-4000-8000-000000000005");

const groceries = Schema.decodeSync(CategoryId)("10000000-0000-4000-8000-000000000003");

const aggregate = ({
  categoryId,
  direction,
  currency,
  amount,
}: Readonly<{
  categoryId: CategoryId;
  direction: Direction;
  currency: Currency;
  amount: string;
}>): EffectiveTransactionAggregate => {
  const money = { currency, amount: BigDecimal.fromStringUnsafe(amount) };

  return { categoryId, direction, sum: money, maximum: money, count: 1n };
};

type Shown = Readonly<{
  currency: Currency;
  outflow: string;
  inflow: string;
  categories: ReadonlyArray<readonly [CategoryId, number]>;
}>;

const shown = (totals: ReturnType<typeof summarizeTransactionTotals>): ReadonlyArray<Shown> =>
  totals.map(({ currency, outflow, inflow }) => ({
    currency,
    outflow: BigDecimal.format(outflow.sum.amount),
    inflow: BigDecimal.format(inflow.sum.amount),
    categories: outflow.categories.map(({ categoryId, share }) => [categoryId, share] as const),
  }));

it("totals each Currency's spend and income and orders Categories by spend with their share", () => {
  const totals = summarizeTransactionTotals([
    aggregate({ categoryId: groceries, direction: "outflow", currency: "COP", amount: "250000.5" }),
    aggregate({ categoryId: housing, direction: "outflow", currency: "COP", amount: "750000" }),
    aggregate({ categoryId: housing, direction: "inflow", currency: "COP", amount: "4800000" }),
    aggregate({ categoryId: groceries, direction: "outflow", currency: "USD", amount: "12" }),
  ]);

  expect(shown(totals)).toEqual([
    {
      currency: "COP",
      outflow: "1000000.5",
      inflow: "4800000",
      categories: [
        [housing, 750000 / 1000000.5],
        [groceries, 250000.5 / 1000000.5],
      ],
    },
    { currency: "USD", outflow: "12", inflow: "0", categories: [[groceries, 1]] },
  ]);
  expect(totals[1]?.inflow.categories).toEqual([]);
});

it("gives no share when a direction's total is not positive", () => {
  const [cop] = summarizeTransactionTotals([
    aggregate({ categoryId: housing, direction: "outflow", currency: "COP", amount: "0" }),
  ]);

  expect(cop?.outflow.categories.map(({ share }) => share)).toEqual([0]);
});

it("breaks equal-amount category totals by ascending category identity", () => {
  const [cop] = summarizeTransactionTotals([
    aggregate({ categoryId: housing, direction: "outflow", currency: "COP", amount: "50" }),
    aggregate({ categoryId: groceries, direction: "outflow", currency: "COP", amount: "50" }),
  ]);

  expect(cop?.outflow.categories.map(({ categoryId }) => categoryId)).toEqual([groceries, housing]);
});

const positiveUnits = Schema.BigInt.check(Schema.isGreaterThanBigInt(0n));

const decimal = (units: bigint, scale: number): string => {
  if (scale === 0) return String(units);

  const text = String(units).padStart(scale + 1, "0");
  const fraction = text.slice(-scale).replace(/0+$/u, "");

  return text.slice(0, -scale) + (fraction === "" ? "" : "." + fraction);
};

const scales = { JPY: 0, USD: 2, KWD: 3, UYW: 4 } as const;

it.effect.prop(
  "conserves exact minor units, partitions reversals and ignores input order",
  [positiveUnits, positiveUnits, Schema.Literals(["JPY", "USD", "KWD", "UYW"])],
  ([first, second, currency]) =>
    Effect.gen(function* () {
      const scale = scales[currency];
      const amount = decimal(first, scale);
      const padded = amount.includes(".") ? amount + "00" : amount + ".00";
      const decoded = yield* Schema.decodeEffect(Money)({ amount: padded, currency });

      expect(encodeMoneyAmount(decoded.amount)).toBe(amount);
      expect(
        Schema.decodeOption(Money)({
          amount: decimal(first * 10n + 1n, scale + 1),
          currency,
        })._tag
      ).toBe("None");

      const rows = [
        aggregate({ categoryId: groceries, direction: "outflow", amount, currency }),
        aggregate({
          categoryId: housing,
          direction: "outflow",
          amount: decimal(second, scale),
          currency,
        }),
        aggregate({ categoryId: groceries, direction: "inflow", amount, currency }),
        aggregate({ categoryId: housing, direction: "outflow", amount: "1", currency: "COP" }),
      ];

      const totals = summarizeTransactionTotals(rows);
      const selected = totals.find((group) => group.currency === currency);

      expect(totals).toEqual(summarizeTransactionTotals(rows.toReversed()));
      expect(totals).toHaveLength(2);
      expect(selected).toBeDefined();

      if (selected === undefined) return;
      expect(encodeMoneyAmount(selected.outflow.sum.amount)).toBe(decimal(first + second, scale));
      expect(encodeMoneyAmount(selected.inflow.sum.amount)).toBe(amount);
      expect(selected.outflow.categories.map((item) => item.categoryId)).toEqual(
        first >= second ? [groceries, housing] : [housing, groceries]
      );
    })
);
