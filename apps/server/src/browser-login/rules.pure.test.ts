import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option } from "effect";
import {
  browserLoginPairingExpiry,
  decideApprovalTransition,
  decideBrowserLoginRedemption,
  decidePendingBrowserLoginProof,
  formatPublicCode,
  orderConfirmationNumbers,
  selectConfirmationNumberChallenge,
  selectPublicCodeSymbols,
} from "./decisions.pure";
import {
  BrowserLoginPublicCodeSymbols,
  BrowserLoginRedemptionDecision,
  PendingBrowserLoginProofDecision,
  type PendingBrowserLoginProofInput,
  type RedemptionInput,
  browserLoginPublicCodeAlphabet,
} from "./model.pure";

const expiresAt = DateTime.makeUnsafe("2026-06-01T12:10:00.000Z");

const beforeExpiry = DateTime.subtract(expiresAt, { milliseconds: 1 });

const proof = (input: Partial<PendingBrowserLoginProofInput>): PendingBrowserLoginProofDecision =>
  decidePendingBrowserLoginProof({
    lifecycle: "pending_approval",
    verifierMatches: true,
    wrongVerifierAttempts: 0,
    attemptedAt: beforeExpiry,
    expiresAt,
    ...input,
  });

const redeem = (input: Partial<RedemptionInput>): BrowserLoginRedemptionDecision =>
  decideBrowserLoginRedemption({
    lifecycle: "pending_approval",
    verifierMatches: true,
    wrongVerifierAttempts: 0,
    minimumPollIntervalSeconds: 5,
    lastAcceptedPollAt: Option.none(),
    attemptedAt: beforeExpiry,
    expiresAt,
    ...input,
  });

const polledAgo = (milliseconds: number): Option.Option<DateTime.Utc> =>
  Option.some(beforeExpiry.pipe(DateTime.subtract({ milliseconds })));

describe("pending proof", () => {
  it("accepts a matching verifier for a live pending pairing", () => {
    expect(proof({})).toStrictEqual(PendingBrowserLoginProofDecision.Accept());
  });

  it.each([
    [0, 1, "pending_approval"],
    [3, 4, "pending_approval"],
    [4, 5, "invalidated"],
    [5, 5, "invalidated"],
  ] as const)("counts wrong verifier %i as attempt %i", (before, after, lifecycle) => {
    expect(proof({ verifierMatches: false, wrongVerifierAttempts: before })).toStrictEqual(
      PendingBrowserLoginProofDecision.WrongVerifier({ wrongVerifierAttempts: after, lifecycle })
    );
  });

  it.each(["ready", "expired", "superseded", "consumed", "invalidated"] as const)(
    "treats a %s pairing as invalid",
    (lifecycle) => {
      expect(proof({ lifecycle })).toStrictEqual(PendingBrowserLoginProofDecision.Invalid());
    }
  );

  it("expires a pending pairing at the exact expiry instant", () => {
    for (const verifierMatches of [true, false]) {
      expect(proof({ verifierMatches, attemptedAt: expiresAt })).toStrictEqual(
        PendingBrowserLoginProofDecision.Expired()
      );
    }
  });
});

describe("redemption", () => {
  it.each([
    { lifecycle: "pending_approval", before: 0, after: 1, next: "pending_approval" },
    { lifecycle: "ready", before: 2, after: 3, next: "ready" },
    { lifecycle: "ready", before: 4, after: 5, next: "invalidated" },
    { lifecycle: "pending_approval", before: 4, after: 5, next: "invalidated" },
    { lifecycle: "ready", before: 5, after: 5, next: "invalidated" },
  ] as const)(
    "counts a wrong verifier on a $lifecycle pairing after $before attempts",
    ({ lifecycle, before, after, next }) => {
      expect(
        redeem({ lifecycle, verifierMatches: false, wrongVerifierAttempts: before })
      ).toStrictEqual(
        BrowserLoginRedemptionDecision.WrongVerifier({
          wrongVerifierAttempts: after,
          lifecycle: next,
        })
      );
    }
  );

  it("expires an active pairing at its expiry instant before judging the verifier", () => {
    for (const lifecycle of ["pending_approval", "ready"] as const) {
      for (const verifierMatches of [true, false]) {
        expect(redeem({ lifecycle, verifierMatches, attemptedAt: expiresAt })).toStrictEqual(
          BrowserLoginRedemptionDecision.Expired()
        );
      }
    }
  });

  it.each(["expired", "superseded", "consumed", "invalidated"] as const)(
    "treats a %s pairing as invalid even with a matching verifier",
    (lifecycle) => {
      expect(redeem({ lifecycle })).toStrictEqual(BrowserLoginRedemptionDecision.Invalid());
    }
  );

  it("consumes a ready pairing with a matching verifier", () => {
    expect(redeem({ lifecycle: "ready" })).toStrictEqual(BrowserLoginRedemptionDecision.Consume());
  });

  it.each([
    ["first", Option.none(), 7],
    ["at the minimum interval", polledAgo(7_000), 7],
  ])("accepts the %s pending poll at the attempted time", (_, lastAcceptedPollAt, interval) => {
    expect(redeem({ lastAcceptedPollAt, minimumPollIntervalSeconds: interval })).toStrictEqual(
      BrowserLoginRedemptionDecision.Pending({
        acceptedAt: beforeExpiry,
        minimumPollIntervalSeconds: interval,
      })
    );
  });

  it.each([
    { elapsedMillis: 2_000, interval: 5, minimumPollIntervalSeconds: 10, retryAfterSeconds: 8 },
    { elapsedMillis: 2_600, interval: 5, minimumPollIntervalSeconds: 10, retryAfterSeconds: 8 },
    { elapsedMillis: 6_999, interval: 7, minimumPollIntervalSeconds: 12, retryAfterSeconds: 6 },
  ])(
    "slows down a poll $elapsedMillis ms after the last with interval $interval",
    ({ elapsedMillis, interval, minimumPollIntervalSeconds, retryAfterSeconds }) => {
      expect(
        redeem({
          lastAcceptedPollAt: polledAgo(elapsedMillis),
          minimumPollIntervalSeconds: interval,
        })
      ).toStrictEqual(
        BrowserLoginRedemptionDecision.SlowDown({ minimumPollIntervalSeconds, retryAfterSeconds })
      );
    }
  );
});

describe("public code", () => {
  it("maps bytes to alphabet symbols in equal ranges, dropping the biased tail", () => {
    const bytes = Array.from({ length: 20 }, (_, byte) => byte);

    expect(selectPublicCodeSymbols({ bytes, maximum: 20 })).toBe(browserLoginPublicCodeAlphabet);
    expect(selectPublicCodeSymbols({ bytes, maximum: 8 })).toBe("BCDFGHJK");
    expect(selectPublicCodeSymbols({ bytes: [20, 239, 240, 255, 39, 41], maximum: 8 })).toBe(
      "BZZC"
    );
  });

  it("shows a public code as four symbols, a hyphen and four symbols", () => {
    expect(formatPublicCode(BrowserLoginPublicCodeSymbols.make("BCDFGHJK"))).toBe("BCDF-GHJK");
  });

  it("expires a pairing ten minutes after creation", () => {
    expect(
      DateTime.formatIso(browserLoginPairingExpiry(DateTime.makeUnsafe("2026-06-01T12:00:00Z")))
    ).toBe("2026-06-01T12:10:00.000Z");
  });
});

it.each([
  [Option.none(), "bind"],
  [Option.some(4n), "bind"],
  [Option.some(5n), "reject"],
  [Option.some(6n), "reject"],
] as const)("decides an approval with ordinal 5 against Ready %s", (readyOrdinal, expected) => {
  expect(decideApprovalTransition({ candidateOrdinal: 5n, readyOrdinal })).toBe(expected);
});

describe("confirmation numbers", () => {
  it("draws three distinct numbers, skipping biased and repeated draws", () => {
    expect(selectConfirmationNumberChallenge([255, 180, 179, 89, 0, 45, 1])).toStrictEqual(
      Option.some({ matching: 99, offered: [99, 10, 55] })
    );
    expect(selectConfirmationNumberChallenge([255, 180, 0, 90, 1])).toStrictEqual(Option.none());
  });

  it.each([
    [[0], [11, 22, 33]],
    [[1], [11, 33, 22]],
    [[2], [22, 11, 33]],
    [[3], [22, 33, 11]],
    [[4], [33, 11, 22]],
    [[251], [33, 22, 11]],
    [
      [252, 253, 254, 255, 6],
      [11, 22, 33],
    ],
    [
      [255, 9],
      [22, 33, 11],
    ],
  ])("orders the numbers with bytes %j", (bytes, order) => {
    expect(orderConfirmationNumbers({ numbers: [11, 22, 33], bytes })).toStrictEqual(
      Option.some(order)
    );
  });

  it("gives no order from biased bytes alone", () => {
    expect(
      orderConfirmationNumbers({ numbers: [11, 22, 33], bytes: [252, 253, 254, 255] })
    ).toStrictEqual(Option.none());
  });
});
