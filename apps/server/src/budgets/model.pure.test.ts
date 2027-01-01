import { expect, it } from "@effect/vitest";
import { Result, Schema, SchemaIssue } from "effect";
import { categoryIds } from "~/categories/model.pure";
import type { Money } from "~/kernel/money.pure";
import {
  AppliedBudgetMonth,
  Budget,
  BudgetCrossing,
  BudgetGroupName,
  BudgetMonth,
  BudgetMonthLatch,
  BudgetProgress,
  BudgetStatus,
  CreateBudgetInput,
  UpdateBudgetInput,
  defaultBudgetGroup,
} from "./model.pure";

const budgetId = "0b8f2a34-5c1d-4e6f-8a9b-1c2d3e4f5a6b";

const categoryId = "1c9f3b45-6d2e-4f70-9bac-2d3e4f5a6b7c";

const otherCategoryId = "2da04c56-7e3f-4081-8cbd-3e4f5a6b7c8d";

type MoneyInput = typeof Money.Encoded;

const cop = (amount: string): MoneyInput => ({ amount, currency: "COP" });

const usd = (amount: string): MoneyInput => ({ amount, currency: "USD" });

const march = {
  from: "2026-03-01T05:00:00.000Z",
  to: "2026-04-01T05:00:00.000Z",
  timeZone: "America/Bogota",
};

const budget = {
  id: budgetId,
  categoryId,
  cap: cop("100000"),
  createdAt: march.from,
  updatedAt: march.from,
  groupName: "Hogar",
};

type Refusal = Readonly<{ path: ReadonlyArray<unknown>; message: string }>;

const refusal = (schema: Schema.Decoder<unknown>, input: unknown): "accepted" | Refusal => {
  const result = Schema.decodeUnknownResult(schema)(input);

  if (Result.isSuccess(result)) return "accepted";
  const [first] = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;

  return { path: first?.path ?? [], message: first?.message ?? "" };
};

const accepts = (schema: Schema.Decoder<unknown>, input: unknown): boolean =>
  refusal(schema, input) === "accepted";

it("requires a positive cap in a Budget and in the inputs that create or update it", () => {
  const schemas = [
    ["Budget", Budget, budget],
    ["create", CreateBudgetInput, { categoryId, month: "2026-03" }],
    ["update", UpdateBudgetInput, { month: "2026-03" }],
  ] as const;

  for (const [label, schema, fields] of schemas) {
    expect(refusal(schema, { ...fields, cap: cop("0.01") }), label).toBe("accepted");
    expect(refusal(schema, { ...fields, cap: cop("0") }), label).toMatchObject({
      path: ["cap", "amount"],
    });
  }
});

it("applies a Budget to exactly one calendar month in its time zone", () => {
  expect(refusal(AppliedBudgetMonth, march)).toBe("accepted");

  for (const bounds of [
    { from: "2026-03-02T05:00:00.000Z" },
    { to: "2026-04-01T00:00:00.000Z" },
    { timeZone: "America/Lima", to: "2026-05-01T05:00:00.000Z" },
  ]) {
    expect(
      refusal(AppliedBudgetMonth, { ...march, ...bounds }),
      JSON.stringify(bounds)
    ).toMatchObject({ path: ["to"] });
  }
});

it.each([
  { threshold: 80, spent: usd("100.44"), accepted: true },
  { threshold: 80, spent: usd("100.43"), accepted: false },
  { threshold: 80, spent: cop("5000"), accepted: false },
  { threshold: 100, spent: usd("125.55"), accepted: true },
  { threshold: 100, spent: usd("125.54"), accepted: false },
  { threshold: 80, cap: usd("0"), spent: usd("0"), accepted: false },
])("accepts a crossing only once spending reaches its threshold: %j", ({ accepted, ...facts }) => {
  const crossing = {
    budgetId,
    categoryId,
    cap: usd("125.55"),
    period: march,
    detectedAt: "2026-03-20T12:00:00.000Z",
    serviceMarket: "CO",
    locale: "es-CO",
    ...facts,
  };

  expect(accepts(BudgetCrossing, crossing)).toBe(accepted);
});

type ProgressInput = Readonly<{
  spent: MoneyInput;
  status: Readonly<{ type: string }>;
}>;

const exactProgress = [
  { spent: cop("99999.99"), status: { type: "under", remaining: cop("0.01") } },
  { spent: cop("0"), status: { type: "under", remaining: cop("100000") } },
  { spent: cop("100000"), status: { type: "reached" } },
  { spent: cop("130000.5"), status: { type: "over", overBy: cop("30000.5") } },
];

const mixedCurrencies = [
  { spent: usd("70000"), status: { type: "under", remaining: cop("30000") }, field: "spent" },
  { spent: usd("100000"), status: { type: "reached" }, field: "spent" },
  { spent: cop("70000"), status: { type: "under", remaining: usd("30000") }, field: "remaining" },
  { spent: cop("130000"), status: { type: "over", overBy: usd("30000") }, field: "overBy" },
];

const contradictions = [
  { spent: cop("100000"), status: { type: "under", remaining: cop("0") } },
  { spent: cop("70000"), status: { type: "under", remaining: cop("30000.01") } },
  { spent: cop("99999.99"), status: { type: "reached" } },
  { spent: cop("100000.01"), status: { type: "reached" } },
  { spent: cop("100000"), status: { type: "over", overBy: cop("0") } },
  { spent: cop("130000"), status: { type: "over", overBy: cop("29999.99") } },
];

type Description = Readonly<{ status: "accepted" | Refusal; progress: boolean }>;

const describeCap = ({ spent, status }: ProgressInput): Description => ({
  status: refusal(BudgetStatus, { budget, period: march, spent, ...status }),
  progress: accepts(BudgetProgress, { cap: budget.cap, spent, status }),
});

it("accepts only a status that exactly describes the cap and spending in one Currency", () => {
  for (const facts of exactProgress) {
    expect(describeCap(facts), JSON.stringify(facts)).toStrictEqual({
      status: "accepted",
      progress: true,
    });
  }

  for (const { field, ...facts } of mixedCurrencies) {
    expect(describeCap(facts), JSON.stringify(facts)).toMatchObject({
      status: { path: [field, "currency"] },
      progress: false,
    });
  }

  for (const facts of contradictions) {
    expect(describeCap(facts), JSON.stringify(facts)).toMatchObject({
      status: { path: ["type"] },
      progress: false,
    });
  }

  expect(
    accepts(BudgetProgress, { cap: cop("0"), spent: cop("0"), status: { type: "reached" } })
  ).toBe(false);
});

it("refuses a boxed status type", () => {
  for (const { spent, status } of exactProgress) {
    const type: unknown = Object(status.type);
    const boxed = { ...status, type };
    expect(accepts(BudgetProgress, { cap: budget.cap, spent, status: boxed }), status.type).toBe(
      false
    );
  }
});

it("keeps exact progress amounts through JSON", () => {
  const Json = Schema.fromJsonString(BudgetProgress);
  const cap = cop("90071992547409931.55");

  for (const progress of [
    { cap, spent: cop("0.01"), status: { type: "under", remaining: cop("90071992547409931.54") } },
    { cap, spent: cap, status: { type: "reached" } },
    { cap, spent: cop("90071992547409932.6"), status: { type: "over", overBy: cop("1.05") } },
  ]) {
    const decoded = Schema.decodeSync(Json)(JSON.stringify(progress));
    expect(JSON.parse(Schema.encodeSync(Json)(decoded)), progress.status.type).toStrictEqual(
      progress
    );
  }
});

it("latches a month only at zero, 80 or 100", () => {
  const accepted = [0, 80, 81, 100].filter((highestReached) =>
    accepts(BudgetMonthLatch, { budgetId, period: march, highestReached })
  );

  expect(accepted).toStrictEqual([0, 80, 100]);
});

it("changes either a Budget's own facts or its whole group", () => {
  const group = { from: "Casa", name: "Hogar" };

  const accepted = [
    { cap: usd("40") },
    { groupName: "Hogar" },
    { categoryId, cap: usd("40"), groupName: "Hogar" },
    { group },
    { group: { ...group, currency: "USD" } },
  ];

  const refused = [
    {},
    { group, cap: usd("40") },
    { group, categoryId },
    { group, groupName: "Hogar" },
    { group: { name: "Hogar" } },
    { group: { ...group, currency: "ZZZ" } },
  ];

  expect(
    [...accepted, ...refused].filter((change) =>
      accepts(UpdateBudgetInput, { month: "2026-03", ...change })
    )
  ).toStrictEqual(accepted);
  expect(accepts(UpdateBudgetInput, { cap: usd("40") })).toBe(false);
});

it("names a Budget month as YYYY-MM from 2000 and a Budget Group with 1 to 64 visible characters", () => {
  const months = ["2000-01", "2026-09", "2026-10", "9999-12"];

  const invalidMonths = [
    "1999-12",
    "2026-00",
    "2026-13",
    "2026-20",
    "2026-1",
    "202a-01",
    "2026/01",
    "202601",
    "12026-01",
    " 2026-01",
    "2026-011",
    "2026-01-01",
  ];

  expect(
    [...months, ...invalidMonths].filter((month) => accepts(BudgetMonth, month))
  ).toStrictEqual(months);

  const names = ["H", " H ", "h".repeat(64)];
  const invalidNames = ["", "   ", "h".repeat(65)];
  expect(
    [...names, ...invalidNames].filter((name) => accepts(BudgetGroupName, name))
  ).toStrictEqual(names);
});

it("proposes a Budget Group for each Category", () => {
  const groups = Object.entries(categoryIds).map(([name, id]) => [name, defaultBudgetGroup(id)]);

  expect(Object.fromEntries(groups)).toStrictEqual({
    restaurantes: "Alimentación",
    domicilios: "Alimentación",
    mercado: "Alimentación",
    transporte: "Movilidad",
    vivienda: "Hogar",
    servicios: "Hogar",
    salud: "Bienestar",
    educacion: "Bienestar",
    compras: "Otros gastos",
    entretenimiento: "Otros gastos",
    viajes: "Movilidad",
    impuestos: "Otros gastos",
    transferencias: "Otros gastos",
    retirosDeEfectivo: "Otros gastos",
    ingresos: "Otros gastos",
    otros: "Otros gastos",
  });
});
