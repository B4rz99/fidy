import { BigDecimal, DateTime, Option, Schema } from "effect";
import { expect, it } from "vitest";
import { CategoryId, CategoryLabel } from "~/categories/model.pure";
import type { WeeklyPeriods } from "~/insights/model.pure";
import { IanaTimeZone } from "~/kernel/context.pure";
import { type Currency, Money } from "~/kernel/money.pure";
import { buildWeeklySummary, presentWeeklySummary, summarizeWeek } from "./decisions.pure";
import { WeeklySummaryOutcome, WeeklySummaryPayload } from "./model.pure";

type Facts = Parameters<typeof summarizeWeek>[0]["current"];

type Fact = readonly [
  direction: "inflow" | "outflow",
  amount: string,
  currency?: Currency,
  category?: number,
];

const category = (id: number): CategoryId =>
  CategoryId.make(`10000000-0000-4000-8000-00000000000${id}`);

const facts = (...rows: ReadonlyArray<Fact>): Facts =>
  rows.map(([direction, amount, currency = "COP", id = 1]) => ({
    direction,
    categoryId: category(id),
    sum: Money.make({
      amount: BigDecimal.fromStringUnsafe(amount),
      currency,
    }),
  }));

const period = (from: string, to: string): WeeklyPeriods["current"] => ({
  from: DateTime.makeUnsafe(from),
  toExclusive: DateTime.makeUnsafe(to),
});

const periods: WeeklyPeriods = {
  current: period("2026-10-05T23:00:00Z", "2026-10-12T23:00:00Z"),
  previous: period("2026-09-28T23:00:00Z", "2026-10-05T23:00:00Z"),
};

const summarize = (current: Facts, previous: Facts = []): WeeklySummaryOutcome =>
  summarizeWeek({ periods, financialRevision: 7, current, previous });

const payloadOf = (outcome: WeeklySummaryOutcome): WeeklySummaryPayload =>
  WeeklySummaryOutcome.$match(outcome, {
    Summary: ({ payload }) => payload,
    NoActivity: () => expect.fail("Expected a weekly summary"),
  });

const persisted = Schema.encodeSync(Schema.toCodecJson(WeeklySummaryPayload));

const comparison = (
  currency: string,
  [current, previous, change, difference]: readonly [string, string, string, string]
): Schema.Json => ({
  current: { amount: current, currency },
  previous: { amount: previous, currency },
  change,
  absoluteDelta: { amount: difference, currency },
});

it("compares exact totals per Currency and direction without netting them", () => {
  const outcome = summarize(
    facts(
      ["outflow", "3", "USD"],
      ["inflow", "9007199254740993.15"],
      ["inflow", "0.85", "COP", 2],
      ["outflow", "5"]
    ),
    facts(["outflow", "4", "EUR"], ["outflow", "3", "USD"], ["inflow", "1"], ["outflow", "7.5"])
  );

  expect(persisted(payloadOf(outcome))).toMatchObject({
    financialRevision: 7,
    groups: [
      {
        currency: "COP",
        inflow: comparison("COP", ["9007199254740994", "1", "Increased", "9007199254740993"]),
        outflow: comparison("COP", ["5", "7.5", "Decreased", "2.5"]),
      },
      {
        currency: "EUR",
        inflow: comparison("EUR", ["0", "0", "Unchanged", "0"]),
        outflow: comparison("EUR", ["0", "4", "Decreased", "4"]),
        topOutflowCategories: [],
      },
      { currency: "USD", outflow: comparison("USD", ["3", "3", "Unchanged", "0"]) },
    ],
  });
});

it("leads with the three largest outflow Categories, then CategoryId", () => {
  const outcome = summarize(
    facts(
      ["outflow", "2", "COP", 5],
      ["outflow", "3", "COP", 4],
      ["outflow", "3", "COP", 2],
      ["outflow", "1.5", "COP", 3],
      ["outflow", "1.6", "COP", 3],
      ["inflow", "90", "COP", 6],
      ["outflow", "80", "USD", 7]
    )
  );

  expect(persisted(payloadOf(outcome))).toMatchObject({
    groups: [
      {
        topOutflowCategories: [
          { categoryId: category(3), outflow: { amount: "3.1", currency: "COP" } },
          { categoryId: category(2), outflow: { amount: "3", currency: "COP" } },
          { categoryId: category(4), outflow: { amount: "3", currency: "COP" } },
        ],
      },
      { topOutflowCategories: [{ categoryId: category(7) }] },
    ],
  });
});

it("leaves zero amounts out of the top Categories", () => {
  const outcome = summarize(facts(["outflow", "0", "COP", 1], ["outflow", "2", "COP", 2]));

  expect(payloadOf(outcome).groups[0].topOutflowCategories.map((top) => top.categoryId)).toEqual([
    category(2),
  ]);
});

it.each([
  { name: "no facts", current: facts() },
  { name: "only zero amounts", current: facts(["inflow", "0"], ["outflow", "0", "USD"]) },
])("gives no summary for a week with $name", ({ current }) => {
  expect(summarize(current, facts(["outflow", "12"]))).toEqual(WeeklySummaryOutcome.NoActivity());
});

it("builds a summary only from facts of exactly the captured periods", () => {
  const { current, previous } = periods;

  const build = (
    first: WeeklyPeriods["current"],
    second: WeeklyPeriods["current"]
  ): WeeklySummaryOutcome =>
    buildWeeklySummary({
      periods,
      facts: {
        revision: 3,
        periods: [
          { period: first, aggregates: facts(["inflow", "2"]) },
          { period: second, aggregates: facts(["inflow", "5"]) },
        ],
      },
    });

  expect(persisted(payloadOf(build(current, previous)))).toMatchObject({
    financialRevision: 3,
    groups: [{ inflow: comparison("COP", ["2", "5", "Decreased", "3"]) }],
  });

  const second = { seconds: 1 };

  for (const [first, other] of [
    [previous, current],
    [{ ...current, from: DateTime.add(current.from, second) }, previous],
    [{ ...current, toExclusive: DateTime.add(current.toExclusive, second) }, previous],
    [current, { ...previous, from: DateTime.subtract(previous.from, second) }],
    [current, { ...previous, toExclusive: DateTime.subtract(previous.toExclusive, second) }],
  ] as const) {
    expect(() => build(first, other)).toThrow(
      "Weekly aggregate bounds do not match captured report periods"
    );
  }
});

it("refuses periods that are not adjacent even without activity", () => {
  expect(() =>
    summarizeWeek({
      periods: { current: periods.current, previous: periods.current },
      financialRevision: 0,
      current: [],
      previous: [],
    })
  ).toThrow("Schema validation failed");
});

const present = (
  payload: WeeklySummaryPayload,
  labels: ReadonlyArray<string> = ["Mercado", "Salud"]
): ReturnType<typeof presentWeeklySummary> =>
  presentWeeklySummary({
    payload,
    categories: labels.map((label, index) => ({
      id: category(index + 1),
      label: CategoryLabel.make(label),
    })),
    timeZone: IanaTimeZone.make("America/Bogota"),
  });

it("presents every Currency in Spanish with decimal commas and local cutoffs", () => {
  const payload = payloadOf(
    summarize(
      facts(["outflow", "20.25"], ["outflow", "5.5", "USD", 2], ["outflow", "7", "USD"]),
      facts(["outflow", "40.5"], ["inflow", "3.75", "EUR"])
    )
  );

  expect(present(payload)).toEqual(
    Option.some({
      period: "Del 5/10/2026 18:00 al 12/10/2026 18:00 (America/Bogota)",
      currencies: ["COP", "EUR", "USD"],
      sections: [
        {
          currency: "COP",
          text: "Ingresos 0 (sin cambio: 0); salidas 20,25 (disminuyeron: 20,25). Categorías: Mercado 20,25.",
        },
        {
          currency: "EUR",
          text: "Ingresos 0 (disminuyeron: 3,75); salidas 0 (sin cambio: 0).",
        },
        {
          currency: "USD",
          text: "Ingresos 0 (sin cambio: 0); salidas 12,5 (aumentaron: 12,5). Categorías: Mercado 7, Salud 5,5.",
        },
      ],
    })
  );
});

it("gives no presentation when a top Category has no label", () => {
  const payload = payloadOf(summarize(facts(["outflow", "7"], ["outflow", "5", "COP", 2])));

  expect(present(payload, ["Mercado"])).toEqual(Option.none());
});
