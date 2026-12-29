import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option } from "effect";
import {
  canRedeemOnboardingProof,
  decideBrowserPairingEmailRequest,
  decideEmailReplacementRequest,
  decideProofAttempt,
  emailWorkflowExpiry,
  proofExpiry,
  selectEmailCodeSymbols,
} from "./decisions.pure";
import { ProofAttemptDecision } from "./model.pure";

const start = DateTime.makeUnsafe("2026-01-01T00:00:00Z");

const at = (millis: number): DateTime.Utc => DateTime.add(start, { milliseconds: millis });

const resendAt = 60_000;

const expiresAt = 600_000;

const workflow = {
  deliveryGeneration: 4,
  resendAvailableAt: at(resendAt),
  expiresAt: at(expiresAt),
};

it.each([
  ["at the resend time", {}, resendAt, "Continue"],
  ["just before the expiry", {}, expiresAt - 1, "Continue"],
  ["before the resend time", {}, resendAt - 1, "Reject"],
  ["at the expiry", {}, expiresAt, "Reject"],
  ["for a stale revision", { credentialRevisionMatches: false }, resendAt, "Reject"],
  ["at the fifth generation", { deliveryGeneration: 5 }, resendAt, "Reject"],
] as const)("decides a browser pairing email %s", (...[, change, now, decision]) => {
  expect(
    decideBrowserPairingEmailRequest({
      existing: Option.some({ ...workflow, credentialRevisionMatches: true, ...change }),
      requestedAt: at(now),
      processedAt: at(now),
    })
  ).toBe(decision);
});

it.effect.each([
  ["without a workflow", Option.none(), 0, "Start"],
  ["for the same candidate before its resend time", { same: true }, resendAt - 1, "Reject"],
  ["for the same candidate at its resend time", { same: true }, resendAt, "UseExisting"],
  ["for another candidate before the resend time", { same: false }, 0, "UseExisting"],
  ["at the expiry", { same: true, generation: 5 }, expiresAt, "ReplaceExpired"],
  ["at the fifth generation", { same: false, generation: 5 }, resendAt, "Reject"],
] as const)("decides an email replacement %s", ([, existing, now, decision]) =>
  Effect.gen(function* () {
    expect(
      yield* decideEmailReplacementRequest({
        existing:
          "same" in existing
            ? Option.some({
                ...workflow,
                candidateMatches: existing.same,
                deliveryGeneration: "generation" in existing ? existing.generation : 4,
              })
            : existing,
        requestedAt: at(now),
      })
    ).toBe(decision);
  })
);

it("expires an email workflow after 24 hours and a proof after 10 minutes", () => {
  expect(DateTime.formatIso(emailWorkflowExpiry(start))).toBe("2026-01-02T00:00:00.000Z");
  expect(DateTime.formatIso(proofExpiry(start))).toBe("2026-01-01T00:10:00.000Z");
});

it.effect.each([
  ["a match just before both expiries", {}, ProofAttemptDecision.Accept()],
  ["a match at the proof expiry", { proofExpiresAt: at(0) }, ProofAttemptDecision.Expired()],
  [
    "a match at the enrollment expiry",
    { enrollmentExpiresAt: at(0) },
    ProofAttemptDecision.Expired(),
  ],
  [
    "the fourth wrong attempt",
    { digestMatches: false, wrongAttempts: 3 },
    ProofAttemptDecision.Wrong({ wrongAttempts: 4 }),
  ],
  [
    "the fifth wrong attempt",
    { digestMatches: false, wrongAttempts: 4 },
    ProofAttemptDecision.Delete(),
  ],
] as const)("decides %s", ([, change, decision]) =>
  Effect.gen(function* () {
    expect(
      yield* decideProofAttempt({
        digestMatches: true,
        wrongAttempts: 4,
        proofExpiresAt: at(1),
        enrollmentExpiresAt: at(1),
        attemptedAt: at(0),
        ...change,
      })
    ).toStrictEqual(decision);
  })
);

it("maps bytes onto the unambiguous alphabet up to the maximum", () => {
  const bytes = Uint8Array.from({ length: 34 }, (_, index) => index);

  expect(selectEmailCodeSymbols({ bytes, maximum: 33 })).toBe("ABCDEFGHJKLMNPQRSTUVWXYZ23456789A");
});

it("redeems an onboarding proof only while it awaits proof before both expiries", () => {
  const live = { state: "awaiting_proof", expiresAtMs: 2, proofExpiresAtMs: 2, nowMs: 1 } as const;

  const others = (["awaiting_delivery", "sending", "rejected", "ambiguous"] as const).map(
    (state) => ({ state })
  );

  expect(canRedeemOnboardingProof(live)).toBe(true);
  expect(
    [...others, { expiresAtMs: 1 }, { proofExpiresAtMs: 1 }].filter((change) =>
      canRedeemOnboardingProof({ ...live, ...change })
    )
  ).toEqual([]);
});
