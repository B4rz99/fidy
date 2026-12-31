import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema } from "effect";
import { WhatsAppBusinessPhoneNumberId } from "~/identity/model.pure";
import { WhatsAppProviderMessageId } from "~/provider-evidence/model.pure";
import {
  canRecordConsentIngressDecision,
  classifyConsentIngressReplay,
  decideConsentReply,
  decidePATRevocation,
  hasPendingConsentExpired,
  isConsentIngressDecisionPhase,
  pendingConsentLifetime,
  withdrawsConsent,
} from "./decisions.pure";
import {
  ApprovedUnclaimedExpiryPATRevocation,
  AuthenticatedWebPATRevocation,
  ConsentInboundContent,
  ConsentIngressExchange,
  type ConsentIngressMessage,
  ConsentReplyDecision,
  FixedLifetimeExpiryPATRevocation,
  Sha256Digest,
} from "./model.pure";

const Content = ConsentInboundContent.pipe(Schema.toTaggedUnion("_tag")).cases;

const Phase = ConsentIngressExchange.fields.phase.pipe(Schema.toTaggedUnion("_tag")).cases;

const endpoint = WhatsAppBusinessPhoneNumberId.make("123456789012345");

const initiation = WhatsAppProviderMessageId.make("wamid.initiation");

const reply = WhatsAppProviderMessageId.make("wamid.reply");

const disclosureMessageId = WhatsAppProviderMessageId.make("wamid.disclosure");

const body = Sha256Digest.make("a".repeat(64));

const awaiting = { disclosureMessageId, disclosedAtMs: 100, decisionNotBeforeMs: 200 };

const exchange = (
  phase: ConsentIngressExchange["phase"] = Phase.AwaitingDecision.make(awaiting)
): ConsentIngressExchange => ({
  initiatingMessageId: initiation,
  initiatingBodySha256: body,
  businessPhoneNumberId: endpoint,
  expiresAtMs: 1000,
  phase,
});

const beforeDelivery = exchange(
  Phase.BeforeDelivery.make({
    stage: "outbound_started",
    disclosureMessageId: null,
  })
);

const settled = exchange(Phase.Settled.make({ decision: "accepted", ...awaiting }));

const message = (changes: Partial<ConsentIngressMessage> = {}): ConsentIngressMessage => ({
  providerMessageId: reply,
  bodySha256: body,
  businessPhoneNumberId: endpoint,
  occurredAtMs: 201,
  receivedAtMs: 201,
  ...changes,
});

it.effect(
  "accepts only through the button and declines through the button or a clear refusal",
  () =>
    Effect.gen(function* () {
      expect(yield* decideConsentReply(Content.Choice.make({ choice: "accept" }))).toStrictEqual(
        ConsentReplyDecision.Accepted()
      );
      expect(yield* decideConsentReply(Content.Choice.make({ choice: "decline" }))).toStrictEqual(
        ConsentReplyDecision.Declined()
      );

      const typed = (text: string): Effect.Effect<string> =>
        decideConsentReply(Content.Text.make({ text })).pipe(
          Effect.map((decision) => decision._tag)
        );

      const refusals = ["No", "No acepto", "rechazo", "  NÓ \n  AUTORIZO.!. "];
      const unclear = ["Acepto", "SÍ, ACEPTO!!", "¿Qué es Fidy?", "N.o", "!no", "no acepto nada"];
      expect(yield* Effect.forEach(refusals, typed)).toEqual(refusals.map(() => "Declined"));
      expect(yield* Effect.forEach(unclear, typed)).toEqual(unclear.map(() => "Clarify"));
    })
);

it.effect("keeps a pending disclosure live for exactly 24 hours", () =>
  Effect.gen(function* () {
    const expiresAt = DateTime.addDuration(
      DateTime.makeUnsafe("2026-09-01T12:00:00.000Z"),
      pendingConsentLifetime
    );

    const expiredAt = (now: string): Effect.Effect<boolean> =>
      hasPendingConsentExpired({ pending: { expiresAt }, now: DateTime.makeUnsafe(now) });

    expect(yield* expiredAt("2026-09-02T11:59:59.999Z")).toBe(false);
    expect(yield* expiredAt("2026-09-02T12:00:00.000Z")).toBe(true);
  })
);

it("counts a decision only after the disclosure and the boundary, on the same endpoint", () => {
  const lateDisclosure = exchange(Phase.AwaitingDecision.make({ ...awaiting, disclosedAtMs: 300 }));

  expect(
    [
      { exchange: exchange(), message: message() },
      { exchange: exchange(), message: message({ occurredAtMs: 200 }) },
      { exchange: lateDisclosure, message: message({ occurredAtMs: 301 }) },
      { exchange: lateDisclosure, message: message({ occurredAtMs: 300 }) },
      {
        exchange: exchange(),
        message: message({ businessPhoneNumberId: WhatsAppBusinessPhoneNumberId.make("999") }),
      },
      { exchange: exchange(), message: message({ providerMessageId: initiation }) },
      { exchange: beforeDelivery, message: message() },
      { exchange: settled, message: message() },
    ].map(canRecordConsentIngressDecision)
  ).toEqual([true, false, true, false, false, false, false, false]);
});

it("is in a decision phase once the disclosure is delivered, also after settlement", () => {
  expect([beforeDelivery, exchange(), settled].map(isConsentIngressDecisionPhase)).toEqual([
    false,
    true,
    true,
  ]);
});

const initiating = { providerMessageId: initiation };

const live = { occurredAtMs: 999, receivedAtMs: 999 };

const expired = { occurredAtMs: 1000, receivedAtMs: 1000 };

it.each([
  ["replay", "the same message and body", { ...initiating, ...live }],
  [
    "conflict",
    "another body",
    { ...initiating, ...live, bodySha256: Sha256Digest.make("b".repeat(64)) },
  ],
  ["conflict", "another message", live],
  ["conflict", "the same message at expiry", { ...initiating, ...expired }],
  ["conflict", "another message sent before expiry", { ...expired, occurredAtMs: 999 }],
  ["new", "another message sent at expiry", expired],
] as const)("classifies as %s a repeated initiation with %s", (expected, _, changes) => {
  expect(
    classifyConsentIngressReplay({
      exchange: Option.some(exchange()),
      message: message(changes),
    })
  ).toBe(expected);
});

it("classifies an initiation without an exchange as new", () => {
  expect(
    classifyConsentIngressReplay({ exchange: Option.none(), message: message(initiating) })
  ).toBe("new");
});

it("records who or which policy revoked a PAT", () => {
  const revision = "pat-revocation-2026-09";

  expect(
    (
      [
        "user-revoke-one",
        "user-revoke-all",
        "user-revoke-unclaimed",
        "approved-unclaimed-expiry",
        "fixed-lifetime-expiry",
      ] as const
    ).map((origin) => decidePATRevocation(origin))
  ).toEqual([
    AuthenticatedWebPATRevocation.make({ revision, text: "User revoked this PAT." }),
    AuthenticatedWebPATRevocation.make({ revision, text: "User revoked all active PATs." }),
    AuthenticatedWebPATRevocation.make({
      revision,
      text: "User revoked all unclaimed PAT approvals.",
    }),
    ApprovedUnclaimedExpiryPATRevocation.make({
      revision,
      text: "Unclaimed PAT approval expired under the fixed claim deadline.",
      policyReason: "pat-approved-unclaimed-expiry",
    }),
    FixedLifetimeExpiryPATRevocation.make({
      revision,
      text: "PAT expired at the fixed lifetime deadline.",
      policyReason: "pat-fixed-lifetime-expiry",
    }),
  ]);
});

it("recognizes only explicit withdrawal replies after normalization", () => {
  expect(withdrawsConsent(" NO AUTORIZO ")).toBe(true);
  expect(withdrawsConsent("No acepto")).toBe(true);
  expect(withdrawsConsent("No acepto el importe")).toBe(false);
  expect(withdrawsConsent("Acepto")).toBe(false);
});
