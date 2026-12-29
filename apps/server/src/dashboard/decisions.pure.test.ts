import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Option, Schema } from "effect";
import {
  type Category,
  type CategoryId,
  CategoryLabel,
  categoryIds,
} from "~/categories/model.pure";
import { IanaTimeZone } from "~/kernel/context.pure";
import { type Currency, Money, type MoneyGroup, MoneyGroups } from "~/kernel/money.pure";
import { AppliedDashboardPeriod, resolveDashboardPeriod } from "~/kernel/time.pure";
import {
  collectDashboardCategoryReferences,
  collectLayoutWidgets,
  dashboardCatalog,
  dashboardMoneyGroupsFromMetrics,
  dashboardMoneyGroupsFromSums,
  dashboardProjectionRanges,
  defaultDashboard,
  makeCatalogWidget,
  projectAggregateBudgetSpent,
  projectAggregateChart,
  projectAggregateMetric,
} from "./decisions.pure";
import {
  BudgetBarWidget,
  CustomMetricWidget,
  DashboardChartBucket,
  DashboardDocument,
  type DashboardProjectionRange,
  type ProjectedContribution,
  SpendingChartWidget,
  TransactionListLimit,
  TransactionListWidget,
  Widget,
  WidgetId,
} from "./model.pure";

const { restaurantes, mercado, transporte } = categoryIds;

const id = (index: number): WidgetId =>
  WidgetId.make(`20000000-0000-4000-8000-00000000000${index}`);

const newYork = IanaTimeZone.make("America/New_York");

const money = (amount: string, currency: Currency = "COP"): Money =>
  Money.make({ amount: BigDecimal.fromStringUnsafe(amount), currency });

const group = (currency: Currency, inflow: string, outflow: string): typeof MoneyGroup.Encoded => ({
  currency,
  inflow: { amount: inflow, currency },
  outflow: { amount: outflow, currency },
});

const encodeGroups = Schema.encodeSync(Schema.toCodecJson(MoneyGroups));

type Facts = Pick<ProjectedContribution, "categoryId" | "direction" | "count"> &
  Readonly<{ maximum: string; currency: Currency }>;

const contribution = (sum: string, overrides: Partial<Facts> = {}): ProjectedContribution => {
  const { maximum = sum, currency = "COP", ...facts } = overrides;

  return {
    categoryId: restaurantes,
    direction: "outflow",
    count: 1n,
    ...facts,
    sum: money(sum, currency),
    maximum: money(maximum, currency),
  };
};

const chart = (
  overrides: Partial<Pick<SpendingChartWidget, "groupBy" | "period" | "categories">>
): SpendingChartWidget =>
  SpendingChartWidget.make({ id: id(1), groupBy: "category", period: "this-month", ...overrides });

const metric = (
  aggregation: CustomMetricWidget["aggregation"],
  categories: NonNullable<CustomMetricWidget["categories"]> = [restaurantes, mercado]
): CustomMetricWidget =>
  CustomMetricWidget.make({
    id: id(1),
    label: "Total",
    aggregation,
    period: "this-month",
    categories,
  });

const budgetBar = BudgetBarWidget.make({ id: id(2), categoryId: restaurantes, currency: "COP" });

const known = new Map<string, Category>(
  [restaurantes, mercado, transporte].map((categoryId) => [
    categoryId,
    { id: categoryId, label: CategoryLabel.make(`Label ${categoryId}`) },
  ])
);

const lookupCategory = (categoryId: string): Option.Option<Category> =>
  Option.fromUndefinedOr(known.get(categoryId));

const catalog = dashboardCatalog({ restaurantCategoryId: restaurantes });

const defaults = defaultDashboard({
  restaurantCategoryId: restaurantes,
  widgetIds: [id(1), id(2), id(3), id(4)],
});

it("offers one valid preset per Widget type in catalog order", () => {
  const widgets = catalog.map((entry, index) => makeCatalogWidget({ entry, id: id(index) }));

  expect(widgets.map((widget) => Schema.decodeSync(Widget)(widget))).toMatchObject([
    { id: id(0), type: "spending-chart" },
    { id: id(1), type: "budget-bar", categoryId: restaurantes, currency: "COP" },
    { id: id(2), type: "transaction-list" },
    { id: id(3), type: "custom-metric", label: "Ingresos y gastos del mes" },
  ]);
  expect(catalog[3]).toMatchObject({
    name: "Ingresos y gastos del mes",
    description: "Muestra ingresos y gastos del mes por moneda.",
  });
});

it("stacks the default Dashboard as two rows of two Widgets in reading order", () => {
  const row = { node: { kind: "split", axis: "row", children: [{ weight: 1 }, { weight: 1 }] } };

  expect(Schema.decodeSync(DashboardDocument)(defaults)).toMatchObject({
    title: "Tablero",
    layout: {
      kind: "split",
      axis: "column",
      children: [
        { weight: 1, ...row },
        { weight: 1, ...row },
      ],
    },
  });
  expect(collectLayoutWidgets(defaults.layout)).toEqual(
    catalog.map((entry, index) => makeCatalogWidget({ entry, id: id(index + 1) }))
  );
});

it("collects every Category reference with its Widget and field", () => {
  const limit = TransactionListLimit.make(5);

  const widgets = [
    chart({ categories: [mercado, restaurantes] }),
    budgetBar,
    { ...metric("sum"), id: id(3), categories: [transporte] },
    TransactionListWidget.make({ id: id(4), limit }),
    TransactionListWidget.make({ id: id(5), limit, categories: [mercado] }),
  ];

  const document = Schema.decodeUnknownSync(DashboardDocument)({
    title: "Casa",
    layout: {
      kind: "split",
      axis: "row",
      children: widgets.map((widget) => ({ weight: 1, node: { kind: "leaf", widget } })),
    },
  });

  expect(collectDashboardCategoryReferences(document)).toEqual([
    { categoryId: mercado, widgetId: id(1), field: "categories.0" },
    { categoryId: restaurantes, widgetId: id(1), field: "categories.1" },
    { categoryId: restaurantes, widgetId: id(2), field: "categoryId" },
    { categoryId: transporte, widgetId: id(3), field: "categories.0" },
    { categoryId: mercado, widgetId: id(5), field: "categories.0" },
  ]);
});

it("sums Money per Currency and direction in alphabetic order without netting", () => {
  const groups = dashboardMoneyGroupsFromSums([
    { direction: "outflow", money: money("3", "USD") },
    { direction: "outflow", money: money("9007199254740993.15") },
    { direction: "inflow", money: money("5") },
    { direction: "outflow", money: money("0.1") },
    { direction: "inflow", money: money("7", "EUR") },
  ]);

  expect(encodeGroups(groups)).toEqual([
    group("COP", "5", "9007199254740993.25"),
    group("EUR", "7", "0"),
    group("USD", "0", "3"),
  ]);
  expect(dashboardMoneyGroupsFromSums([])).toEqual([]);
});

it("finalizes sums and maxima as they are and averages half-even at the Currency's precision", () => {
  const groups = dashboardMoneyGroupsFromMetrics([
    { aggregation: "sum", direction: "inflow", money: money("9007199254740993.15") },
    { aggregation: "average", direction: "outflow", sum: money("5.01"), count: 2n },
    { aggregation: "maximum", direction: "inflow", money: money("8.75", "USD") },
    { aggregation: "average", direction: "outflow", sum: money("2.01", "USD"), count: 2n },
    { aggregation: "average", direction: "inflow", sum: money("2.03", "EUR"), count: 2n },
    { aggregation: "average", direction: "outflow", sum: money("5", "JPY"), count: 2n },
  ]);

  expect(encodeGroups(groups)).toEqual([
    group("COP", "9007199254740993.15", "2.5"),
    group("EUR", "1.02", "0"),
    group("JPY", "0", "2"),
    group("USD", "8.75", "1"),
  ]);
});

it.each([
  ["sum", group("COP", "50", "24")],
  ["maximum", group("COP", "30", "9")],
  ["average", group("COP", "25", "4")],
] as const)("projects the %s of the selected Categories over every range", (aggregation, cop) => {
  const ranges = [
    {
      key: "",
      contributions: [
        contribution("10", { maximum: "9", count: 1n }),
        contribution("50", { maximum: "30", count: 2n, direction: "inflow" }),
        contribution("900", { maximum: "900", categoryId: transporte }),
        contribution("6", { currency: "USD" }),
      ],
    },
    {
      key: "",
      contributions: [
        contribution("8", { maximum: "5", count: 2n, categoryId: mercado }),
        contribution("6", { maximum: "3", count: 3n }),
      ],
    },
  ];

  expect(encodeGroups(projectAggregateMetric(metric(aggregation), ranges))).toEqual([
    cop,
    group("USD", "0", "6"),
  ]);
});

const chartRanges = [
  {
    key: "2026-03-01",
    contributions: [
      contribution("4", { categoryId: transporte }),
      contribution("3", { categoryId: mercado }),
      contribution("2", { currency: "USD" }),
      contribution("1"),
    ],
  },
  { key: "2026-03-02", contributions: [] },
  {
    key: "2026-03-03",
    contributions: [
      contribution("9", { direction: "inflow" }),
      contribution("6", { categoryId: transporte }),
      contribution("5"),
    ],
  },
];

const encodeBuckets = Schema.encodeSync(
  DashboardChartBucket.pipe(Schema.toCodecJson, Schema.Array)
);

const chartBuckets = (
  widget: SpendingChartWidget,
  ranges: Parameters<typeof projectAggregateChart>[0]["ranges"] = chartRanges
): Option.Option<ReturnType<typeof encodeBuckets>> =>
  Option.map(projectAggregateChart({ widget, ranges, lookupCategory }), encodeBuckets);

it("groups a category chart by CategoryId whatever the input order and applies its filter", () => {
  const bucket = (
    categoryId: CategoryId,
    ...moneyGroups: (typeof DashboardChartBucket.Encoded)["moneyGroups"]
  ): typeof DashboardChartBucket.Encoded => ({
    key: { kind: "category", category: { id: categoryId, label: `Label ${categoryId}` } },
    moneyGroups,
  });

  const restaurants = bucket(restaurantes, group("COP", "9", "6"), group("USD", "0", "2"));
  const transport = bucket(transporte, group("COP", "0", "10"));

  expect(chartBuckets(chart({}))).toEqual(
    Option.some([restaurants, bucket(mercado, group("COP", "0", "3")), transport])
  );
  expect(chartBuckets(chart({ categories: [transporte, restaurantes] }))).toEqual(
    Option.some([restaurants, transport])
  );
});

it("gives no category chart when one of its Categories cannot be looked up", () => {
  const contributions = [contribution("1"), contribution("2", { categoryId: categoryIds.viajes })];

  expect(chartBuckets(chart({}), [{ key: "", contributions }])).toEqual(Option.none());
});

it("gives a day or month chart one bucket per range that has selected facts", () => {
  expect(chartBuckets(chart({ groupBy: "day", categories: [restaurantes, mercado] }))).toEqual(
    Option.some([
      {
        key: { kind: "day", date: "2026-03-01" },
        moneyGroups: [group("COP", "0", "4"), group("USD", "0", "2")],
      },
      { key: { kind: "day", date: "2026-03-03" }, moneyGroups: [group("COP", "9", "5")] },
    ])
  );
  expect(
    chartBuckets(chart({ groupBy: "month" }), [
      { key: "2026-02", contributions: [] },
      { key: "2026-03", contributions: [contribution("7")] },
    ])
  ).toEqual(
    Option.some([
      { key: { kind: "month", month: "2026-03" }, moneyGroups: [group("COP", "0", "7")] },
    ])
  );
});

it("counts only outflows of the Budget's Category and Currency as spent", () => {
  const contributions = [
    contribution("10.25"),
    contribution("100", { direction: "inflow" }),
    contribution("200", { currency: "USD" }),
    contribution("400", { categoryId: mercado }),
  ];

  const spent = projectAggregateBudgetSpent(budgetBar, [
    { key: "", contributions },
    { key: "", contributions: [contribution("0.5")] },
  ]);

  expect(Schema.encodeSync(Money)(spent)).toEqual({ amount: "10.75", currency: "COP" });
});

const springForwardWeek = DateTime.makeUnsafe("2026-03-12T12:00:00Z");

const range = (key: string, from: string, toExclusive: string): DashboardProjectionRange => ({
  key,
  from: Date.parse(from),
  toExclusive: Date.parse(toExclusive),
});

const localMarch = ["2026-03-01T05:00:00Z", "2026-04-01T04:00:00Z"] as const;

it.each([
  {
    title: "seven local days, the last one 23 hours long, for a day chart",
    widget: chart({ groupBy: "day", period: "last-week" }),
    ranges: [
      range("2026-03-02", "2026-03-02T05:00:00Z", "2026-03-03T05:00:00Z"),
      range("2026-03-03", "2026-03-03T05:00:00Z", "2026-03-04T05:00:00Z"),
      range("2026-03-04", "2026-03-04T05:00:00Z", "2026-03-05T05:00:00Z"),
      range("2026-03-05", "2026-03-05T05:00:00Z", "2026-03-06T05:00:00Z"),
      range("2026-03-06", "2026-03-06T05:00:00Z", "2026-03-07T05:00:00Z"),
      range("2026-03-07", "2026-03-07T05:00:00Z", "2026-03-08T05:00:00Z"),
      range("2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"),
    ],
  },
  {
    title: "one complete local month for a month chart",
    widget: chart({ groupBy: "month", period: "this-month" }),
    ranges: [range("2026-03", ...localMarch)],
  },
  {
    title: "the complete current local month for a budget-bar",
    widget: budgetBar,
    ranges: [range("", ...localMarch)],
  },
  {
    title: "its whole period without a key for a category chart",
    widget: chart({ groupBy: "category", period: "last-week" }),
    ranges: [range("", "2026-03-02T05:00:00Z", "2026-03-09T04:00:00Z")],
  },
  {
    title: "its whole period without a key for a metric",
    widget: metric("sum"),
    ranges: [range("", ...localMarch)],
  },
])("across a daylight-saving change asks for $title", ({ widget, ranges }) => {
  expect(dashboardProjectionRanges(widget, springForwardWeek, newYork)).toEqual(ranges);
});

const saturdayEvening = DateTime.makeUnsafe("2026-07-12T02:00:00Z");

const sundayEvening = DateTime.makeUnsafe("2026-07-13T02:00:00Z");

it.for([
  ["this-week", saturdayEvening, newYork, "2026-07-06T04", "2026-07-13T04"],
  ["this-week", sundayEvening, newYork, "2026-07-06T04", "2026-07-13T04"],
  ["last-week", saturdayEvening, newYork, "2026-06-29T04", "2026-07-06T04"],
  ["last-week", springForwardWeek, newYork, "2026-03-02T05", "2026-03-09T04"],
  ["this-month", saturdayEvening, newYork, "2026-07-01T04", "2026-08-01T04"],
  ["last-month", saturdayEvening, newYork, "2026-06-01T04", "2026-07-01T04"],
  ["last-7-days", saturdayEvening, newYork, "2026-07-05T04", "2026-07-12T04"],
  ["last-7-days", saturdayEvening, "Asia/Tokyo", "2026-07-05T15", "2026-07-12T15"],
  ["last-30-days", saturdayEvening, newYork, "2026-06-12T04", "2026-07-12T04"],
] as const)("resolves %s at %s in %s", ([requested, now, timeZone, from, toExclusive]) => {
  const zone = IanaTimeZone.make(timeZone);
  const period = resolveDashboardPeriod({ now, period: requested, timeZone: zone });

  expect(Schema.encodeSync(AppliedDashboardPeriod)(period)).toEqual({
    requested,
    timeZone,
    from: `${from}:00:00.000Z`,
    toExclusive: `${toExclusive}:00:00.000Z`,
  });
});
