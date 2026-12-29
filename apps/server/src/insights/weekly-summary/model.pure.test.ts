import { Result, Schema } from "effect";
import { expect, it } from "vitest";
import { WeeklyComparison, WeeklyCurrencyGroup, WeeklySummaryPayload } from "./model.pure";

const accepts = <Decoded, Encoded>(
  schema: Schema.Codec<Decoded, Encoded>,
  input: Schema.Json
): boolean => Result.isSuccess(Schema.decodeResult(Schema.toCodecJson(schema))(input));

const money = (amount: string, currency = "COP"): Schema.Json => ({ amount, currency });

type Comparison = readonly [current: string, previous: string, change: string, difference: string];

type ComparisonWire = Readonly<
  Record<"current" | "previous" | "change" | "absoluteDelta", Schema.Json>
>;

const comparison = (
  [current, previous, change, difference]: Comparison,
  currency = "COP"
): ComparisonWire => ({
  current: money(current, currency),
  previous: money(previous, currency),
  change,
  absoluteDelta: money(difference, currency),
});

const none: Comparison = ["0", "0", "Unchanged", "0"];

const spent: Comparison = ["10", "4", "Increased", "6"];

const top = (id: number, amount: string, currency = "COP"): Schema.Json => ({
  categoryId: `10000000-0000-4000-8000-00000000000${id}`,
  outflow: money(amount, currency),
});

type GroupInput = Partial<
  Readonly<{
    currency: string;
    inflow: Comparison;
    outflow: Comparison;
    categories: ReadonlyArray<Schema.Json>;
  }>
>;

type GroupWire = Readonly<{
  currency: string;
  inflow: Schema.Json;
  outflow: Schema.Json;
  topOutflowCategories: ReadonlyArray<Schema.Json>;
}>;

const group = ({
  currency = "COP",
  inflow = none,
  outflow = spent,
  categories = [top(1, "10", currency)],
}: GroupInput = {}): GroupWire => ({
  currency,
  inflow: comparison(inflow, currency),
  outflow: comparison(outflow, currency),
  topOutflowCategories: categories,
});

it.each<{ values: Comparison; ok: boolean }>([
  { values: ["9007199254740993.15", "0.15", "Increased", "9007199254740993"], ok: true },
  { values: ["4", "10", "Decreased", "6"], ok: true },
  { values: ["10", "10", "Unchanged", "0"], ok: true },
  { values: ["10", "4", "Decreased", "6"], ok: false },
  { values: ["4", "10", "Increased", "6"], ok: false },
  { values: ["10", "10", "Increased", "0"], ok: false },
  { values: ["10", "4", "Unchanged", "6"], ok: false },
  { values: ["10", "4", "Increased", "5"], ok: false },
])("checks a persisted comparison $values against its Money", ({ values, ok }) => {
  expect(accepts(WeeklyComparison, comparison(values))).toBe(ok);
});

it.each(["previous", "absoluteDelta"])(
  "refuses a comparison whose %s has another Currency",
  (key) => {
    expect(accepts(WeeklyComparison, { ...comparison(none), [key]: money("0", "USD") })).toBe(
      false
    );
  }
);

it.each<{ name: string; input: GroupInput; ok: boolean }>([
  {
    name: "ordered top Categories",
    input: { categories: [top(2, "5"), top(1, "2.5"), top(3, "2.5")] },
    ok: true,
  },
  {
    name: "only current inflow",
    input: { inflow: spent, outflow: none, categories: [] },
    ok: true,
  },
  {
    name: "only previous inflow",
    input: { inflow: ["0", "4", "Decreased", "4"], outflow: none, categories: [] },
    ok: true,
  },
  {
    name: "only previous outflow",
    input: { outflow: ["0", "4", "Decreased", "4"], categories: [] },
    ok: true,
  },
  { name: "no activity at all", input: { outflow: none, categories: [] }, ok: false },
  { name: "outflows without Categories", input: { categories: [] }, ok: false },
  {
    name: "four Categories",
    input: { categories: [1, 2, 3, 4].map((id) => top(id, "1")) },
    ok: false,
  },
  { name: "a repeated Category", input: { categories: [top(1, "4"), top(1, "2")] }, ok: false },
  { name: "a zero Category", input: { categories: [top(1, "4"), top(2, "0")] }, ok: false },
  { name: "a Category above the outflow", input: { categories: [top(1, "10.01")] }, ok: false },
  {
    name: "Categories that together exceed the outflow",
    input: { categories: [top(1, "6"), top(2, "4.01")] },
    ok: false,
  },
  {
    name: "a Category in another Currency",
    input: { categories: [top(1, "10", "USD")] },
    ok: false,
  },
  {
    name: "Categories in ascending order",
    input: { categories: [top(1, "4"), top(2, "5")] },
    ok: false,
  },
  {
    name: "tied Categories out of id order",
    input: { categories: [top(2, "4"), top(1, "4")] },
    ok: false,
  },
])("decides whether a persisted group may have $name", ({ input, ok }) => {
  expect(accepts(WeeklyCurrencyGroup, group(input))).toBe(ok);
});

it.each(["inflow", "outflow"])("refuses a group whose %s has another Currency", (key) => {
  const usd = group({ inflow: spent, outflow: none, categories: [] });

  expect(
    accepts(WeeklyCurrencyGroup, { ...usd, [key]: comparison(["0", "1", "Decreased", "1"], "USD") })
  ).toBe(false);
});

const past: GroupInput = { outflow: ["0", "4", "Decreased", "4"], categories: [] };

it.each<
  Readonly<{ name: string; groups: ReadonlyArray<GroupInput>; ok: boolean }> &
    Partial<Readonly<{ revision: number }>>
>([
  { name: "one group", groups: [{}], ok: true },
  {
    name: "current outflow in one of several",
    groups: [past, { currency: "EUR" }, { ...past, currency: "USD" }],
    ok: true,
  },
  {
    name: "only current inflow",
    groups: [{ inflow: spent, outflow: none, categories: [] }],
    ok: true,
  },
  { name: "no groups", groups: [], ok: false },
  { name: "only previous activity", groups: [past], ok: false },
  { name: "a repeated Currency", groups: [{}, {}], ok: false },
  {
    name: "Currencies out of order",
    groups: [{}, { currency: "USD" }, { currency: "EUR" }],
    ok: false,
  },
  { name: "a negative financial revision", groups: [{}], revision: -1, ok: false },
])("decides whether a persisted payload may have $name", ({ groups, revision = 0, ok }) => {
  const payload = {
    periods: {
      previous: { from: "2026-09-28T23:00:00.000Z", toExclusive: "2026-10-05T23:00:00.000Z" },
      current: { from: "2026-10-05T23:00:00.000Z", toExclusive: "2026-10-12T23:00:00.000Z" },
    },
    financialRevision: revision,
    groups: groups.map(group),
  };

  expect(accepts(WeeklySummaryPayload, payload)).toBe(ok);
});
