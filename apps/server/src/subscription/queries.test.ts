import { describe, expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { activeProForUserSelection, activeProUserCondition } from "~/access-tier/operations";
import { UserId } from "~/identity/model.pure";
import { SubscriptionEnrollmentGroup } from "./declarations";
import {
  projectSubscriptionOffers,
  projectSubscriptionStatus,
} from "~/subscription/internal/queries";
import { SubscriptionStatus } from "./model.pure";
import { prepareSubscriptionStatus } from "./operations";
import { paymentEnrollmentTransport } from "./runtime";

const userId = UserId.make("4f1c2a7e-9d3b-4c58-8a16-000000000007");

const priceId = "4f1c2a7e-9d3b-4c58-8a16-000000000001";

const trialStart = Date.parse("2026-03-01T15:00:00Z");

const trialEnd = Date.parse("2026-03-08T15:00:00Z");

const paidStart = Date.parse("2026-03-10T15:00:00Z");

const paidEnd = Date.parse("2026-04-10T15:00:00Z");

const trialOnly = {
  has_pro_grant: 0,
  started_at_ms: trialStart,
  trial_ends_at_ms: trialEnd,
  price_id: null,
  amount: null,
  currency: null,
  billing_period: null,
  service_market: null,
  tax_treatment: null,
  starts_at_ms: null,
  ends_at_ms: null,
  renewal_anchor_ms: null,
  access_ends_at_ms: null,
  cancelled_at_ms: null,
  paid_through_ms: null,
  source_cancellation: null,
};

const paid = {
  ...trialOnly,
  price_id: priceId,
  amount: "28900",
  currency: "COP",
  billing_period: "monthly",
  service_market: "CO",
  tax_treatment: "not-taxable",
  starts_at_ms: paidStart,
  ends_at_ms: paidEnd,
  renewal_anchor_ms: paidEnd,
  access_ends_at_ms: paidEnd,
};

const status = (standingRow: typeof trialOnly | typeof paid, now: number): Schema.Json =>
  Schema.encodeSync(Schema.toCodecJson(SubscriptionStatus))(
    projectSubscriptionStatus({ standingRow, attemptRows: [], now })
  );

const trialStatus = {
  accessTier: "free",
  hasProGrant: false,
  trialPeriod: { startedAt: "2026-03-01T15:00:00.000Z", endsAt: "2026-03-08T15:00:00.000Z" },
  paidSubscription: null,
  cancellation: null,
  recentAttempts: [],
};

const paidStatus = {
  ...trialStatus,
  paidSubscription: {
    priceId,
    money: { amount: "28900", currency: "COP" },
    billingPeriod: "monthly",
    serviceMarket: "CO",
    taxTreatment: "not-taxable",
    startsAt: "2026-03-10T15:00:00.000Z",
    endsAt: "2026-04-10T15:00:00.000Z",
    renewalAnchor: "2026-04-10T15:00:00.000Z",
  },
};

describe("Subscription status", () => {
  it.for([
    ["before the TrialPeriod", trialOnly, trialStart - 1, trialStatus, "free"],
    ["from the start of the TrialPeriod", trialOnly, trialStart, trialStatus, "pro"],
    ["one millisecond before the TrialPeriod ends", trialOnly, trialEnd - 1, trialStatus, "pro"],
    ["at the end of the TrialPeriod", trialOnly, trialEnd, trialStatus, "free"],
    ["between the TrialPeriod and a paid period", paid, paidStart - 1, paidStatus, "free"],
    ["from the start of a paid period", paid, paidStart, paidStatus, "pro"],
    ["one millisecond before a paid period ends", paid, paidEnd - 1, paidStatus, "pro"],
    ["at the end of a paid period", paid, paidEnd, paidStatus, "free"],
  ] as const)("shows the terms and access %s", ([, row, now, expected, accessTier]) => {
    expect(status(row, now)).toStrictEqual({ ...expected, accessTier });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "refuses to decide access at %s",
    (instant) => {
      const users = { sql: "SELECT ? AS userId", params: [userId] };
      const authority = { table: "pats", predicate: "TRUE", bindings: [] } as const;

      const refusal = "Expected a finite number";

      expect(() => status(trialOnly, instant)).toThrow(refusal);
      expect(() => activeProUserCondition({ userId, nowEpochMs: instant })).toThrow(refusal);
      expect(() => activeProForUserSelection({ users, nowEpochMs: instant })).toThrow(refusal);
      expect(() => prepareSubscriptionStatus({ userId, authority, current: instant })).toThrow(
        refusal
      );
    }
  );
});

it("refuses an empty set of Subscription offers", () => {
  expect(() => projectSubscriptionOffers([])).toThrow("Missing key\n  at [0]");
});

describe("payment enrollment routes", () => {
  const root = "/web/subscription";

  const enrollments = `${root}/payment-enrollments`;

  const routes = [
    [`${enrollments}/availability`, "availability", "GET", Option.none()],
    [`${enrollments}/prepare`, "prepare", "POST", Option.none()],
    [`${enrollments}/submit`, "submit", "POST", Option.none()],
    [`${enrollments}/${priceId}`, "status", "GET", Option.some(priceId)],
    [`${root}/billing-attempts/${priceId}`, "billingAttempt", "GET", Option.some(priceId)],
  ] as const;

  it("maps every enrollment endpoint to its operation, method and parameter", () => {
    expect(routes.map(([, operation]) => operation)).toStrictEqual(
      Object.keys(SubscriptionEnrollmentGroup.endpoints)
    );
    expect(routes.map(([path]) => paymentEnrollmentTransport(path))).toStrictEqual(
      routes.map(([, operation, method, parameter]) =>
        Option.some({
          operation,
          method,
          parameter,
          forwardedHeaders: ["content-type", "cookie", "origin"],
        })
      )
    );
  });

  it.each([
    `${enrollments}/not-a-uuid`,
    `${enrollments}/${priceId}0`,
    `${enrollments}/0${priceId}`,
    `${enrollments}/${priceId}/extra`,
    `${root}/payment-sources/${priceId}`,
    `/web/transactions/${priceId}`,
  ])("does not route %s", (path) => {
    expect(paymentEnrollmentTransport(path)).toStrictEqual(Option.none());
  });
});
