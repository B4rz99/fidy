import { expect, it } from "@effect/vitest";
import { Result, Schema } from "effect";
import {
  RecurringCommand,
  RecurringDate,
  RecurringFilters,
  RecurringMatchFact,
  RecurringMonth,
  RecurringOccurrence,
  RecurringPlanInput,
} from "./model.pure";

type PlanInput = typeof RecurringPlanInput.Encoded;

const uuid = (number: number): string =>
  `f1d1a000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const plan = (overrides: Partial<PlanInput> = {}): PlanInput => ({
  name: "Arriendo",
  kind: "expense",
  currency: "COP",
  amountMode: "fixed",
  money: { amount: "1000", currency: "COP" },
  frequency: "monthly",
  firstDate: "2026-01-31",
  timeZone: "America/Bogota",
  ...overrides,
});

const acceptsPlan = (input: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(RecurringPlanInput)(input));

it("accepts only real calendar dates from 2000 to 2099 as recurring dates", () => {
  const isDate = Schema.is(RecurringDate);

  for (const date of ["2000-01-01", "2024-02-29", "2026-04-30", "2099-12-31"]) {
    expect(isDate(date), date).toBe(true);
  }

  for (const date of [
    ..."1999-12-31|2100-01-01|2026-02-29|2026-04-31|2026-13-01|2026-00-10|2026-01-00".split("|"),
    ..."2026-1-05|2026-01-5|12026-01-05|2026-01-055|20a6-01-05|2026-ab-05|2026-01-cd".split("|"),
    ..."2026/01/05|20260105|2026-01-05T00:00:00Z|2026-01-05 | 2026-01-05|".split("|"),
  ]) {
    expect(isDate(date), date).toBe(false);
  }

  expect(JSON.stringify(Schema.toJsonSchemaDocument(RecurringDate))).toContain(
    JSON.stringify(String.raw`^20\d{2}-\d{2}-\d{2}$`)
  );
});

it("accepts only the twelve months of the years 2000 to 2099 as recurring months", () => {
  const isMonth = Schema.is(RecurringMonth);

  for (const month of ["2000-01", "2026-09", "2026-10", "2099-12"]) {
    expect(isMonth(month), month).toBe(true);
  }

  for (const month of [
    ..."1999-12|2100-01|2026-00|2026-13|2026-20|2026-1|202-01|12026-01".split("|"),
    ..."2026-a1|2026-1a|20a6-01|2026-01-01|2026/01".split("|"),
  ]) {
    expect(isMonth(month), month).toBe(false);
  }
});

it("accepts a recurring plan only when its names, dates, Money and month days agree", () => {
  const usd = { amount: "20.5", currency: "USD" } as const;
  const { money: _, ...withoutMoney } = plan();
  const unknown = { ...withoutMoney, amountMode: "unknown" };
  const twiceMonthly = plan({ frequency: "twice-monthly" });

  const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ["defaults", plan(), true],
    ["name of 120", plan({ name: "a".repeat(120) }), true],
    ["name of 121", plan({ name: "a".repeat(121) }), false],
    ["empty name", plan({ name: "" }), false],
    ["blank name", plan({ name: " " }), false],
    ["name with a trailing space", plan({ name: "Arriendo " }), false],
    ["Counterparty of 120", plan({ counterparty: "b".repeat(120) }), true],
    ["Counterparty of 121", plan({ counterparty: "b".repeat(121) }), false],
    ["empty Counterparty", plan({ counterparty: "" }), false],
    ["Counterparty with a leading space", plan({ counterparty: " Casa" }), false],
    ["card payment as a transfer", plan({ kind: "transfer", cardPayment: true }), true],
    ["card payment as an expense", plan({ kind: "expense", cardPayment: true }), false],
    ["card payment as income", plan({ kind: "income", cardPayment: true }), false],
    ["no card payment as an expense", plan({ kind: "expense", cardPayment: false }), true],
    ["no card payment as income", plan({ kind: "income", cardPayment: false }), true],
    ["ends on its first date", plan({ endDate: "2026-01-31" }), true],
    ["ends the day before its first date", plan({ endDate: "2026-01-30" }), false],
    ["unknown amount", unknown, true],
    ["unknown amount with Money", { ...plan(), amountMode: "unknown" }, false],
    ["fixed amount without Money", withoutMoney, false],
    ["estimated amount", plan({ amountMode: "estimated" }), true],
    ["estimated without Money", { ...withoutMoney, amountMode: "estimated" }, false],
    ["fixed amount of zero", plan({ money: { amount: "0", currency: "COP" } }), false],
    ["Money in another Currency", plan({ money: usd }), false],
    ["Money in the plan's own Currency", plan({ currency: "USD", money: usd }), true],
    ["twice-monthly without days", twiceMonthly, false],
    ["twice-monthly on 1 and 31", { ...twiceMonthly, monthDays: [1, 31] }, true],
    ["twice-monthly on 15 and last", { ...twiceMonthly, monthDays: [15, "last"] }, true],
    ["twice-monthly on one day", { ...twiceMonthly, monthDays: [15, 15] }, false],
    ["twice-monthly on last twice", { ...twiceMonthly, monthDays: ["last", "last"] }, false],
    ["twice-monthly on day 0", { ...twiceMonthly, monthDays: [0, 15] }, false],
    ["twice-monthly on day 32", { ...twiceMonthly, monthDays: [15, 32] }, false],
    ["twice-monthly on half a day", { ...twiceMonthly, monthDays: [1.5, 15] }, false],
    ["twice-monthly on three days", { ...twiceMonthly, monthDays: [1, 15, 20] }, false],
    ["unlisted frequency", { ...plan(), frequency: "daily" }, false],
  ];

  for (const [label, input, accepted] of cases) {
    expect(acceptsPlan(input), label).toBe(accepted);
  }
});

it("keeps every kind of recurring edit through decoding and encoding", () => {
  const planId = uuid(1);
  const seriesId = uuid(2);
  const date = "2026-01-31";

  const fulfillment = {
    id: uuid(3),
    planId,
    date,
    money: { amount: "400.5", currency: "COP" },
    actualDate: "2026-02-02",
    settled: true,
    automatic: true,
    transactionId: uuid(4),
  } as const;

  const edits: ReadonlyArray<(typeof RecurringCommand.Encoded)["edit"]> = [
    { kind: "create", id: planId, plan: plan({ frequency: "weekly" }), seriesId },
    {
      kind: "edit",
      planId,
      date,
      scope: "once",
      plan: plan({ kind: "income", categoryId: uuid(5) }),
    },
    {
      kind: "edit",
      planId,
      date,
      scope: "forward",
      plan: plan({ kind: "transfer", accountId: uuid(6) }),
    },
    { kind: "lifecycle", planId, date, action: "pause" },
    { kind: "lifecycle", planId, date, action: "resume" },
    { kind: "lifecycle", planId, date, action: "stop" },
    { kind: "skip", planId, date, skipped: true },
    { kind: "fulfill", fulfillment, replaces: uuid(7) },
    { kind: "reverse", fulfillmentId: uuid(3) },
    { kind: "suggestion", seriesId, action: "dismiss" },
    { kind: "suggestion", seriesId, action: "restore" },
    { kind: "suggestion", seriesId, action: "link", planId },
  ];

  for (const edit of edits) {
    const command = { expectedRevision: 7, edit };
    const decoded = Schema.decodeSync(RecurringCommand)(command);

    expect(Schema.encodeSync(RecurringCommand)(decoded), JSON.stringify(edit)).toStrictEqual(
      command
    );
  }
});

it("accepts the five occurrence statuses and both Transaction directions, and no others", () => {
  const occurrence = {
    planId: uuid(1),
    date: "2026-01-31",
    expectedDate: "2026-02-02",
    plan: plan(),
    completed: { amount: "0", currency: "COP" },
    fulfillments: [],
  };

  const fact = {
    id: uuid(4),
    money: { amount: "1000", currency: "COP" },
    date: "2026-01-31",
    categoryId: "housing",
  };

  const statuses = ["upcoming", "unconfirmed", "partial", "completed", "skipped", "overdue"];
  const directions = ["inflow", "outflow", "internal"];

  expect(
    statuses.filter((status) => Schema.is(Schema.toEncoded(RecurringFilters))({ status }))
  ).toStrictEqual(statuses.slice(0, 5));

  expect(
    statuses.filter((status) =>
      Result.isSuccess(Schema.decodeUnknownResult(RecurringOccurrence)({ ...occurrence, status }))
    )
  ).toStrictEqual(statuses.slice(0, 5));

  expect(
    directions.filter((direction) =>
      Result.isSuccess(Schema.decodeUnknownResult(RecurringMatchFact)({ ...fact, direction }))
    )
  ).toStrictEqual(["inflow", "outflow"]);
});
