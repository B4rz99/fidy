import { expect, it } from "@effect/vitest";
import { Result, Schema, SchemaIssue } from "effect";
import { AppliedDashboardPeriod } from "~/kernel/time.pure";
import {
  DashboardBucket,
  DashboardCatalog,
  DashboardDocument,
  LayoutRegionSelector,
  Widget,
} from "./model.pure";

type Layout = typeof DashboardDocument.Encoded.layout;

const uuid = (index: number): string =>
  `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const uuids = (count: number): ReadonlyArray<string> =>
  Array.from({ length: count }, (_, index) => uuid(index));

const list = (index: number): typeof Widget.Encoded => ({
  id: uuid(index),
  type: "transaction-list",
  limit: 5,
});

const leaf = (index: number): Layout => ({ kind: "leaf", widget: list(index) });

const split = (
  axis: "row" | "column",
  [first, second, ...rest]: readonly [Layout, Layout, ...Array<Layout>]
): Layout => ({
  kind: "split",
  axis,
  children: [
    { weight: 1, node: first },
    { weight: 1, node: second },
    ...rest.map((node) => ({ weight: 1, node })),
  ],
});

const nested = (splits: number): Layout =>
  splits === 0
    ? leaf(100)
    : split(splits % 2 === 0 ? "row" : "column", [leaf(100 + splits), nested(splits - 1)]);

const columnOf = (start: number, count: number): Layout => {
  const rest = Array.from({ length: count - 2 }, (_, index) => leaf(start + index + 2));

  return split("column", [leaf(start), leaf(start + 1), ...rest]);
};

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();

type Issues = ReturnType<typeof formatIssues>["issues"];

const issuesOf = (schema: Schema.ConstraintDecoder<unknown>, input: unknown): Issues =>
  Result.match(Schema.decodeUnknownResult(schema)(input), {
    onSuccess: () => [],
    onFailure: ({ issue }) => formatIssues(issue).issues,
  });

const accepts = (schema: Schema.ConstraintDecoder<unknown>, input: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(schema)(input));

const documentIssues = (layout: Layout): Issues =>
  issuesOf(DashboardDocument, { title: "Casa", layout });

const deepPath = Array.from({ length: 8 }, () => ["children", 1, "node"]).flat();

it("decodes the four closed Widget types with their own optional titles", () => {
  const chart = {
    id: uuid(1),
    type: "spending-chart",
    title: "Gastos",
    groupBy: "day",
    period: "last-week",
  };

  const budget = { id: uuid(2), type: "budget-bar", categoryId: uuid(9), currency: "USD" };

  const metric = {
    id: uuid(3),
    type: "custom-metric",
    label: "Promedio",
    aggregation: "average",
    period: "last-30-days",
  };

  const widgets = [chart, budget, { ...list(4), search: "café" }, metric];

  const document = {
    title: "Mi tablero",
    layout: {
      kind: "split",
      axis: "row",
      children: widgets.map((widget, index) => ({
        weight: index + 0.5,
        node: { kind: "leaf", widget },
      })),
    },
  };

  expect(Schema.decodeUnknownSync(DashboardDocument)(document)).toEqual(document);
  expect(accepts(Widget, { ...budget, type: "pie-chart" })).toBe(false);
  expect(issuesOf(Widget, { id: uuid(2), type: "budget-bar", categoryId: uuid(9) })).toMatchObject([
    { path: ["currency"] },
  ]);
});

it.each([
  ["no Category", [], false],
  ["sixteen Categories", uuids(16), true],
  ["seventeen Categories", uuids(17), false],
  ["a repeated Category", [uuid(1), uuid(2), uuid(1)], false],
])("bounds a Category filter holding %s", (_, categories, valid) => {
  expect(accepts(Widget, { ...list(1), categories })).toBe(valid);
});

it("requires two children in a split", () => {
  const only = { weight: 1, node: leaf(1) };
  const layout = { kind: "split", axis: "row", children: [only] };

  expect(accepts(DashboardDocument, { title: "Casa", layout })).toBe(false);
});

it("accepts a layout at its limits of 24 Widgets and 8 nested splits", () => {
  expect(documentIssues(split("row", [columnOf(0, 12), columnOf(12, 12)]))).toEqual([]);
  expect(documentIssues(nested(8))).toEqual([]);
});

it.each([
  {
    problem: "a 25th Widget",
    layout: split("row", [columnOf(0, 12), columnOf(12, 13)]),
    path: ["layout", "children", 1, "node", "children", 12, "node"],
    message: "DashboardDocument permits at most 24 widgets",
  },
  {
    problem: "a ninth nested split",
    layout: nested(9),
    path: ["layout", ...deepPath],
    message: "DashboardDocument layout depth must not exceed 8",
  },
  {
    problem: "a repeated WidgetId",
    layout: split("row", [leaf(1), leaf(1)]),
    path: ["layout", "children", 1, "node", "widget", "id"],
    message: "Expected a unique WidgetId in DashboardDocument",
  },
  {
    problem: "a split directly inside a split of its axis",
    layout: split("row", [leaf(1), split("row", [leaf(2), leaf(3)])]),
    path: ["layout", "children", 1, "node", "axis"],
    message: "Expected canonical layout without nested splits on the same axis",
  },
  {
    problem: "a repeated WidgetId that comes before a too-deep region",
    layout: split("row", [leaf(1), leaf(1), nested(9)]),
    path: ["layout", "children", 1, "node", "widget", "id"],
    message: "Expected a unique WidgetId in DashboardDocument",
  },
])("reports $problem at its exact path", ({ layout, path, message }) => {
  expect(documentIssues(layout)).toEqual([{ path, message }]);
});

it.each([
  [3, false],
  [4, true],
  [5, false],
])("decodes a Dashboard catalog of %i entries: %s", (count, valid) => {
  const entry = {
    id: "recent-transactions",
    name: "Recientes",
    description: "Las diez más recientes.",
    widget: { type: "transaction-list", limit: 10 },
  };

  expect(
    accepts(
      DashboardCatalog,
      Array.from({ length: count }, () => entry)
    )
  ).toBe(valid);
});

it("selects a layout region by one or more valid WidgetIds in order", () => {
  const ids = [uuid(3), uuid(1), uuid(2)];

  expect(Schema.decodeUnknownSync(LayoutRegionSelector)(ids)).toEqual(ids);
  expect(accepts(LayoutRegionSelector, [uuid(1)])).toBe(true);
  expect(accepts(LayoutRegionSelector, [])).toBe(false);
  expect(accepts(LayoutRegionSelector, ["widget", uuid(1)])).toBe(false);
  expect(accepts(LayoutRegionSelector, [uuid(1), uuid(2), "widget"])).toBe(false);
});

it("accepts only full, zero-padded calendar keys in day and month buckets", () => {
  const validDays = ["2026-01-01", "2026-09-10", "2026-10-29", "2026-12-31", "2026-05-30"];

  const invalidDays = [
    "2026-00-10",
    "2026-13-10",
    "2026-01-00",
    "2026-01-32",
    "2026-1-01",
    "2026-01-1",
    "026-01-01",
    "x2026-01-01",
    "2026-01-01x",
    "2026-0a-01",
    "2026-01-1a",
    "2026-01-a1",
    "202a-01-01",
  ];

  const validMonths = ["2026-01", "2026-09", "2026-10", "2026-12"];

  const invalidMonths = [
    "2026-00",
    "2026-13",
    "2026-1",
    "026-01",
    "x2026-01",
    "2026-01x",
    "2026-0a",
    "2026-1a",
    "202a-01",
  ];

  const days = [...validDays, ...invalidDays].filter((date) =>
    accepts(DashboardBucket, { kind: "day", date })
  );

  const months = [...validMonths, ...invalidMonths].filter((month) =>
    accepts(DashboardBucket, { kind: "month", month })
  );

  expect(days).toEqual(validDays);
  expect(months).toEqual(validMonths);
});

it.each([
  ["2026-03-01T04:59:59.999Z", false],
  ["2026-03-01T05:00:00.000Z", false],
  ["2026-03-01T05:00:00.001Z", true],
])("an applied period that starts at 05:00 and ends at %s is valid: %s", (toExclusive, valid) => {
  const period = {
    requested: "this-month",
    from: "2026-03-01T05:00:00.000Z",
    toExclusive,
    timeZone: "America/Bogota",
  };

  expect(issuesOf(AppliedDashboardPeriod, period)).toEqual(
    valid ? [] : [{ path: ["toExclusive"], message: "Expected an instant after from" }]
  );
});
