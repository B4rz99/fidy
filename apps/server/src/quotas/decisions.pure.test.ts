import { expect, it } from "@effect/vitest";
import { DateTime } from "effect";
import {
  ConsumptionDecision,
  allowancePeriod,
  decideConsumption,
  projectQuotaStatus,
} from "./decisions.pure";
import { AllowanceMeter } from "./model.pure";

const now = DateTime.makeUnsafe("2026-08-01T04:59:59Z");

const resetsAt = DateTime.makeUnsafe("2026-08-01T05:00:00Z");

const july = { startsAt: DateTime.makeUnsafe("2026-07-01T05:00:00Z"), resetsAt };

const [Limited, Uncapped] = AllowanceMeter.members;

const consumed = {
  forwarded_email: 10,
  media_submission: 3,
  hosted_history_turn: 1,
  canonical_call: 50,
};

it("counts allowances per calendar month in Bogotá", () => {
  expect(allowancePeriod(now)).toEqual(july);
  expect(allowancePeriod(resetsAt)).toEqual({
    startsAt: resetsAt,
    resetsAt: DateTime.makeUnsafe("2026-09-01T05:00:00Z"),
  });
});

it("shows each Free allowance on its own and never less than zero remaining", () => {
  expect(projectQuotaStatus({ accessTier: "free", consumed, now })).toEqual({
    accessTier: "free",
    forwardedEmails: Limited.make({ limit: 30, consumed: 10, remaining: 20, period: july }),
    mediaSubmissions: Limited.make({ limit: 2, consumed: 3, remaining: 0, period: july }),
    hostedHistoryTurns: Limited.make({ limit: 2, consumed: 1, remaining: 1, period: july }),
    canonicalCalls: Limited.make({ limit: 50, consumed: 50, remaining: 0, period: july }),
  });
});

it("shows every Pro allowance as uncapped", () => {
  expect(projectQuotaStatus({ accessTier: "pro", consumed, now })).toEqual({
    accessTier: "pro",
    forwardedEmails: Uncapped.make({}),
    mediaSubmissions: Uncapped.make({}),
    hostedHistoryTurns: Uncapped.make({}),
    canonicalCalls: Uncapped.make({}),
  });
});

it.each([
  ["forwarded_email", 30],
  ["media_submission", 2],
  ["hosted_history_turn", 2],
  ["canonical_call", 50],
] as const)("consumes Free %s up to %i and leaves Pro uncapped", (allowance, limit) => {
  const decide = (accessTier: "free" | "pro", used: number): ConsumptionDecision =>
    decideConsumption({ allowance, accessTier, consumed: used, now });

  const exhausted = ConsumptionDecision.Exhausted({ allowance, resetsAt });

  expect(decide("free", 0)).toEqual(ConsumptionDecision.Consume({ remaining: limit - 1 }));
  expect(decide("free", limit - 1)).toEqual(ConsumptionDecision.Consume({ remaining: 0 }));
  expect(decide("free", limit)).toEqual(exhausted);
  expect(decide("free", limit + 1)).toEqual(exhausted);
  expect(decide("pro", limit + 1)).toEqual(ConsumptionDecision.Uncapped());
});
