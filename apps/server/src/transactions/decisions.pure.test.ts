import * as fc from "fast-check";
import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Effect, Exit, Option, Result, Schema } from "effect";
import { type CategoryId, categoryIds } from "~/categories/model.pure";
import { type Currency, Money, type ReadonlyMoney } from "~/kernel/money.pure";
import {
  checkAlreadyOccurred,
  checkTransactionPeriod,
  decideTransactionLink,
  summarizeTransactionTotals,
} from "./decisions.pure";
import {
  CurrencyTotals,
  type Direction,
  IneligibleTransactionPair,
  InvalidTransactionPeriod,
  type LinkedTransactionDecision,
  type ReconciliationMember,
  SameTransactionPair,
  TransactionId,
  TransactionNotYetOccurred,
} from "./model.pure";

const { ingresos, mercado, transporte, vivienda } = categoryIds;

const earlier = DateTime.makeUnsafe("2026-03-14T14:29:59.999Z");

const instant = DateTime.makeUnsafe("2026-03-14T14:30:00.000Z");

const later = DateTime.makeUnsafe("2026-03-14T14:30:00.001Z");

const smallerId = TransactionId.make("00000000-0000-4000-8000-000000000001");

const largerId = TransactionId.make("00000000-0000-4000-8000-000000000002");

const money = (amount: string, currency: Currency = "COP"): ReadonlyMoney => ({
  amount: BigDecimal.fromStringUnsafe(amount),
  currency,
});

const member = (overrides: Partial<ReconciliationMember>): ReconciliationMember => ({
  id: smallerId,
  money: money("9007199254740992"),
  direction: "outflow",
  createdAt: instant,
  ...overrides,
});

const aggregate = (
  categoryId: CategoryId,
  sum: ReadonlyMoney,
  direction: Direction = "outflow"
): Parameters<typeof summarizeTransactionTotals>[0][number] => ({ categoryId, direction, sum });

const link = (
  first: ReconciliationMember,
  second: ReconciliationMember
): Result.Result<LinkedTransactionDecision, IneligibleTransactionPair | SameTransactionPair> =>
  decideTransactionLink(first, second).pipe(Effect.result, Effect.runSync);

const encoded = (amount: string, currency: Currency = "COP"): typeof Money.Encoded => ({
  amount,
  currency,
});

const encodeTotals = Schema.encodeSync(Schema.Array(CurrencyTotals));

it("accepts a movement up to the capture instant and refuses one a millisecond later", () => {
  const outcomes = [earlier, instant, later].map((occurredAt) =>
    Effect.runSyncExit(checkAlreadyOccurred({ occurredAt, now: instant }))
  );

  expect(outcomes).toStrictEqual([
    Exit.void,
    Exit.void,
    Exit.fail(new TransactionNotYetOccurred({ occurredAt: later, now: instant })),
  ]);
});

it("accepts an open-ended Transaction period and refuses one without positive width", () => {
  const outcomes = [
    { from: Option.some(instant), to: Option.none() },
    { from: Option.none(), to: Option.some(instant) },
    { from: Option.some(instant), to: Option.some(later) },
    { from: Option.some(instant), to: Option.some(instant) },
    { from: Option.some(later), to: Option.some(instant) },
  ].map((period) => Effect.runSyncExit(checkTransactionPeriod(period)));

  expect(outcomes).toStrictEqual([
    Exit.void,
    Exit.void,
    Exit.void,
    Exit.fail(new InvalidTransactionPeriod({ from: instant, to: instant })),
    Exit.fail(new InvalidTransactionPeriod({ from: later, to: instant })),
  ]);
});

it.each([
  ["the earliest-created member when it has the smaller ID", instant, later, smallerId],
  ["the earliest-created member when it has the larger ID", later, instant, largerId],
  ["the smaller ID when both members were created at once", instant, instant, smallerId],
] as const)(
  "shows %s, in either caller order",
  (...[, smallerCreatedAt, largerCreatedAt, visibleTransactionId]) => {
    const smaller = member({ createdAt: smallerCreatedAt });
    const larger = member({ id: largerId, createdAt: largerCreatedAt });

    const decision = Result.succeed({
      pair: { firstTransactionId: smallerId, secondTransactionId: largerId },
      visibleTransactionId,
    });

    expect([link(smaller, larger), link(larger, smaller)]).toStrictEqual([decision, decision]);
  }
);

it("links equal Money at any scale and names the one fact that makes a pair ineligible", () => {
  const second = member({ id: largerId, money: money("9007199254740992.00") });

  const outcomes = [
    second,
    { ...second, money: money("9007199254740992", "USD") },
    { ...second, money: money("9007199254740992.01") },
    { ...second, direction: "inflow" as const },
    { ...second, id: smallerId },
  ].map((candidate) => link(member({}), candidate));

  expect(outcomes).toStrictEqual([
    Result.succeed({
      pair: { firstTransactionId: smallerId, secondTransactionId: largerId },
      visibleTransactionId: smallerId,
    }),
    Result.fail(new IneligibleTransactionPair({ reason: "different-currency" })),
    Result.fail(new IneligibleTransactionPair({ reason: "different-amount" })),
    Result.fail(new IneligibleTransactionPair({ reason: "incompatible-direction" })),
    Result.fail(new SameTransactionPair({ transactionId: smallerId })),
  ]);
});

it("totals each Currency and direction apart, largest Category first and ties by identity", () => {
  const aggregates = [
    aggregate(mercado, money("40.10", "USD")),
    aggregate(transporte, money("37500.00")),
    aggregate(mercado, money("1000000"), "inflow"),
    aggregate(vivienda, money("125000")),
    aggregate(ingresos, money("12.5", "EUR"), "inflow"),
    aggregate(mercado, money("37500")),
    aggregate(ingresos, money("3000000"), "inflow"),
  ];

  const totals = [
    {
      currency: "COP",
      outflow: {
        sum: encoded("200000"),
        categories: [
          { categoryId: vivienda, sum: encoded("125000"), share: 0.625 },
          { categoryId: mercado, sum: encoded("37500"), share: 0.1875 },
          { categoryId: transporte, sum: encoded("37500"), share: 0.1875 },
        ],
      },
      inflow: {
        sum: encoded("4000000"),
        categories: [
          { categoryId: ingresos, sum: encoded("3000000"), share: 0.75 },
          { categoryId: mercado, sum: encoded("1000000"), share: 0.25 },
        ],
      },
    },
    {
      currency: "EUR",
      outflow: { sum: encoded("0", "EUR"), categories: [] },
      inflow: {
        sum: encoded("12.5", "EUR"),
        categories: [{ categoryId: ingresos, sum: encoded("12.5", "EUR"), share: 1 }],
      },
    },
    {
      currency: "USD",
      outflow: {
        sum: encoded("40.1", "USD"),
        categories: [{ categoryId: mercado, sum: encoded("40.1", "USD"), share: 1 }],
      },
      inflow: { sum: encoded("0", "USD"), categories: [] },
    },
  ];

  expect(encodeTotals(summarizeTransactionTotals(aggregates))).toStrictEqual(totals);
  expect(encodeTotals(summarizeTransactionTotals(aggregates.toReversed()))).toStrictEqual(totals);
});

it("gives every Category a zero share of a total that is not positive", () => {
  const shares = [["0"], ["5", "-10"]].map((amounts) =>
    summarizeTransactionTotals(amounts.map((amount) => aggregate(mercado, money(amount)))).flatMap(
      ({ outflow }) => outflow.categories.map(({ share }) => share)
    )
  );

  expect(shares).toStrictEqual([[0], [0, 0]]);
});

const decimal = (units: bigint, scale: number): string => {
  if (scale === 0) return String(units);

  const divisor = 10n ** BigInt(scale);

  const fraction = String(units % divisor)
    .padStart(scale, "0")
    .replace(/0+$/u, "");

  return String(units / divisor) + (fraction !== "" ? "." + fraction : "");
};

it("keeps both directions exact across Currency scales when adding small amounts", () => {
  const currencies = [
    { currency: "JPY", scale: 0 },
    { currency: "USD", scale: 2 },
    { currency: "KWD", scale: 3 },
    { currency: "UYW", scale: 4 },
  ] as const;

  return fc.assert(
    fc.property(
      fc.constantFrom(...currencies),
      fc.record({
        large: fc.bigInt({ min: 9007199254740993n, max: 10n ** 24n }),
        small: fc.bigInt({ min: 1n, max: 99999n }),
      }),
      fc.constantFrom("inflow", "outflow"),
      ({ currency, scale }, { large, small }, direction) => {
        const value = (units: bigint): typeof Money.Encoded =>
          encoded(decimal(units, scale), currency);

        const decode = Schema.decodeSync(Money);
        const opposite = direction === "inflow" ? "outflow" : "inflow";

        const totals = summarizeTransactionTotals([
          aggregate(mercado, decode(value(large)), direction),
          aggregate(transporte, decode(value(small)), direction),
          aggregate(ingresos, decode(value(small + 1n)), opposite),
        ]);

        expect(encodeTotals(totals)).toMatchObject([
          {
            currency,
            [direction]: { sum: value(large + small) },
            [opposite]: { sum: value(small + 1n) },
          },
        ]);
      }
    ),
    { seed: 2856, numRuns: 200 }
  );
});

it("totals exact minor units beyond what a double holds in every Currency precision", () => {
  const cases = [
    { currency: "COP", half: "9007199254740993.01", total: "18014398509481986.02" },
    { currency: "JPY", half: "9007199254740993", total: "18014398509481986" },
    { currency: "KWD", half: "9007199254740993.001", total: "18014398509481986.002" },
    { currency: "UYW", half: "9007199254740993.0001", total: "18014398509481986.0002" },
  ] as const;

  const aggregates = cases.flatMap(({ currency, half }) => [
    aggregate(mercado, money(half, currency)),
    aggregate(transporte, money(half, currency)),
  ]);

  expect(encodeTotals(summarizeTransactionTotals(aggregates))).toStrictEqual(
    cases.map(({ currency, half, total }) => ({
      currency,
      outflow: {
        sum: encoded(total, currency),
        categories: [
          { categoryId: mercado, sum: encoded(half, currency), share: 0.5 },
          { categoryId: transporte, sum: encoded(half, currency), share: 0.5 },
        ],
      },
      inflow: { sum: encoded("0", currency), categories: [] },
    }))
  );
});

it("drops insignificant zeros from Money and refuses one digit beyond its Currency", () => {
  const cases = [
    { currency: "JPY", padded: "12.0", amount: "12", excessive: "12.1" },
    { currency: "COP", padded: "12.340", amount: "12.34", excessive: "12.345" },
    { currency: "KWD", padded: "12.3450", amount: "12.345", excessive: "12.3456" },
    { currency: "UYW", padded: "12.34560", amount: "12.3456", excessive: "12.34567" },
  ] as const;

  const outcomes = cases.map(({ currency, padded, excessive }) => ({
    kept: Schema.encodeSync(Money)(Schema.decodeSync(Money)({ amount: padded, currency })),
    refused: Result.isFailure(Schema.decodeResult(Money)({ amount: excessive, currency })),
  }));

  expect(outcomes).toStrictEqual(
    cases.map(({ currency, amount }) => ({ kept: { amount, currency }, refused: true }))
  );
});
