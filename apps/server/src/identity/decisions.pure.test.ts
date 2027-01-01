import { describe, expect, it } from "@effect/vitest";
import { DateTime, Effect } from "effect";
import { isTrialPeriodActive, makeColombianUser, trialPeriodStartingAt } from "./decisions.pure";
import { UserId } from "./model.pure";

const createdAt = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");

const trialPeriod = trialPeriodStartingAt(createdAt);

it("makes a Colombian User whose TrialPeriod starts at creation", () => {
  const userId = UserId.make("5d3c1b9e-7f2a-4c8d-9e1f-2a3b4c5d6e7f");
  const user = makeColombianUser({ userId, createdAt });

  expect({
    ...user,
    createdAt: DateTime.formatIso(user.createdAt),
    trialPeriod: DateTime.formatIso(user.trialPeriod.startedAt),
  }).toStrictEqual({
    id: userId,
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone: "America/Bogota",
    trialPeriod: "2026-06-01T12:00:00.000Z",
    createdAt: "2026-06-01T12:00:00.000Z",
  });
});

it("ends a TrialPeriod exactly 168 hours after it starts", () => {
  expect(DateTime.formatIso(trialPeriod.endsAt)).toBe("2026-06-08T12:00:00.000Z");
});

describe("TrialPeriod activity", () => {
  it.effect.each([
    [DateTime.subtract(createdAt, { milliseconds: 1 }), false],
    [createdAt, true],
    [DateTime.subtract(trialPeriod.endsAt, { milliseconds: 1 }), true],
    [trialPeriod.endsAt, false],
  ] as const)("is active from start inclusive to end exclusive: %s", ([now, expected]) =>
    Effect.gen(function* () {
      expect(yield* isTrialPeriodActive(trialPeriod, now)).toBe(expected);
    })
  );
});
