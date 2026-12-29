import { Option, Schema } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { paymentCommand } from "@/features/recurring/fulfillment-command";
import {
  currentPlan,
  firstDateNote,
  frequencyLabel,
  planAmountLabel,
  planDistinction,
  planLinkLabel,
  planStatus,
  planToday,
  planningStart,
  startDateLabel,
} from "@/features/recurring/model";
import { planDraft } from "@/features/recurring/plan-fields";
import { findPlanProblems } from "@/features/recurring/plan-validation";
import { collisionContexts } from "@/features/recurring/transaction-distinction";
import { Currency, RecurringEdit } from "@/transport/client";
import {
  type Wire,
  decodePlan,
  decodeSettings,
  decodeTransaction,
  internetId,
  pesos,
  settings,
  unknownAmount,
  wirePlan,
  wireTransaction,
} from "./fixtures";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

const plain = (text: string): string => text.replaceAll(/\s/gu, " ");

it("labels the amount as grouped Money with its Currency, as an estimate or as unknown", () => {
  const label = (wire: Wire): string => plain(planAmountLabel(decodeSettings(wire)));
  expect(label(settings())).toBe("COP 100.000,00");
  expect(label(settings({ amountMode: "estimated" }))).toBe("COP 100.000,00 · Estimado");
  expect(label(unknownAmount())).toBe("Por confirmar");
});

it("tells plans with one name apart by amount and lowercase frequency", () => {
  const monthly = decodeSettings(settings());
  const yearly = decodeSettings(settings({ frequency: "yearly", money: pesos("90000") }));
  expect(plain(planDistinction(monthly))).toBe("COP 100.000,00, cada mes");
  expect(plain(planDistinction(yearly))).toBe("COP 90.000,00, cada año");
  expect(plain(planLinkLabel(monthly))).toBe("Internet · COP 100.000,00 · Cada mes");
});

it.each([
  ["weekly", "Cada semana"],
  ["monthly", "Cada mes"],
  ["yearly", "Cada año"],
])("labels the %s frequency as %s", (frequency, label) => {
  expect(frequencyLabel(decodeSettings(settings({ frequency })))).toBe(label);
});

it("compacts a start date without a period or a shift to another day", () => {
  expect(startDateLabel("2026-11-05")).toBe("5 nov 2026");
  expect(startDateLabel("2027-01-01")).toBe("1 ene 2027");
});

it.each([
  {
    title: "a Tokyo revision whose day began before UTC, not a later revision",
    now: "2026-10-31T16:00:00Z",
    revisions: [
      ["2026-10-01", "Asia/Tokyo"],
      ["2027-01-01", "America/New_York"],
    ],
    inForce: "Asia/Tokyo",
    today: "2026-11-01",
  },
  {
    title: "Tokyo while the Bogota revision has not begun in Bogota",
    now: "2026-11-01T01:00:00Z",
    revisions: [
      ["2026-10-01", "Asia/Tokyo"],
      ["2026-11-01", "America/Bogota"],
    ],
    inForce: "Asia/Tokyo",
    today: "2026-11-01",
  },
  {
    title: "Tokyo on its second day while Bogota is still on the day before",
    now: "2026-11-01T16:00:00Z",
    revisions: [
      ["2026-11-01", "Asia/Tokyo"],
      ["2026-11-02", "America/Bogota"],
    ],
    inForce: "Asia/Tokyo",
    today: "2026-11-02",
  },
  {
    title: "Bogota from the first instant of its start date",
    now: "2026-11-01T05:00:00Z",
    revisions: [
      ["2026-10-01", "Asia/Tokyo"],
      ["2026-11-01", "America/Bogota"],
    ],
    inForce: "America/Bogota",
    today: "2026-11-01",
  },
])("takes settings and today from $title", ({ now, revisions, inForce, today }) => {
  vi.setSystemTime(now);

  const plan = decodePlan(
    wirePlan({
      revisions: revisions.map(([from = "", timeZone = ""]) => ({
        from,
        plan: settings({ timeZone, name: timeZone }),
      })),
    })
  );

  expect(currentPlan(plan).name).toBe(inForce);
  expect(planToday(plan)).toBe(today);
  expect(planStatus(plan)).toBe("active");
});

it.each([
  ["a future pause and stop", "2026-10-19", "active"],
  ["a pause from its first date", "2026-10-20", "paused"],
  ["the last date before the stop", "2026-10-24", "paused"],
  ["a stop over an open pause", "2026-10-25", "stopped"],
])("applies %s", (_case, today, status) => {
  vi.setSystemTime(`${today}T12:00:00Z`);

  const plan = decodePlan(wirePlan({ pauses: [{ from: "2026-10-20" }], stoppedOn: "2026-10-25" }));

  expect(planStatus(plan)).toBe(status);
});

it.each([
  ["2026-10-20", "2026-10-20", "active"],
  ["2026-10-20", "2026-10-21", "paused"],
  ["2026-10-19", "2026-10-20", "active"],
])("treats a pause from %s through %s as %s on 2026-10-20", (from, through, status) => {
  vi.setSystemTime("2026-10-20T12:00:00Z");
  expect(planStatus(decodePlan(wirePlan({ pauses: [{ from, through }] })))).toBe(status);
});

it("starts a new plan today in the current month and on the first day of another", () => {
  const today = "2026-10-15";
  expect(planningStart({ month: "2026-10", today })).toBe("2026-10-15");
  expect(planningStart({ month: "2026-11", today })).toBe("2026-11-01");
  expect(planningStart({ month: "2026-09", today })).toBe("2026-09-01");
});

const formOf = (fields: Readonly<Record<string, string>>): FormData => {
  const form = new FormData();

  for (const [name, value] of Object.entries(fields)) form.set(name, value);

  return form;
};

const foreignSeparator = "Usa punto para miles y coma para decimales. Por ejemplo: 12.500,50.";

const unreadableDay = "Escribe un día del 1 al 31 o «último».";

const repeatedDay = "Elige un día diferente del primero.";

const earlyEnd = "La fecha final debe ser igual o posterior a la primera fecha.";

const cardKind = "Un pago de tarjeta debe tener el tipo Transferencia.";

it.each<
  Readonly<{
    fields: Readonly<Record<string, string>>;
    problems: ReadonlyArray<ReadonlyArray<string>>;
  }>
>([
  { fields: { amount: "1.000" }, problems: [] },
  { fields: { amount: "12.50" }, problems: [["amount", foreignSeparator]] },
  { fields: { day1: "0" }, problems: [["day1", unreadableDay]] },
  { fields: { day1: "1", day2: "31" }, problems: [] },
  { fields: { day2: "32" }, problems: [["day2", unreadableDay]] },
  { fields: { day2: "15" }, problems: [["day2", repeatedDay]] },
  { fields: { day1: "último" }, problems: [["day2", repeatedDay]] },
  { fields: { day1: "32", frequency: "monthly" }, problems: [] },
  { fields: { endDate: "2026-10-14" }, problems: [["endDate", earlyEnd]] },
  { fields: { endDate: "2026-10-15" }, problems: [] },
  { fields: { cardPayment: "yes" }, problems: [["cardPayment", cardKind]] },
  { fields: { cardPayment: "yes", kind: "transfer" }, problems: [] },
])("finds exactly the problems of a plan draft with $fields", ({ fields, problems }) => {
  const draft = planDraft(
    formOf({
      kind: "expense",
      cardPayment: "no",
      currency: "COP",
      amountMode: "fixed",
      amount: "1.000",
      frequency: "twice-monthly",
      firstDate: "2026-10-15",
      day1: "15",
      day2: "último",
      ...fields,
    })
  );

  expect(findPlanProblems(draft).map(({ field, message }) => [field, message])).toEqual(problems);
});

it.each([
  ["2026-12-01", Option.none()],
  [
    "2026-11-15",
    Option.some(
      "Empieza antes de diciembre de 2026, así que también tendrá pagos en noviembre de 2026."
    ),
  ],
  [
    "2026-10-05",
    Option.some(
      "Empieza antes de diciembre de 2026, así que también tendrá pagos desde octubre de 2026."
    ),
  ],
  [
    "2027-01-10",
    Option.some("Empieza después de diciembre de 2026, así que no aparecerá en este mes."),
  ],
])("explains how a first date of %s relates to December 2026", (firstDate, note) => {
  expect(firstDateNote({ firstDate, month: "2026-12" })).toStrictEqual(note);
});

const payment = (amount: string): ReturnType<typeof paymentCommand> =>
  paymentCommand({
    form: formOf({ amount, actualDate: "2026-10-21", settlement: "settled" }),
    occurrence: { planId: internetId, date: "2026-10-20", currency: Currency.make("COP") },
  });

it("records an actual amount grouped in thousands as whole pesos", () => {
  const command = Option.getOrThrow(payment("1.000"));

  expect(Schema.encodeSync(Schema.toCodecJson(RecurringEdit))(command.edit)).toMatchObject({
    kind: "fulfill",
    fulfillment: {
      planId: internetId,
      date: "2026-10-20",
      actualDate: "2026-10-21",
      settled: true,
      money: { amount: "1000", currency: "COP" },
    },
  });
});

it("records nothing for an actual amount with a foreign separator", () => {
  expect(payment("12.50")).toStrictEqual(Option.none());
});

const transactionIds = [
  "25000000-0000-4000-8000-000000000001",
  "25000000-0000-4000-8000-000000000002",
  "25000000-0000-4000-8000-000000000003",
];

const contexts = (differences: ReadonlyArray<Wire>): ReadonlyArray<string> => {
  const found = collisionContexts({
    transactions: differences.map((difference, index) =>
      decodeTransaction(wireTransaction({ id: transactionIds[index] ?? "", ...difference }))
    ),
    timeZone: "America/Bogota",
  });

  return transactionIds.flatMap((id) => found.get(id) ?? []);
};

it.each<Wire>([
  { counterparty: "Movistar" },
  { notes: "Router" },
  { direction: "inflow" },
  { money: pesos("100001") },
  { occurredAt: "2026-10-21T05:00:00.000Z" },
])("adds no context when Transactions already differ in %o", (difference) => {
  expect(contexts([{}, difference])).toEqual([]);
});

const later = {
  occurredAt: "2026-10-21T03:30:00.000Z",
  createdAt: "2026-10-21T04:00:00.000Z",
};

it.each<Readonly<{ title: string; difference: Wire; expected: ReadonlyArray<string> }>>([
  {
    title: "both instants",
    difference: later,
    expected: [
      "Ocurrió 09:05 · Registrada el 20 de oct de 2026, 10:00",
      "Ocurrió 22:30 · Registrada el 20 de oct de 2026, 23:00",
    ],
  },
  {
    title: "only when they happened",
    difference: { occurredAt: later.occurredAt },
    expected: ["Ocurrió 09:05", "Ocurrió 22:30"],
  },
  {
    title: "only when they were recorded",
    difference: { createdAt: later.createdAt },
    expected: ["Registrada el 20 de oct de 2026, 10:00", "Registrada el 20 de oct de 2026, 23:00"],
  },
])("tells Transactions that look the same apart by $title", ({ difference, expected }) => {
  expect(contexts([{}, difference]).map(plain)).toEqual(expected);
});

it("says of every identical Transaction that nothing distinguishes it", () => {
  const nothing = "Sin más datos para distinguirla";
  expect(contexts([{}, {}, {}])).toEqual([nothing, nothing, nothing]);
});
