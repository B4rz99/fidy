import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Effect, Option, Result, Schema } from "effect";
import "~/api";
import { Budget, BudgetId } from "~/budgets/model.pure";
import { freePatCaller } from "~/canonical-operations/operations";
import { type Category, CategoryLabel, categoryIds } from "~/categories/model.pure";
import { IanaTimeZone } from "~/kernel/context.pure";
import { type Currency, Money } from "~/kernel/money.pure";
import { Transaction } from "~/transactions/model.pure";
import {
  DashboardCategoryNotFound,
  type DashboardFacts,
  DashboardUnavailable,
  DashboardView,
  DashboardWidgetView,
} from "./declarations";
import {
  BudgetBarWidget,
  CustomMetricWidget,
  type DashboardFailure,
  DuplicateWidgetId,
  InvalidDashboardResult,
  LastWidgetRemoval,
  type ProjectedRange,
  RegionNotFound,
  RootRegionResize,
  SelfPlacement,
  SpendingChartWidget,
  TransactionListLimit,
  TransactionListWidget,
  type Widget,
  WidgetId,
  WidgetNotFound,
} from "./model.pure";
import { renderDashboardView, toApiFailure } from "./operations";

const { restaurantes, mercado } = categoryIds;

const widgetId = WidgetId.make("20000000-0000-4000-8000-000000000001");

const chart = SpendingChartWidget.make({ id: widgetId, groupBy: "day", period: "this-month" });

const budgetBar = BudgetBarWidget.make({ id: widgetId, categoryId: restaurantes, currency: "COP" });

const list = TransactionListWidget.make({ id: widgetId, limit: TransactionListLimit.make(5) });

const metric = CustomMetricWidget.make({
  id: widgetId,
  label: "Total",
  aggregation: "sum",
  period: "this-month",
});

const appliedPeriod = {
  requested: "this-month",
  from: "2026-07-01T05:00:00.000Z",
  toExclusive: "2026-08-01T05:00:00.000Z",
  timeZone: "America/Bogota",
} as const;

const restaurants: Category = { id: restaurantes, label: CategoryLabel.make("Restaurantes") };

const cop = (amount: string): typeof Money.Encoded => ({ amount, currency: "COP" });

const available = {
  availability: "available",
  appliedPeriod,
  category: restaurants,
  currency: "COP",
  cap: cop("100"),
  spent: cop("40"),
  status: { type: "under", remaining: cop("60") },
} as const;

const moneyGroups = [{ currency: "COP", inflow: cop("1"), outflow: cop("2") }] as const;

const charted = {
  appliedPeriod,
  buckets: [{ key: { kind: "day", date: "2026-07-01" }, moneyGroups }],
} as const;

const malformedDay = { key: { kind: "day", date: "2026-7-01" }, moneyGroups } as const;

const accepts = (widget: Widget, result: unknown): boolean =>
  Result.isSuccess(
    Schema.decodeUnknownResult(Schema.toCodecJson(DashboardWidgetView))({ widget, result })
  );

it("pairs each rendered Widget only with its own kind of result", () => {
  const widgets = [chart, budgetBar, list, metric];

  const results = [charted, available, { transactions: [] }, { appliedPeriod, moneyGroups }];

  expect(widgets.map((widget) => results.map((result) => accepts(widget, result)))).toEqual([
    [true, false, false, false],
    [false, true, false, false],
    [false, false, true, false],
    [false, false, false, true],
  ]);
});

it.each([
  ["a malformed day key", chart, { ...charted, buckets: [malformedDay] }],
  [
    "a cap in another Currency",
    budgetBar,
    { ...available, cap: { amount: "100", currency: "USD" } },
  ],
  [
    "a remaining amount that contradicts cap minus spent",
    budgetBar,
    { ...available, status: { type: "under", remaining: cop("59") } },
  ],
  [
    "a status that contradicts cap minus spent",
    budgetBar,
    { ...available, status: { type: "reached" } },
  ],
] as const)("refuses a result with %s", (_, widget, result) => {
  expect(accepts(widget, result)).toBe(false);
});

const money = (amount: string, currency: Currency = "COP"): Money =>
  Money.make({ amount: BigDecimal.fromStringUnsafe(amount), currency });

const now = DateTime.makeUnsafe("2026-07-15T12:00:00Z");

const outflow = (sum: string, currency: Currency = "COP"): ProjectedRange["contributions"][0] => ({
  categoryId: restaurantes,
  direction: "outflow",
  sum: money(sum, currency),
  maximum: money(sum, currency),
  count: 1n,
});

const ranges = (...contributions: ProjectedRange["contributions"]): DashboardFacts["groups"] =>
  new Map([[widgetId, [{ key: "", contributions }]]]);

const budget = Budget.make({
  id: BudgetId.make("30000000-0000-4000-8000-000000000001"),
  categoryId: restaurantes,
  cap: money("100"),
  createdAt: now,
  updatedAt: now,
  groupName: "Alimentación",
});

const facts = (overrides: Partial<DashboardFacts>): DashboardFacts => ({
  groups: new Map(),
  lists: new Map(),
  budgets: [],
  categories: new Map([[restaurantes, restaurants]]),
  context: {
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone: IanaTimeZone.make("America/Bogota"),
  },
  ...overrides,
});

const render = (
  widget: Widget,
  overrides: Partial<DashboardFacts>
): ReturnType<typeof renderDashboardView> =>
  renderDashboardView({
    document: { title: "Casa", layout: { kind: "leaf", widget } },
    facts: facts(overrides),
    now,
  });

const encodeView = Schema.encodeEffect(Schema.toCodecJson(DashboardView));

const rendered = (
  widget: Widget,
  overrides: Partial<DashboardFacts>
): Effect.Success<ReturnType<typeof encodeView>> =>
  render(widget, overrides).pipe(Effect.flatMap(encodeView), Effect.runSync);

it("lists a Transaction with its Category and without notes or creation time", () => {
  const transaction = Schema.decodeSync(Schema.toCodecJson(Transaction))({
    id: "40000000-0000-4000-8000-000000000001",
    money: cop("12.5"),
    counterparty: "El Corral",
    direction: "outflow",
    categoryId: restaurantes,
    notes: "privado",
    occurredAt: "2026-07-02T12:00:00.000Z",
    createdAt: "2026-07-03T12:00:00.000Z",
    revision: 3,
  });

  const lists = new Map([[widgetId, [{ transaction, category: restaurants }]]]);

  expect(rendered(list, { lists })).toHaveProperty("layout.widget.result", {
    transactions: [
      {
        id: "40000000-0000-4000-8000-000000000001",
        money: cop("12.5"),
        counterparty: "El Corral",
        direction: "outflow",
        category: restaurants,
        occurredAt: "2026-07-02T12:00:00.000Z",
      },
    ],
  });
});

it("publishes a metric's applied local period with exact Money per Currency and direction", () => {
  const income = { ...outflow("7"), direction: "inflow" as const };
  const groups = ranges(outflow("3", "USD"), income, outflow("9007199254740993.15"));

  expect(rendered(metric, { groups })).toMatchObject({
    layout: {
      widget: {
        result: {
          appliedPeriod,
          moneyGroups: [
            { currency: "COP", inflow: cop("7"), outflow: cop("9007199254740993.15") },
            { currency: "USD", outflow: { amount: "3", currency: "USD" } },
          ],
        },
      },
    },
  });
});

it.each([
  ["40.25", { type: "under", remaining: cop("59.75") }],
  ["100", { type: "reached" }],
  ["100.5", { type: "over", overBy: cop("0.5") }],
])("shows a Budget of 100 with %s spent as its exact status", (spent, status) => {
  const result = { availability: "available", cap: cop("100"), spent: cop(spent), status };

  expect(rendered(budgetBar, { groups: ranges(outflow(spent)), budgets: [budget] })).toMatchObject({
    layout: { widget: { result } },
  });
});

it("shows a budget-bar without a Budget in its own Category and Currency as missing", () => {
  const budgets = [
    { ...budget, categoryId: mercado },
    { ...budget, cap: money("5", "USD") },
  ];

  expect(rendered(budgetBar, { groups: ranges(outflow("1")), budgets })).toMatchObject({
    layout: {
      widget: {
        result: { availability: "missing-budget", category: restaurants, currency: "COP" },
      },
    },
  });
});

const unknownCategory = { ...outflow("1"), categoryId: mercado };

it.each<readonly [problem: string, widget: Widget, overrides: Partial<DashboardFacts>]>([
  ["a chart without its facts", chart, {}],
  ["a list without its facts", list, {}],
  ["a metric without its facts", metric, {}],
  ["a Budget without its facts", budgetBar, { budgets: [budget] }],
  ["a budget-bar whose Category is unknown", budgetBar, { categories: new Map() }],
  ["a day bucket with an invalid key", chart, { groups: ranges(outflow("1")) }],
  [
    "a chart with one unknown Category",
    { ...chart, groupBy: "category" },
    { groups: ranges(outflow("1"), unknownCategory) },
  ],
])("refuses the whole view for %s", (_, widget, overrides) => {
  expect(render(widget, overrides).pipe(Effect.flip, Effect.runSync)).toBeInstanceOf(
    DashboardUnavailable
  );
});

const failures: ReadonlyArray<
  readonly [
    failure: DashboardFailure | DashboardCategoryNotFound,
    code: "not_found" | "validation_failed",
    paths: ReadonlyArray<string>,
  ]
> = [
  [new WidgetNotFound({ widgetId, role: "edit-target" }), "not_found", []],
  [new WidgetNotFound({ widgetId, role: "placement-target" }), "not_found", []],
  [new RegionNotFound({ widgetIds: [widgetId] }), "not_found", []],
  [
    new DashboardCategoryNotFound({ categoryId: mercado, path: "widget.categories.0" }),
    "validation_failed",
    ["widget.categories.0"],
  ],
  [new DuplicateWidgetId({ widgetId }), "validation_failed", ["widget.id"]],
  [new LastWidgetRemoval({ widgetId }), "validation_failed", ["widgetId"]],
  [new RootRegionResize({ widgetIds: [widgetId] }), "validation_failed", ["widgetIds"]],
  [new SelfPlacement({ widgetId }), "validation_failed", ["at.besideWidget"]],
  [
    new InvalidDashboardResult({
      issues: [
        { path: Option.some("title"), message: "Too long" },
        { path: Option.some("layout.widget"), message: "Invalid" },
      ],
    }),
    "validation_failed",
    ["title", "layout.widget"],
  ],
];

it.each(failures)("publishes %s as %s", (failure, code, paths) => {
  const { error } = toApiFailure({ failure, caller: freePatCaller(["read", "dashboard"]) });

  expect(error.code).toBe(code);
  expect("fields" in error ? error.fields.map(({ path }) => path) : []).toEqual(paths);
});
