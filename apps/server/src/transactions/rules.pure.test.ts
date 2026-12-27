import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import type { TransactionNotYetOccurred } from "./model.pure";
import { checkAlreadyOccurred, checkTransactionPeriod } from "./decisions.pure";

const at = (iso: string): DateTime.Utc => DateTime.makeUnsafe(iso);

const decide = (occurredAt: string, now: string): Result.Result<void, TransactionNotYetOccurred> =>
  checkAlreadyOccurred({ occurredAt: at(occurredAt), now: at(now) }).pipe(
    Effect.result,
    Effect.runSync
  );

it("accepts a movement that happened before it was recorded", () => {
  expect(Result.isSuccess(decide("2026-07-20T12:30:00Z", "2026-07-25T09:00:00Z"))).toBe(true);
});

it("accepts a capture that races the clock to the same instant", () => {
  expect(Result.isSuccess(decide("2026-07-25T09:00:00Z", "2026-07-25T09:00:00Z"))).toBe(true);
});

it("rejects a movement dated after the moment it is recorded, which has not happened", () => {
  const outcome = decide("2026-07-26T09:00:00Z", "2026-07-25T09:00:00Z");

  expect(Result.isFailure(outcome)).toBe(true);
});

it("names both instants, so a typo and a clock skew can be told apart", () => {
  const outcome = decide("2026-07-26T09:00:00Z", "2026-07-25T09:00:00Z");

  expect(Result.isFailure(outcome) ? outcome.failure : undefined).toMatchObject({
    occurredAt: at("2026-07-26T09:00:00Z"),
    now: at("2026-07-25T09:00:00Z"),
  });
});

it.effect("accepts open-ended periods and rejects a two-ended period without positive width", () =>
  Effect.gen(function* () {
    const july = at("2026-07-01T00:00:00Z");
    const august = at("2026-08-01T00:00:00Z");

    yield* checkTransactionPeriod({ from: Option.some(july), to: Option.none<DateTime.Utc>() });
    yield* checkTransactionPeriod({ from: Option.none<DateTime.Utc>(), to: Option.some(august) });
    yield* checkTransactionPeriod({ from: Option.some(july), to: Option.some(august) });

    const failure = yield* Effect.flip(
      checkTransactionPeriod({ from: Option.some(august), to: Option.some(july) })
    );

    expect(failure._tag).toBe("InvalidTransactionPeriod");
  })
);

it.effect.prop(
  "includes the exact capture instant and rejects the next millisecond",
  [Schema.Int],
  ([tick]) =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(tick % 1000000);

      yield* Effect.forEach(
        [-1, 0, 1],
        Effect.fnUntraced(function* (offset) {
          const occurredAt = DateTime.makeUnsafe(DateTime.toEpochMillis(now) + offset);
          const result = yield* Effect.result(checkAlreadyOccurred({ occurredAt, now }));
          expect(Result.isSuccess(result)).toBe(offset <= 0);
        })
      );
    })
);
