import { expect, it } from "@effect/vitest";
import { DateTime, Result, Schema, Struct } from "effect";
import {
  ConsentDecisionEvidence,
  ConsentEvent,
  ConsentGrant,
  ConsentInboundContent,
  ConsentIngressExchange,
  ConsentRecord,
  ConsentRecordId,
  DisclosureRevision,
  DisclosureSnapshot,
  PATRevocationOrigin,
  PendingConsentExchange,
  PendingConsentExchangeId,
  PolicyRevision,
  PolicyUrl,
  Sha256Digest,
  WebOnboardingConsentGrantId,
} from "./model.pure";
import { WhatsAppBusinessPortfolioId, WhatsAppBusinessScopedUserId } from "~/identity/model.pure";
import {
  type ProviderMessageEvidence,
  WhatsAppProviderMessageId,
} from "~/provider-evidence/model.pure";
import { PATId } from "~/tokens/model.pure";
import { WebSessionId } from "~/web-session/model.pure";

const Phase = ConsentIngressExchange.fields.phase.pipe(Schema.toTaggedUnion("_tag")).cases;

const Content = ConsentInboundContent.pipe(Schema.toTaggedUnion("_tag")).cases;

const Evidence = ConsentDecisionEvidence.pipe(Schema.toTaggedUnion("_tag")).cases;

const Event = ConsentEvent.pipe(Schema.toTaggedUnion("_tag")).cases;

const Grant = ConsentGrant.pipe(Schema.toTaggedUnion("_tag")).cases;

const Pending = PendingConsentExchange.pipe(Schema.toTaggedUnion("_tag")).cases;

const id = "10000000-0000-4000-8000-000000000001";

const otherId = "10000000-0000-4000-8000-000000000002";

const digest = "0123456789abcdef".repeat(4);

const disclosure = {
  serviceMarket: "CO",
  locale: "es-CO",
  revision: "disclosure-1",
  contentSha256: digest,
  text: "Autorizo a Fidy.",
  policy: { publicUrl: "https://fidy.test/politica", revision: "policy-1", contentSha256: digest },
  purposes: ["Administrar la cuenta", "Organizar las finanzas"],
  dataCategories: ["Contacto"],
  duration: "Mientras use Fidy",
  revocationMethod: "Escribir a Fidy",
};

const provided = (providerMessageId: string): ProviderMessageEvidence => ({
  channel: "whatsapp",
  provider: "kapso",
  providerMessageId,
});

const roundTrips = (schema: Schema.Codec<unknown, unknown>, value: unknown): void => {
  const decoded = Schema.decodeUnknownSync(schema)(value);
  expect(Schema.encodeUnknownSync(schema)(decoded)).toEqual(value);
};

const accepts = (schema: Schema.Codec<unknown, unknown>, value: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(schema)(value));

const disclosureMessage = WhatsAppProviderMessageId.make("wamid.disclosure");

const decisionPhase = {
  disclosureMessageId: disclosureMessage,
  disclosedAtMs: 1,
  decisionNotBeforeMs: 2,
};

it.each([
  Phase.BeforeDelivery.make({ stage: "awaiting_delivery", disclosureMessageId: null }),
  Phase.BeforeDelivery.make({ stage: "outbound_started", disclosureMessageId: disclosureMessage }),
  Phase.AwaitingDecision.make(decisionPhase),
  Phase.Settled.make({ decision: "accepted", ...decisionPhase }),
  Phase.Settled.make({ decision: "declined", ...decisionPhase }),
])("retains an ingress exchange in phase %o", (phase) => {
  roundTrips(ConsentIngressExchange, {
    initiatingMessageId: "wamid.initiation",
    initiatingBodySha256: digest,
    businessPhoneNumberId: "123456789012345",
    expiresAtMs: 3,
    phase,
  });
});

it.each([
  "user-revoke-one",
  "user-revoke-all",
  "user-revoke-unclaimed",
  "approved-unclaimed-expiry",
  "fixed-lifetime-expiry",
])("decodes the PAT revocation origin %s", (origin) => {
  roundTrips(PATRevocationOrigin, origin);
});

const revisions = {
  valid: ["a", "7", "policy-2026.09_1", "a".repeat(64)],
  invalid: ["", "@policy", "policy@", "-policy", "Policy", "a".repeat(65)],
};

const grantId = "Az09_-" + "x".repeat(37);

it.each([
  { name: "policy revision", schema: PolicyRevision, ...revisions },
  { name: "disclosure revision", schema: DisclosureRevision, ...revisions },
  {
    name: "SHA-256 digest",
    schema: Sha256Digest,
    valid: [digest],
    invalid: [digest.slice(1), digest + "0", "g" + digest.slice(1), digest.toUpperCase()],
  },
  {
    name: "policy URL",
    schema: PolicyUrl,
    valid: ["https://fidy.test/politica"],
    invalid: [
      "http://fidy.test",
      "https://",
      "see https://fidy.test",
      "https://fidy.test politica",
    ],
  },
  {
    name: "web onboarding grant id",
    schema: WebOnboardingConsentGrantId,
    valid: [grantId],
    invalid: [
      grantId.slice(1),
      grantId + "x",
      "@" + grantId,
      grantId + "@",
      "+" + grantId.slice(1),
    ],
  },
])("matches the complete grammar of a $name", ({ schema, valid, invalid }) => {
  expect(valid.filter((value) => !accepts(schema, value))).toEqual([]);
  expect(invalid.filter((value) => accepts(schema, value))).toEqual([]);
});

it("reads inbound text and the two button choices only", () => {
  const accept = Content.Choice.make({ choice: "accept" });
  roundTrips(ConsentInboundContent, Content.Text.make({ text: "Hola" }));
  roundTrips(ConsentInboundContent, accept);
  roundTrips(ConsentInboundContent, Content.Choice.make({ choice: "decline" }));
  expect(accepts(ConsentInboundContent, { ...accept, choice: "later" })).toBe(false);
});

const webEvidence = Evidence.AuthenticatedWeb.make({ webSessionId: WebSessionId.make(id) });

it("retains the evidence of each way to decide", () => {
  const unclaimed = Evidence.AutomaticPolicy.make({ policy: "pat-approved-unclaimed-expiry" });

  const messages = Evidence.ProviderQualifiedMessages.make({
    disclosureMessage: provided("wamid.disclosure"),
    decisionMessage: provided("wamid.decision"),
  });

  roundTrips(ConsentDecisionEvidence, messages);
  roundTrips(ConsentDecisionEvidence, webEvidence);
  roundTrips(ConsentDecisionEvidence, unclaimed);
  roundTrips(
    ConsentDecisionEvidence,
    Evidence.AutomaticPolicy.make({ policy: "pat-fixed-lifetime-expiry" })
  );
  expect(accepts(ConsentDecisionEvidence, { ...unclaimed, policy: "pat-forgotten" })).toBe(false);
});

it.each([
  Event.Granted.make({ grant: Grant.Onboarding.make({}) }),
  Event.Granted.make({ grant: Grant.PAT.make({ tokenId: PATId.make(otherId) }) }),
  Event.Granted.make({ grant: Grant.InsightDelivery.make({ insightKind: "weekly-summary" }) }),
  Event.Revoked.make({ grantId: ConsentRecordId.make(otherId) }),
])("retains a ConsentRecord for %o", (event) => {
  roundTrips(ConsentRecord, {
    id,
    subjectUserId: otherId,
    event,
    disclosure,
    occurredAt: "2026-09-01T12:00:00.000Z",
    evidence: webEvidence,
  });
});

it("requires the disclosure message only from an exchange that awaits a decision", () => {
  const pending = {
    id: PendingConsentExchangeId.make(id),
    caller: {
      businessPortfolioId: WhatsAppBusinessPortfolioId.make("portfolio"),
      businessScopedUserId: WhatsAppBusinessScopedUserId.make("CO.caller"),
    },
    disclosure: Schema.decodeUnknownSync(DisclosureSnapshot)(disclosure),
    initiatingMessage: provided("wamid.initiation"),
    createdAt: DateTime.makeUnsafe("2026-09-01T12:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe("2026-09-02T12:00:00.000Z"),
  };

  const encode = Schema.encodeSync(PendingConsentExchange);

  const awaiting = Schema.encodeSync(Pending.AwaitingDecision)(
    Pending.AwaitingDecision.make({
      ...pending,
      disclosedAt: DateTime.makeUnsafe("2026-09-01T12:00:01.000Z"),
      disclosureMessage: provided("wamid.disclosure"),
    })
  );

  roundTrips(PendingConsentExchange, encode(Pending.AwaitingDisclosureDelivery.make(pending)));
  roundTrips(PendingConsentExchange, awaiting);
  expect(accepts(PendingConsentExchange, Struct.omit(awaiting, ["disclosureMessage"]))).toBe(false);
});

it.each([
  ["repeated purposes", { purposes: ["Organizar", "Organizar"] }],
  ["no purposes", { purposes: [] }],
  ["repeated data categories", { dataCategories: ["Contacto", "Contacto"] }],
  ["no data categories", { dataCategories: [] }],
  ["a malformed digest", { contentSha256: "abc" }],
  ["a malformed policy digest", { policy: { ...disclosure.policy, contentSha256: "abc" } }],
])("rejects a disclosure with %s", (_, changes) => {
  expect(accepts(DisclosureSnapshot, disclosure)).toBe(true);
  expect(accepts(DisclosureSnapshot, { ...disclosure, ...changes })).toBe(false);
});
