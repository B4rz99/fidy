import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Effect, Option } from "effect";
import {
  type BillingTransactionFact,
  amountInCentsForBilling,
  approvingFinalizedAtFor,
  decideBillingAttemptOutcome,
  decideBillingTransactionStatus,
} from "./billing-rules";
import type { WompiBillingStatus } from "./wompi-model";

const instant = (time: string): DateTime.Utc => DateTime.makeUnsafe(`2026-03-10T${time}Z`);

const fact = (overrides: Partial<BillingTransactionFact>): BillingTransactionFact => ({
  status: Option.some("PENDING"),
  firstObservedAt: instant("15:00:00"),
  negativeObservedAt: Option.none(),
  finalizedAt: Option.none(),
  ...overrides,
});

const pending = fact({});

const unknown = fact({ status: Option.none() });

const unfinalized = fact({ status: Option.some("APPROVED") });

const approved = fact({
  status: Option.some("APPROVED"),
  finalizedAt: Option.some(instant("15:02:00")),
});

const laterApproved = fact({
  status: Option.some("APPROVED"),
  finalizedAt: Option.some(instant("15:01:00")),
});

const negative = (status: "DECLINED" | "VOIDED" | "ERROR", time: string): BillingTransactionFact =>
  fact({ status: Option.some(status), negativeObservedAt: Option.some(instant(time)) });

const declined = negative("DECLINED", "15:01:00");

const statuses = ["PENDING", "APPROVED", "DECLINED", "VOIDED", "ERROR"] as const;

it.effect.each<readonly [Option.Option<WompiBillingStatus>, ReadonlyArray<WompiBillingStatus>]>([
  [Option.none(), statuses],
  [Option.some("PENDING"), statuses],
  [Option.some("APPROVED"), statuses.map(() => "APPROVED" as const)],
  ...(["DECLINED", "VOIDED", "ERROR"] as const).map(
    (kept) => [Option.some(kept), [kept, "APPROVED", kept, kept, kept]] as const
  ),
])("moves one transaction from %s only towards approval", ([current, expected]) =>
  Effect.gen(function* () {
    expect(
      yield* Effect.forEach(statuses, (observed) =>
        decideBillingTransactionStatus({ current, observed })
      )
    ).toStrictEqual(expected);
  })
);

it.effect.each([
  ["no transactions, a day later", "pending", [], "23:59:59", "pending"],
  ["a pending transaction", "pending", [declined, pending], "23:59:59", "pending"],
  ["an unknown status", "pending", [declined, unknown], "23:59:59", "pending"],
  ["an approval without a finalization", "pending", [unfinalized], "23:59:59", "pending"],
  [
    "a finalized approval after a decline",
    "pending",
    [declined, approved],
    "15:02:00",
    "succeeded",
  ],
  ["a finalized approval after failure", "failed", [declined, approved], "15:10:00", "succeeded"],
  [
    "a later pending transaction after failure",
    "failed",
    [declined, pending],
    "15:10:00",
    "failed",
  ],
  ["a decline after success", "succeeded", [declined], "15:10:00", "succeeded"],
  ["one millisecond less than 3 minutes", "pending", [declined], "15:03:59.999", "pending"],
  ["exactly 3 minutes", "pending", [declined], "15:04:00", "failed"],
  [
    "3 minutes from the earliest of several negatives",
    "pending",
    [negative("ERROR", "15:03:00"), declined, negative("VOIDED", "15:02:00")],
    "15:04:00",
    "failed",
  ],
] as const)("decides a BillingAttempt with %s", ([, current, transactions, observedAt, expected]) =>
  Effect.gen(function* () {
    expect(
      yield* decideBillingAttemptOutcome({
        current,
        transactions,
        observedAt: instant(observedAt),
      })
    ).toBe(expected);
  })
);

it.effect("anchors the paid period on the first finalized approval", () =>
  Effect.gen(function* () {
    expect(
      yield* Effect.forEach(
        [[declined, unfinalized, approved, laterApproved], [declined, unfinalized], []],
        approvingFinalizedAtFor
      )
    ).toStrictEqual([Option.some(instant("15:02:00")), Option.none(), Option.none()]);
  })
);

it.effect("converts amounts to exact cents", () =>
  Effect.gen(function* () {
    expect(
      yield* Effect.forEach(["99.99", "28900", "0.5"], (amount) =>
        amountInCentsForBilling(BigDecimal.fromStringUnsafe(amount))
      )
    ).toStrictEqual([9999, 2_890_000, 50]);
  })
);
