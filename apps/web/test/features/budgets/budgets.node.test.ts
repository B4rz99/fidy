import { BigDecimal, Option, Schema } from "effect";
import { expect, it } from "vitest";
import { Budget, BudgetStatusReport, Category } from "@/transport/client";
import type { BudgetEdit } from "@/features/budgets/model";
import { budgetFigures, budgetRemaining, summaryFigures } from "@/features/budgets/presentation";
import { type ValidWrite, validatedWrite } from "@/features/budgets/write-command";

type Amount = Readonly<{ currency: string; amount: string }>;

type Row = Readonly<{ currency: string; cap: string; spent: string }>;

const uuid = (index: number): string =>
  `24000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const period = {
  from: "2026-11-01T05:00:00Z",
  to: "2026-12-01T05:00:00Z",
  timeZone: "America/Bogota",
};

type Progress =
  | Readonly<{ type: "reached" }>
  | Readonly<{ type: "over"; overBy: Amount }>
  | Readonly<{ type: "under"; remaining: Amount }>;

const progress = ({ currency, cap, spent }: Row): Progress => {
  const left = BigDecimal.fromStringUnsafe(cap).pipe(
    BigDecimal.subtract(BigDecimal.fromStringUnsafe(spent))
  );

  const difference = { currency, amount: left.pipe(BigDecimal.abs, BigDecimal.format) };

  if (BigDecimal.isZero(left)) return { type: "reached" };

  return BigDecimal.isNegative(left)
    ? { type: "over", overBy: difference }
    : { type: "under", remaining: difference };
};

const report = (
  rows: ReadonlyArray<Row>,
  cashFlow: Readonly<{ income: ReadonlyArray<Amount>; expenses: ReadonlyArray<Amount> }> = {
    income: [],
    expenses: [],
  }
): BudgetStatusReport =>
  Schema.decodeSync(Schema.toCodecJson(BudgetStatusReport))({
    period,
    statuses: rows.map((row, index) => ({
      ...progress(row),
      period,
      budget: {
        id: uuid(index + 1),
        categoryId: uuid(index + 101),
        cap: { currency: row.currency, amount: row.cap },
        createdAt: period.from,
        updatedAt: period.from,
        groupName: "Hogar",
      },
      spent: { currency: row.currency, amount: row.spent },
    })),
    unbudgetedExpenses: [],
    cashFlow,
  });

const figures = (rows: ReadonlyArray<Row>): ReturnType<typeof budgetFigures> =>
  budgetFigures({ statuses: report(rows).statuses, locale: "es-CO" });

it("totals each Currency apart, in Currency order, and marks only the overspent one as over", () => {
  expect(
    figures([
      { currency: "USD", cap: "100", spent: "160.50" },
      { currency: "COP", cap: "300000", spent: "100000" },
      { currency: "JPY", cap: "10", spent: "10" },
      { currency: "COP", cap: "200000", spent: "250000" },
      { currency: "USD", cap: "50", spent: "5" },
    ])
  ).toEqual([
    {
      currency: "COP",
      budgeted: "COP 500.000,00",
      spent: "COP 350.000,00",
      remaining: "COP 150.000,00",
      over: false,
      percentage: 70,
    },
    {
      currency: "JPY",
      budgeted: "JPY 10",
      spent: "JPY 10",
      remaining: "JPY 0",
      over: false,
      percentage: 100,
    },
    {
      currency: "USD",
      budgeted: "USD 150,00",
      spent: "USD 165,50",
      remaining: "USD -15,50",
      over: true,
      percentage: 100,
    },
  ]);
});

it("keeps exact cents beyond the safe integer range", () => {
  expect(
    figures([{ currency: "COP", cap: "9007199254740993.12", spent: "9007199254740993.10" }])[0]
  ).toMatchObject({
    budgeted: "COP 9.007.199.254.740.993,12",
    spent: "COP 9.007.199.254.740.993,10",
    remaining: "COP 0,02",
    over: false,
  });
});

it("leaves a negative remaining amount for an overspent Budget", () => {
  const { statuses } = report([
    { currency: "USD", cap: "10", spent: "50.3" },
    { currency: "USD", cap: "50.3", spent: "10" },
  ]);

  expect(statuses.map((status) => BigDecimal.format(budgetRemaining(status)))).toEqual([
    "-40.3",
    "40.3",
  ]);
});

it("summarizes income, planned caps and all recorded expenses for every Currency of the month", () => {
  const summary = summaryFigures({
    locale: "es-CO",
    report: report(
      [
        { currency: "USD", cap: "100", spent: "30" },
        { currency: "COP", cap: "300000", spent: "100000" },
        { currency: "JPY", cap: "500", spent: "0" },
        { currency: "COP", cap: "200000", spent: "50000" },
      ],
      {
        income: [
          { currency: "COP", amount: "650000" },
          { currency: "GBP", amount: "80" },
          { currency: "JPY", amount: "500" },
        ],
        expenses: [
          { currency: "COP", amount: "180000" },
          { currency: "EUR", amount: "35.5" },
          { currency: "USD", amount: "130" },
        ],
      }
    ),
  });

  expect(summary).toEqual([
    {
      currency: "COP",
      income: "COP 650.000,00",
      expenses: "COP 180.000,00",
      budgeted: "COP 500.000,00",
      balance: "COP 470.000,00",
      unallocated: "COP 150.000,00",
      overallocated: false,
      allocationAmount: "COP 150.000,00",
      remaining: "COP 320.000,00",
      over: false,
      percentage: 36,
    },
    {
      currency: "EUR",
      income: "EUR 0,00",
      expenses: "EUR 35,50",
      budgeted: "EUR 0,00",
      balance: "EUR -35,50",
      unallocated: "EUR 0,00",
      overallocated: false,
      allocationAmount: "EUR 0,00",
      remaining: "EUR -35,50",
      over: true,
      percentage: 0,
    },
    expect.objectContaining({ currency: "GBP", balance: "GBP 80,00", unallocated: "GBP 80,00" }),
    expect.objectContaining({ currency: "JPY", unallocated: "JPY 0", overallocated: false }),
    {
      currency: "USD",
      income: "USD 0,00",
      expenses: "USD 130,00",
      budgeted: "USD 100,00",
      balance: "USD -130,00",
      unallocated: "USD -100,00",
      overallocated: true,
      allocationAmount: "USD 100,00",
      remaining: "USD -30,00",
      over: true,
      percentage: 100,
    },
  ]);
});

const category = Category.make({
  id: Category.fields.id.make(uuid(101)),
  label: Category.fields.label.make("Restaurantes"),
});

const saved = Schema.decodeSync(Schema.toCodecJson(Budget))({
  id: uuid(1),
  categoryId: category.id,
  cap: { currency: "COP", amount: "100000" },
  createdAt: period.from,
  updatedAt: period.from,
  groupName: "Alimentación",
});

const write = (
  edit: Partial<BudgetEdit>,
  target: Partial<BudgetEdit["target"]> = {}
): Option.Option<ValidWrite> =>
  validatedWrite({
    month: "2026-11",
    edit: {
      target: { category, budget: Option.none(), wholeGroup: Option.none(), ...target },
      amount: "1.000",
      currency: "COP",
      groupName: "Alimentación",
      ...edit,
    },
  });

const oneThousand = { currency: "COP", amount: BigDecimal.fromStringUnsafe("1000") };

const payload = {
  categoryId: category.id,
  cap: oneThousand,
  month: "2026-11",
  groupName: "Alimentación",
};

it("reads a cap with Colombian grouping as whole pesos and creates or updates the Budget", () => {
  const create = write({});
  const update = write({}, { budget: Option.some(saved) });

  expect(create).toEqual(Option.some({ type: "create", input: { payload } }));
  expect(update).toEqual(
    Option.some({
      type: "update",
      input: { params: { id: saved.id }, payload: { month: "2026-11", cap: oneThousand } },
    })
  );
  expect(write({ groupName: "Viaje" }, { budget: Option.some(saved) })).toEqual(
    Option.some({
      type: "update",
      input: {
        params: { id: saved.id },
        payload: { month: "2026-11", cap: oneThousand, groupName: "Viaje" },
      },
    })
  );
});

it("changes a whole Budget Group, with its Currency only when it is another one", () => {
  const change = (currency: string): ReturnType<typeof write> =>
    write(
      { currency, groupName: "Hogar" },
      { budget: Option.some(saved), wholeGroup: Option.some("Alimentación") }
    );

  const group = { from: "Alimentación", name: "Hogar" };

  const sent = (changed: Readonly<Record<string, string>>): Option.Option<unknown> =>
    Option.some({
      type: "update",
      input: { params: { id: saved.id }, payload: { month: "2026-11", group: changed } },
    });

  expect(change("COP")).toEqual(sent(group));
  expect(change("USD")).toEqual(sent({ ...group, currency: "USD" }));
});

it.each([
  ["a foreign decimal separator", { amount: "12.50" }],
  ["more decimals than the Currency has", { amount: "12,505" }],
  ["zero", { amount: "0" }],
  ["an unknown Currency", { currency: "PESOS" }],
])("refuses a cap with %s", (_case, edit) => {
  expect(write(edit)).toEqual(Option.none());
});
