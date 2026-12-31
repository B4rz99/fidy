import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Effect, Exit, Schema } from "effect";
import { CategoryId } from "~/categories/model.pure";
import { IanaTimeZone } from "~/kernel/context.pure";
import { type Currency, CurrencyMismatch, Money } from "~/kernel/money.pure";
import {
  advanceBudgetLatch,
  budgetMonthPeriod,
  calculateBudgetStatus,
  deriveCurrentBudgetMonth,
  hasExactBudgetProgress,
} from "./decisions.pure";
import { AppliedBudgetMonth, BudgetId, type BudgetMonthLatch, BudgetStatus } from "./model.pure";

const money = (amount: string, currency: Currency = "USD"): Money =>
  Money.make({ amount: BigDecimal.fromStringUnsafe(amount), currency });

const opened = DateTime.makeUnsafe("2026-03-01T05:00:00Z");

const budget = {
  id: BudgetId.make("0b8f2a34-5c1d-4e6f-8a9b-1c2d3e4f5a6b"),
  categoryId: CategoryId.make("1c9f3b45-6d2e-4f70-9bac-2d3e4f5a6b7c"),
  cap: money("125.55"),
  createdAt: opened,
  updatedAt: opened,
  groupName: "Hogar",
};

const period = {
  from: opened,
  to: DateTime.makeUnsafe("2026-04-01T05:00:00Z"),
  timeZone: IanaTimeZone.make("America/Bogota"),
};

it.each([
  ["2026-04-01T03:59:59.999Z", "2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z"],
  ["2026-04-01T04:00:00.000Z", "2026-04-01T04:00:00.000Z", "2026-05-01T04:00:00.000Z"],
  ["2026-11-20T12:00:00.000Z", "2026-11-01T04:00:00.000Z", "2026-12-01T05:00:00.000Z"],
])("derives the New York Budget month that contains %s", (now, from, to) => {
  const timeZone = IanaTimeZone.make("America/New_York");
  const month = deriveCurrentBudgetMonth({ now: DateTime.makeUnsafe(now), timeZone });

  expect(Schema.encodeSync(AppliedBudgetMonth)(month)).toStrictEqual({ from, to, timeZone });
});

it.effect.each([
  ["125.54", { type: "under", remaining: { amount: "0.01", currency: "USD" } }],
  ["125.55", { type: "reached" }],
  ["200", { type: "over", overBy: { amount: "74.45", currency: "USD" } }],
] as const)("describes %s USD spent of 125.55 with the exact difference", ([spent, difference]) =>
  Effect.gen(function* () {
    const { cap } = budget;
    const status = yield* calculateBudgetStatus({ budget, period, spent: money(spent) });
    const march = yield* Schema.encodeEffect(AppliedBudgetMonth)(period);

    expect(yield* Schema.encodeEffect(BudgetStatus)(status)).toStrictEqual({
      budget: {
        ...budget,
        cap: { amount: "125.55", currency: "USD" },
        createdAt: march.from,
        updatedAt: march.from,
      },
      period: march,
      spent: { amount: spent, currency: "USD" },
      ...difference,
    });
    expect(hasExactBudgetProgress({ cap, spent: money(spent), status })).toBe(true);
    expect(hasExactBudgetProgress({ cap, spent: money("125.53"), status })).toBe(false);
  })
);

it.effect("refuses to compare a cap with spending in another Currency", () =>
  Effect.gen(function* () {
    const spent = money("130", "COP");
    const latch: BudgetMonthLatch = { budgetId: budget.id, period, highestReached: 0 };
    const mismatch = Exit.fail(new CurrencyMismatch({ left: "USD", right: "COP" }));

    expect(yield* Effect.exit(calculateBudgetStatus({ budget, period, spent }))).toStrictEqual(
      mismatch
    );
    expect(yield* Effect.exit(advanceBudgetLatch({ budget, latch, spent }))).toStrictEqual(
      mismatch
    );
  })
);

it.effect.each([
  [
    ["100.43", 0, []],
    ["100.44", 80, [80]],
    ["125.54", 80, []],
    ["20", 80, []],
    ["125.55", 100, [100]],
    ["300", 100, []],
    ["100.44", 100, []],
    ["0", 100, []],
  ],
  [
    ["125.56", 100, [80, 100]],
    ["500", 100, []],
  ],
] as const)("reports each threshold once a month and never lowers the latch: %j", (steps) => {
  let latch: BudgetMonthLatch = { budgetId: budget.id, period, highestReached: 0 };

  return Effect.forEach(steps, ([spent, highestReached, newlyReached]) =>
    Effect.gen(function* () {
      const advanced = yield* advanceBudgetLatch({ budget, latch, spent: money(spent) });

      expect(advanced, spent).toStrictEqual({
        latch: { budgetId: budget.id, period, highestReached },
        newlyReached,
      });
      latch = advanced.latch;
    })
  );
});

it.effect.prop(
  "emits crossings exactly once across arbitrary spending revisions",
  { revisions: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 20000 }))) },
  ({ revisions }) =>
    Effect.gen(function* () {
      let latch: BudgetMonthLatch = { budgetId: budget.id, period, highestReached: 0 };
      const emitted: number[] = [];
      let peak = 0;

      yield* Effect.forEach(
        revisions,
        Effect.fnUntraced(function* (cents) {
          const spent = Money.make({ amount: BigDecimal.make(BigInt(cents), 2), currency: "USD" });
          const result = yield* advanceBudgetLatch({ budget, latch, spent });
          latch = result.latch;
          emitted.push(...result.newlyReached);
          peak = Math.max(peak, cents);
          expect(emitted).toStrictEqual([80, 100].filter((level) => peak * 100 >= 12555 * level));
        }),
        { concurrency: 1, discard: true }
      );
    })
);

it("starts a requested budget month at local midnight in Bogotá", () => {
  expect(budgetMonthPeriod({ month: "2026-03", timeZone: period.timeZone })).toStrictEqual(period);
});
