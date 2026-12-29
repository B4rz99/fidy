import { describe, expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Effect, Option } from "effect";
import { IanaTimeZone } from "~/kernel/context.pure";
import type { Currency } from "~/kernel/money.pure";
import {
  type EnrollmentCheckpoint,
  EnrollmentPreparationDecision,
  EnrollmentSubmissionDecision,
  decideEnrollmentPreparation,
  decideEnrollmentSubmission,
  matchesCardVoid,
  paidPeriodFor,
  refundMinorUnits,
  renewalPeriod,
} from "./decisions.pure";
import { type BillingPeriod, PriceId } from "./model.pure";

const utc = (instant: string): DateTime.Utc => DateTime.makeUnsafe(instant);

const bogota = IanaTimeZone.make("America/Bogota");

const newYork = IanaTimeZone.make("America/New_York");

describe("paid periods", () => {
  it.effect.each<{
    name: string;
    billingPeriod: BillingPeriod;
    timeZone: IanaTimeZone;
    boundaries: readonly [string, string, ...ReadonlyArray<string>];
  }>([
    {
      name: "weekly periods last a week, across a year boundary",
      billingPeriod: "weekly",
      timeZone: bogota,
      boundaries: ["2026-12-24T15:00:00Z", "2026-12-31T15:00:00Z", "2027-01-07T15:00:00Z"],
    },
    {
      name: "monthly periods return to day 31 after shorter months",
      billingPeriod: "monthly",
      timeZone: bogota,
      boundaries: [
        "2026-10-31T15:00:00Z",
        "2026-11-30T15:00:00Z",
        "2026-12-31T15:00:00Z",
        "2027-01-31T15:00:00Z",
        "2027-02-28T15:00:00Z",
        "2027-03-31T15:00:00Z",
      ],
    },
    {
      name: "monthly periods clamp the first end and use the local date",
      billingPeriod: "monthly",
      timeZone: bogota,
      boundaries: ["2026-02-01T03:00:00Z", "2026-03-01T03:00:00Z", "2026-04-01T03:00:00Z"],
    },
    {
      name: "yearly periods return to 29 February in leap years",
      billingPeriod: "yearly",
      timeZone: bogota,
      boundaries: [
        "2024-02-29T15:00:00Z",
        "2025-02-28T15:00:00Z",
        "2026-02-28T15:00:00Z",
        "2027-02-28T15:00:00Z",
        "2028-02-29T15:00:00Z",
        "2029-02-28T15:00:00Z",
      ],
    },
    {
      name: "monthly periods keep the wall clock across daylight saving",
      billingPeriod: "monthly",
      timeZone: newYork,
      boundaries: [
        "2026-01-31T15:00:00Z",
        "2026-02-28T15:00:00Z",
        "2026-03-31T14:00:00Z",
        "2026-04-30T14:00:00Z",
      ],
    },
  ])("$name", ({ billingPeriod, timeZone, boundaries }) =>
    Effect.gen(function* () {
      const [start, firstEnd, ...laterEnds] = boundaries.map(utc);

      if (start === undefined || firstEnd === undefined) throw new Error("two boundaries needed");

      expect(yield* paidPeriodFor(billingPeriod, timeZone, start)).toStrictEqual({
        startsAt: start,
        endsAt: firstEnd,
        renewalAnchor: firstEnd,
      });

      const ends = [firstEnd, ...laterEnds];

      const renewals = yield* Effect.forEach(ends.slice(0, -1), (previousEndsAt) =>
        renewalPeriod({ billingPeriod, timeZone, originalStartsAt: start, previousEndsAt })
      );

      expect(renewals).toStrictEqual(
        laterEnds.map((endsAt, index) => ({
          startsAt: ends[index],
          endsAt,
          renewalAnchor: endsAt,
        }))
      );
    })
  );
});

const currentPrice = PriceId.make("4f1c2a7e-9d3b-4c58-8a16-000000000001");

const newPrice = PriceId.make("4f1c2a7e-9d3b-4c58-8a16-000000000002");

const expiresAt = utc("2026-03-10T15:00:00Z");

const checkpoint = (status: EnrollmentCheckpoint["status"]): EnrollmentCheckpoint => ({
  status,
  priceId: currentPrice,
  expiresAt,
});

it("begins a prepared enrollment until the instant it expires", () => {
  const { BeginSubmission, RecordExpiration, ReturnCurrentStatus } = EnrollmentSubmissionDecision;

  const beforeExpiry = DateTime.subtract(expiresAt, { milliseconds: 1 });

  expect(
    [beforeExpiry, expiresAt].map((now) => decideEnrollmentSubmission(checkpoint("prepared"), now))
  ).toStrictEqual([BeginSubmission(), RecordExpiration()]);

  expect(
    (["creating", "verifying", "available", "refused", "expired"] as const).map((status) =>
      decideEnrollmentSubmission(checkpoint(status), beforeExpiry)
    )
  ).toStrictEqual(Array.from({ length: 5 }, () => ReturnCurrentStatus()));
});

const { Observe, ReplaceIntent, ReauthorizeSource, RestartRequired } =
  EnrollmentPreparationDecision;

it.each([
  ["prepared", Observe(), ReplaceIntent()],
  ["available", Observe(), ReauthorizeSource()],
  ["creating", Observe(), Observe()],
  ["verifying", Observe(), Observe()],
  ["refused", RestartRequired(), RestartRequired()],
  ["expired", RestartRequired(), RestartRequired()],
] as const)(
  "prepares again from %s at the same and at a changed Price",
  (status, same, changed) => {
    expect(
      [currentPrice, newPrice].map((requested) =>
        decideEnrollmentPreparation(checkpoint(status), requested)
      )
    ).toStrictEqual([same, changed]);
  }
);

it.each<[string, Currency, Option.Option<number>]>([
  ["0.29", "COP", Option.some(29)],
  ["0.1", "COP", Option.some(10)],
  ["28900", "COP", Option.some(2_890_000)],
  ["90071992547409.91", "COP", Option.some(Number.MAX_SAFE_INTEGER)],
  ["90071992547409.92", "COP", Option.none()],
  ["0", "COP", Option.none()],
  ["28900", "USD", Option.none()],
  ["1.001", "COP", Option.none()],
])("converts a refund of %s %s to exact cents or refuses it", (amount, currency, cents) => {
  expect(refundMinorUnits({ amount: BigDecimal.fromStringUnsafe(amount), currency })).toStrictEqual(
    cents
  );
});

it("recognizes a card void only when every provider fact matches", () => {
  const input = {
    transactionId: "1234-1610641025-49201",
    originalCents: 2_890_000,
    originalReference: "fidy-4f1c2a7e-9d3b-4c58-8a16-000000000001",
    sourceId: 3891,
  };

  const data = {
    id: input.transactionId,
    status: "VOIDED",
    amount_in_cents: 2_890_000,
    reference: input.originalReference,
    currency: "COP",
    payment_source_id: 3891,
  };

  const differences = [
    { id: "1234-1610641025-49202" },
    { status: "APPROVED" },
    { amount_in_cents: 2_889_999 },
    { reference: "fidy-4f1c2a7e-9d3b-4c58-8a16-000000000002" },
    { currency: "USD" },
    { payment_source_id: 3892 },
  ];

  expect(matchesCardVoid({ input, data })).toBe(true);
  expect(
    differences.filter((difference) => matchesCardVoid({ input, data: { ...data, ...difference } }))
  ).toStrictEqual([]);
});
