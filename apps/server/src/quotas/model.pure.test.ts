import { expect, it } from "@effect/vitest";
import { DateTime, Schema } from "effect";
import { AllowanceKind, AllowanceMeter, CanonicalRetryKey, QuotaStatus } from "./model.pure";

it("accepts 1 to 128 URL-safe ASCII characters as a retry key", () => {
  const accepted = ["a", "azAZ09_-", "k".repeat(128)];

  const invalid = Array.from(" \t\n/.+:@[](){}\u0000é").flatMap((character) => [
    `${character}key`,
    `key${character}`,
  ]);

  expect(
    [...accepted, "", "k".repeat(129), ...invalid].filter(Schema.is(CanonicalRetryKey))
  ).toEqual(accepted);
});

it("knows four allowance kinds", () => {
  const kinds = ["forwarded_email", "media_submission", "hosted_history_turn", "canonical_call"];

  expect([...kinds, "storage"].filter(Schema.is(AllowanceKind))).toEqual(kinds);
});

it("carries limited and uncapped meters through JSON with an ISO period", () => {
  const codec = Schema.toCodecJson(AllowanceMeter);
  const [Limited, Uncapped] = AllowanceMeter.members;

  const limited = Limited.make({
    limit: 30,
    consumed: 10,
    remaining: 20,
    period: {
      startsAt: DateTime.makeUnsafe("2026-07-01T05:00:00Z"),
      resetsAt: DateTime.makeUnsafe("2026-08-01T05:00:00Z"),
    },
  });

  const encoded = Schema.encodeSync(codec)(limited);

  expect(encoded).toEqual({
    ...limited,
    period: { startsAt: "2026-07-01T05:00:00.000Z", resetsAt: "2026-08-01T05:00:00.000Z" },
  });
  expect(Schema.decodeSync(codec)(encoded)).toEqual(limited);
  expect(Schema.decodeSync(codec)(Schema.encodeSync(codec)(Uncapped.make({})))).toEqual(
    Uncapped.make({})
  );
});

it("reports quotas only for the free and pro AccessTiers", () => {
  const [, Uncapped] = AllowanceMeter.members;
  const meter = Uncapped.make({});

  const accepted = ["free", "pro", "trial"].filter((accessTier) =>
    Schema.is(QuotaStatus)({
      accessTier,
      forwardedEmails: meter,
      mediaSubmissions: meter,
      hostedHistoryTurns: meter,
      canonicalCalls: meter,
    })
  );

  expect(accepted).toEqual(["free", "pro"]);
});
