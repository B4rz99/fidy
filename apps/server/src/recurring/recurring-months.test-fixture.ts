import { BigDecimal, DateTime, Duration, Effect, Schedule, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { categoryIds } from "~/categories/model.pure";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { IanaTimeZone } from "~/kernel/context.pure";
import {
  RecurringCommand,
  RecurringPlanId,
  type RecurringPlanInput,
} from "~/recurring-plans/model.pure";
import { native, userStoreOf } from "~/test-support/user-store.test-fixture";
import { type FixtureUser, signedInFixture } from "~/web-session/app-login.test-fixture";

export const fixtureRecurring = ["full", "worst-case"] as const;

export type FixtureRecurring = (typeof fixtureRecurring)[number];

const fixtureTimeZone = IanaTimeZone.make("America/Bogota");

const chargedAtHour = 10;

const monthsTracked = 3;

const uuidSuffixLength = 12;

const evaluationWait = Schedule.max([Schedule.spaced("100 millis"), Schedule.recurs(100)]);

type Charge = Readonly<{
  name: string;
  category: keyof typeof categoryIds;
  amount: string;
  day: number;
}> &
  Partial<Readonly<{ currency: RecurringPlanInput["currency"] }>>;

type Planned = Charge &
  Partial<
    Readonly<{
      kind: RecurringPlanInput["kind"];
      amountMode: RecurringPlanInput["amountMode"];
      frequency: RecurringPlanInput["frequency"];
      paidMonthsAgo: ReadonlyArray<number>;
      paidInPart: string;
    }>
  >;

type Recurring = Readonly<{ planned: ReadonlyArray<Planned>; detected: ReadonlyArray<Charge> }>;

const longName =
  "Cooperativa Multiactiva de Transportadores y Comerciantes del Suroccidente Colombiano";

const recurring: Readonly<Record<FixtureRecurring, Recurring>> = {
  full: {
    planned: [
      { name: "Arriendo", category: "vivienda", amount: "1650000", day: 5, paidMonthsAgo: [1, 0] },
      {
        name: "Enel",
        category: "servicios",
        amount: "95000",
        day: 11,
        amountMode: "estimated",
      },
      { name: "Claro", category: "servicios", amount: "128900", day: 14 },
      { name: "Acme S.A.", category: "ingresos", amount: "4800000", day: 15, kind: "income" },
      { name: "Spotify", category: "entretenimiento", amount: "16900", day: 18 },
      { name: "Smart Fit", category: "salud", amount: "89900", day: 22 },
    ],
    detected: [
      { name: "Netflix", category: "entretenimiento", amount: "44900", day: 28 },
      { name: "Edificio Los Pinos", category: "vivienda", amount: "320000", day: 10 },
      { name: "Apple iCloud", category: "otros", amount: "2.99", currency: "USD", day: 20 },
    ],
  },
  "worst-case": {
    planned: [
      { name: longName, category: "transporte", amount: "987654321098.99", day: 5 },
      { name: "Colegio", category: "educacion", amount: "1", day: 5, amountMode: "unknown" },
      { name: "Mercado", category: "mercado", amount: "250000", day: 1, frequency: "weekly" },
      { name: "Arriendo", category: "vivienda", amount: "1650000", day: 6, paidInPart: "650000" },
      { name: "Claro", category: "servicios", amount: "128900", day: 14, paidMonthsAgo: [0, 0] },
      { name: "Zoom", category: "otros", amount: "123456789.99", currency: "USD", day: 20 },
    ],
    detected: [
      {
        name: "Mercadolibrecolombiaserviciosdepagosdigitales",
        category: "mercado",
        amount: "987654321098.99",
        day: 20,
      },
    ],
  },
};

const planOf = (
  {
    name,
    category,
    amount,
    currency = "COP",
    kind = "expense",
    amountMode = "fixed",
    frequency = "monthly",
  }: Planned,
  firstDate: string
): RecurringPlanInput => {
  const facts = {
    name,
    kind,
    currency,
    amountMode,
    frequency,
    firstDate,
    timeZone: fixtureTimeZone,
    counterparty: name,
    categoryId: categoryIds[category],
  };

  return amountMode === "unknown"
    ? facts
    : { ...facts, money: { amount: BigDecimal.fromStringUnsafe(amount), currency } };
};

const chargedAt = (
  now: DateTime.Utc,
  { monthsAgo, day }: Readonly<{ monthsAgo: number; day: number }>
): DateTime.Zoned =>
  now.pipe(
    DateTime.setZoneNamedUnsafe(fixtureTimeZone),
    DateTime.startOf("month"),
    DateTime.subtract({ months: monthsAgo }),
    DateTime.add({ days: day - 1, hours: chargedAtHour })
  );

const planIdAt = (index: number): RecurringPlanId =>
  RecurringPlanId.make(
    `25650000-0000-4000-8000-${String(index + 1).padStart(uuidSuffixLength, "0")}`
  );

const partsPaid = (
  planned: ReadonlyArray<Planned>,
  now: DateTime.Utc
): ReadonlyArray<RecurringCommand> =>
  planned.flatMap(({ day, currency = "COP", paidInPart }, index) => {
    if (paidInPart === undefined) return [];

    const id = planIdAt(index);
    const date = DateTime.formatIsoDate(chargedAt(now, { monthsAgo: 0, day }));
    const money = { amount: BigDecimal.fromStringUnsafe(paidInPart), currency };

    return [
      {
        expectedRevision: planned.length,
        edit: {
          kind: "fulfill",
          fulfillment: { id, planId: id, date, actualDate: date, money, settled: false },
        },
      },
    ];
  });

const chargesOf = ({
  planned,
  detected,
}: Recurring): ReadonlyArray<Readonly<{ charge: Charge; monthsAgo: number }>> => [
  ...planned.flatMap((charge) =>
    (charge.paidMonthsAgo ?? []).map((monthsAgo) => ({ charge, monthsAgo }))
  ),
  ...detected.flatMap((charge) => [3, 2, 1].map((monthsAgo) => ({ charge, monthsAgo }))),
];

const evaluateNow = Effect.fnUntraced(function* (
  runtime: Miniflare,
  { userId }: FixtureUser,
  store: Effect.Success<ReturnType<typeof signedInFixture>>["store"]
) {
  yield* native(() =>
    store.exec(
      "UPDATE transaction_projection_state SET first_captured_at_ms = first_captured_at_ms - ?",
      Duration.toMillis("1 hour")
    )
  );

  const owner = yield* userStoreOf(runtime)(userId);
  yield* native(() => owner.fetch(ownerCheckUrl, { method: "POST" }));

  yield* native(() =>
    store.exec("SELECT phase FROM recurring_evaluation_records WHERE kind='progress'")
  ).pipe(
    Effect.filterOrFail(
      ([progress]) => progress?.phase === "complete",
      () => "pending" as const
    ),
    Effect.retry(evaluationWait),
    Effect.orDie
  );
});

export const seedFixtureRecurring = Effect.fn(function* (
  runtime: Miniflare,
  user: FixtureUser,
  chosen: FixtureRecurring
) {
  const { store, send, logout } = yield* signedInFixture(runtime, user);
  const now = yield* DateTime.now;

  const { planned } = recurring[chosen];

  const apply = (command: RecurringCommand): Effect.Effect<void> =>
    Schema.encodeEffect(Schema.toCodecJson(RecurringCommand))(command).pipe(
      Effect.orDie,
      Effect.flatMap((encoded) => send("/recurring-plans/edits", encoded))
    );

  const create = (plan: Planned, index: number): Effect.Effect<void> => {
    const firstDate = DateTime.formatIsoDate(
      chargedAt(now, { monthsAgo: monthsTracked, day: plan.day })
    );

    return apply({
      expectedRevision: index,
      edit: { kind: "create", id: planIdAt(index), plan: planOf(plan, firstDate) },
    });
  };

  yield* Effect.forEach(planned, create, { discard: true });
  yield* Effect.forEach(partsPaid(planned, now), apply, { discard: true });

  yield* Effect.forEach(
    chargesOf(recurring[chosen]),
    Effect.fnUntraced(function* ({ charge, monthsAgo }) {
      const { name, category, amount, currency = "COP", day } = charge;
      const occurredAt = chargedAt(now, { monthsAgo, day });

      if (DateTime.isGreaterThan(occurredAt, now)) return;
      yield* send("/transactions", {
        money: { amount, currency },
        categoryId: categoryIds[category],
        direction: "outflow",
        counterparty: name,
        occurredAt: occurredAt.pipe(DateTime.toUtc, DateTime.formatIso),
      });
    }),
    { discard: true }
  );

  yield* logout;
  yield* evaluateNow(runtime, user, store);
});
