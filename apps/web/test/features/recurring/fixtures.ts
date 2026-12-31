import { Schema } from "effect";
import {
  RecurringDate,
  RecurringPlanId,
  RecurringPlanInput,
  Transaction,
} from "@/transport/client";

export type Wire = Readonly<Record<string, Schema.Json>>;

export const internetId = "37000000-0000-4000-8000-000000000001";

export const gymId = "37000000-0000-4000-8000-000000000002";

export const categoryId = "24000000-0000-4000-8000-000000000242";

const wire =
  (defaults: Wire) =>
  (overrides: Wire = {}): Wire =>
    Object.fromEntries(Object.entries(defaults).concat(Object.entries(overrides)));

const cop = wire({ currency: "COP" });

export const pesos = (amount: string): Wire => cop({ amount });

export const settings = wire({
  name: "Internet",
  kind: "expense",
  currency: "COP",
  amountMode: "fixed",
  money: pesos("100000"),
  frequency: "monthly",
  firstDate: "2026-10-01",
  timeZone: "America/Bogota",
});

export const unknownAmount = (): Wire =>
  Object.fromEntries(
    Object.entries(settings({ amountMode: "unknown" })).filter(([key]) => key !== "money")
  );

export const wirePlan = wire({
  id: internetId,
  revisions: [{ from: "2026-10-01", plan: settings() }],
  pauses: [],
});

export const occurrence = wire({
  planId: internetId,
  date: "2026-10-20",
  expectedDate: "2026-10-20",
  plan: settings(),
  status: "upcoming",
  completed: pesos("0"),
  remaining: pesos("100000"),
  fulfillments: [],
});

export const recurringDocument = wire({
  revision: 1,
  plans: [wirePlan()],
  exceptions: [],
  fulfillments: [],
  excludedTransactionIds: [],
  suggestions: [],
});

export const workspace = wire({
  document: recurringDocument(),
  month: "2026-10",
  today: "2026-10-15",
  occurrences: [],
  previous: [],
  summary: [],
  linkedTransactions: [],
  invalidFulfillmentIds: [],
  matches: [],
  matchesComplete: true,
  monthMatchesComplete: true,
});

export const wireTransaction = wire({
  id: "25000000-0000-4000-8000-000000000001",
  money: pesos("100000"),
  counterparty: "Claro",
  notes: "Fibra",
  direction: "outflow",
  categoryId,
  occurredAt: "2026-10-20T14:05:00.000Z",
  createdAt: "2026-10-20T15:00:00.000Z",
  revision: 0,
});

export const decodeSettings = Schema.decodeUnknownSync(Schema.toCodecJson(RecurringPlanInput));

export const decodeTransaction = Schema.decodeUnknownSync(Schema.toCodecJson(Transaction));

export const decodePlan = Schema.decodeUnknownSync(
  Schema.toCodecJson(
    Schema.Struct({
      id: RecurringPlanId,
      revisions: Schema.NonEmptyArray(
        Schema.Struct({ from: RecurringDate, plan: RecurringPlanInput })
      ),
      pauses: Schema.Array(
        Schema.Struct({ from: RecurringDate, through: Schema.optionalKey(RecurringDate) })
      ),
      stoppedOn: Schema.optionalKey(RecurringDate),
    })
  )
);
