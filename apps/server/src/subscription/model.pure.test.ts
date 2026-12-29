import { expect, it } from "@effect/vitest";
import { Option, Result, Schema } from "effect";
import type { Money } from "~/kernel/money.pure";
import {
  BillingEmail,
  DaviplataOtpPolicy,
  EnrollmentAvailability,
  EnrollmentDecisions,
  PaymentEnrollment,
  PaymentSubmission,
  PreparedPaymentEnrollment,
  Price,
  RefundAttempt,
  RefundIntent,
  RefundStartFailure,
  SubscriptionCancellation,
  SubscriptionOffers,
  WompiContractEvidence,
} from "./model.pure";

const id = (last: number): string => `4f1c2a7e-9d3b-4c58-8a16-${String(last).padStart(12, "0")}`;

const at = "2026-03-10T15:00:00.000Z";

const later = "2026-04-10T15:00:00.000Z";

const cop = (amount: string): typeof Money.Encoded => ({
  amount,
  currency: "COP",
});

const renewalTerms = {
  automaticRenewal: true,
  renewalReminder: "none",
  cancellation: "future-renewals-only",
  paidAccessEnds: "paid-period-end",
};

const price = {
  id: id(1),
  money: cop("28900"),
  billingPeriod: "monthly",
  serviceMarket: "CO",
  taxTreatment: "not-taxable",
  renewalTerms,
  paymentMethods: ["card", "nequi", "daviplata"],
};

const weekly = { ...price, id: id(2), money: cop("8900"), billingPeriod: "weekly" };

const yearly = { ...price, id: id(3), money: cop("289000"), billingPeriod: "yearly" };

const evidence = {
  kind: "end-user-policy",
  permalink: "https://wompi.co/terms.pdf",
  displayedText: "Acepto el reglamento de Wompi.",
  contentSha256: "0a".repeat(32),
  providerContentHash: "1b".repeat(16),
  observedAt: at,
};

const personalData = { ...evidence, kind: "personal-data-authorization" };

const prepared = {
  status: "prepared",
  enrollmentId: id(4),
  price,
  billingEmail: "ana@example.com",
  contracts: { endUserPolicy: evidence, personalDataAuthorization: personalData },
  recurringDisclosure: {
    revision: "wompi-card-enrollment-v2",
    displayedText: "Fidy cobrará $28.900 cada mes.",
    contentSha256: "2c".repeat(32),
  },
  wompiPublicKey: "pub_test_synthetic",
  paymentSourceMode: "create",
  expiresAt: later,
  method: "card",
};

const enrollment = { enrollmentId: id(4), method: "nequi", priceId: id(1) };

const billingAttempt = {
  status: "pending",
  id: id(5),
  priceId: id(1),
  money: cop("28900"),
  billingPeriod: "monthly",
  serviceMarket: "CO",
  taxTreatment: "not-taxable",
  timeZone: "America/Bogota",
  createdAt: at,
};

const decisions = {
  acceptedEndUserPolicy: true,
  acceptedPersonalDataAuthorization: true,
  authorizedRecurringCharges: true,
};

const cancellation = { cancelledAt: at, paidThrough: later, sourceCancellation: "detached" };

const refund = {
  id: id(6),
  userId: id(7),
  subscriptionId: id(8),
  billingAttemptId: id(5),
  priceId: id(1),
  kind: "refund",
  money: cop("0.01"),
  requestId: id(9),
  reason: "user-request",
  treatment: {
    policyId: "refund-ends-paid-period-v1",
    taxTreatment: "not-taxable",
    paidPeriodEffect: "end-refunded-period-at-verification",
    renewalEffect: "stop-future-renewals",
    accounting: { kind: "sandbox-only" },
  },
  createdAt: at,
};

const pendingRefund = { ...refund, status: "pending", progress: "queued", recovery: "unclaimed" };

const otpUrl = "https://sandbox.wompi.co/v1/daviplata/otp";

const sandboxOtpUrl = "https://api-sandbox.wompi.co/v1/webhook_events/daviplata_response/sandbox";

const otpPolicy = (url: string): typeof DaviplataOtpPolicy.Encoded => ({
  sendUrl: url,
  confirmUrl: url,
});

type RoundTrip = (input: unknown) => Option.Option<Schema.Json>;

const roundTripOf = <A, E>(schema: Schema.Codec<A, E>): RoundTrip => {
  const json = Schema.toCodecJson(schema);

  return (input) => Option.map(Schema.decodeUnknownOption(json)(input), Schema.encodeSync(json));
};

it.each([
  {
    name: "RefundStartFailure",
    roundTrip: roundTripOf(RefundStartFailure),
    accepted: [
      "unsupported",
      "charge-unavailable",
      "amount-exceeds-remaining",
      "currency-mismatch",
      "idempotency-conflict",
      "limited",
      "unavailable",
    ],
    rejected: ["provider-declined", ""],
  },
  {
    name: "Price",
    roundTrip: roundTripOf(Price),
    accepted: [price, weekly, yearly, { ...price, money: cop("0.01") }],
    rejected: [
      { ...price, paymentMethods: [] },
      { ...price, paymentMethods: ["card", "nequi"] },
      { ...price, paymentMethods: ["nequi", "card", "daviplata"] },
      { ...price, billingPeriod: "daily" },
      { ...price, renewalTerms: { ...renewalTerms, automaticRenewal: false } },
    ],
  },
  {
    name: "SubscriptionOffers",
    roundTrip: roundTripOf(SubscriptionOffers),
    accepted: [[weekly, price, yearly]],
    rejected: [[], [weekly, price], [weekly, price, yearly, { ...yearly, id: id(10) }]],
  },
  {
    name: "EnrollmentAvailability",
    roundTrip: roundTripOf(EnrollmentAvailability),
    accepted: [{ enabledMethods: [] }, { enabledMethods: ["card", "nequi", "daviplata"] }],
    rejected: [{ enabledMethods: ["card", "card"] }, { enabledMethods: ["pse"] }],
  },
  {
    name: "PreparedPaymentEnrollment",
    roundTrip: roundTripOf(PreparedPaymentEnrollment),
    accepted: [
      prepared,
      { ...prepared, billingEmail: "", paymentSourceMode: "reuse", method: "nequi" },
      { ...prepared, wompiPublicKey: "pub_prod_A-z_9" },
      { ...prepared, method: "daviplata", daviplataOtpPolicy: otpPolicy(otpUrl) },
    ],
    rejected: [
      { ...prepared, method: "daviplata" },
      { ...prepared, wompiPublicKey: "prv_test_synthetic" },
      { ...prepared, wompiPublicKey: " pub_test_synthetic" },
      { ...prepared, wompiPublicKey: "pub_test_synthetic secret" },
      { ...prepared, wompiPublicKey: "pub_test_" },
    ],
  },
  {
    name: "EnrollmentDecisions",
    roundTrip: roundTripOf(EnrollmentDecisions),
    accepted: [decisions],
    rejected: Object.keys(decisions).map((decision) => ({ ...decisions, [decision]: false })),
  },
  {
    name: "WompiContractEvidence",
    roundTrip: roundTripOf(WompiContractEvidence),
    accepted: [evidence, personalData, { ...evidence, providerContentHash: "f".repeat(128) }],
    rejected: [
      { ...evidence, kind: "marketing" },
      { ...evidence, displayedText: "" },
      ...["a".repeat(63), "a".repeat(65), "A".repeat(64), `${"a".repeat(64)}\n`].map(
        (contentSha256) => ({ ...evidence, contentSha256 })
      ),
      ...["a".repeat(31), "a".repeat(129), "A".repeat(32), `g${"a".repeat(32)}`].map(
        (providerContentHash) => ({ ...evidence, providerContentHash })
      ),
      { ...evidence, providerContentHash: `${"a".repeat(32)}g` },
    ],
  },
  {
    name: "PaymentSubmission",
    roundTrip: roundTripOf(PaymentSubmission),
    accepted: [
      { status: "payment-pending", enrollmentId: id(4), billingAttempt },
      { status: "source-verifying", enrollmentId: id(4) },
      { status: "refused", enrollmentId: id(4), reason: "expired" },
    ],
    rejected: [{ status: "refused", enrollmentId: id(4), reason: "unknown" }],
  },
  {
    name: "PaymentEnrollment",
    roundTrip: roundTripOf(PaymentEnrollment),
    accepted: [
      prepared,
      ...["creating", "available", "expired", "verifying"].map((status) => ({
        ...enrollment,
        status,
      })),
      { ...enrollment, status: "refused", reason: "terms-changed" },
    ],
    rejected: [
      { ...enrollment, status: "refused" },
      { ...enrollment, status: "refused", reason: "expired" },
    ],
  },
  {
    name: "DaviplataOtpPolicy",
    roundTrip: roundTripOf(DaviplataOtpPolicy),
    accepted: [
      otpUrl,
      sandboxOtpUrl,
      "https://production.wompi.co/a",
      `https://sandbox.wompi.co/${"a".repeat(200)}`,
    ].map(otpPolicy),
    rejected: [
      ...[
        "http://sandbox.wompi.co/v1/otp",
        "https://wompi.example/v1/otp",
        `x${otpUrl}`,
        `${otpUrl}?token=1`,
        "https://sandbox.wompi.co/",
        `https://sandbox.wompi.co/${"a".repeat(201)}`,
        "https://api-sandbox.wompi.co/v1/otp",
        `${sandboxOtpUrl}/other`,
      ].map(otpPolicy),
      { ...otpPolicy(otpUrl), sendUrl: "https://wompi.example/v1/otp" },
      { ...otpPolicy(otpUrl), confirmUrl: "https://wompi.example/v1/otp" },
    ],
  },
  {
    name: "SubscriptionCancellation",
    roundTrip: roundTripOf(SubscriptionCancellation),
    accepted: ["detached", "void-pending", "voided"].map((sourceCancellation) => ({
      ...cancellation,
      sourceCancellation,
    })),
    rejected: [{ ...cancellation, sourceCancellation: "active" }],
  },
  {
    name: "RefundIntent",
    roundTrip: roundTripOf(RefundIntent),
    accepted: [{ kind: "card-void" }, { kind: "refund", money: cop("0.01") }],
    rejected: [
      { kind: "refund", money: cop("0") },
      { kind: "refund", money: cop("0.001") },
      { kind: "refund" },
    ],
  },
  {
    name: "RefundAttempt",
    roundTrip: roundTripOf(RefundAttempt),
    accepted: [
      pendingRefund,
      { ...refund, kind: "card-void", status: "succeeded", verifiedAt: later },
      { ...refund, status: "failed", failedAt: later, failure: "provider-refused" },
    ],
    rejected: [
      { ...pendingRefund, progress: "sent" },
      { ...pendingRefund, recovery: "retry-post" },
      { ...pendingRefund, treatment: { ...refund.treatment, renewalEffect: "keep-renewals" } },
      { ...refund, status: "failed", failedAt: later, failure: "timeout" },
    ],
  },
])("$name keeps every accepted value unchanged and rejects the others", (row) => {
  expect(row.accepted.map(row.roundTrip)).toStrictEqual(row.accepted.map(Option.some));
  expect(row.rejected.filter((input) => Option.isSome(row.roundTrip(input)))).toStrictEqual([]);
});

const issueOf = <A, E>(schema: Schema.Codec<A, E>): ((input: unknown) => string) => {
  const decode = Schema.decodeUnknownResult(Schema.toCodecJson(schema));

  return (input) =>
    Result.match(decode(input), {
      onFailure: (error) => error.message,
      onSuccess: () => "accepted",
    });
};

const priceIssue = issueOf(Price);

const offersIssue = issueOf(SubscriptionOffers);

it.each([
  [priceIssue, { ...price, money: cop("0") }, '["money"]["amount"]'],
  [priceIssue, { ...price, money: { amount: "28900", currency: "USD" } }, '["money"]["currency"]'],
  [offersIssue, [price, weekly, yearly], '[0]["billingPeriod"]'],
  [offersIssue, [weekly, yearly, price], '[1]["billingPeriod"]'],
  [offersIssue, [weekly, price, { ...yearly, id: price.id }], '["id"]'],
])("names the offending field of invalid terms: %#", (issue, input, path) => {
  expect(issue(input).split("\n  at ").slice(1)).toStrictEqual([path]);
});

it("stores a billing email trimmed and in lowercase", () => {
  expect(Schema.decodeSync(BillingEmail)("  Ana@Example.COM ")).toBe("ana@example.com");
});
