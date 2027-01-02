import { expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import {
  decideOAuthCredentialExpirations,
  isReviewedOAuthExpiration,
  oauthAuthorizationCodeExpiresAt,
  requestedScopes,
} from "./decisions.pure";

const reviewedAt = 1_000_000;

const week = 604_800_000;

it.each([
  ["a review at this instant", {}, true],
  ["a review 599,999 ms old", { current: reviewedAt + 599_999 }, true],
  ["a review 600,000 ms old", { current: reviewedAt + 600_000 }, false],
  ["a review in the future", { current: reviewedAt - 1 }, false],
  ["an earlier expiry", { expiresAt: reviewedAt + week - 1 }, false],
  ["a later expiry", { expiresAt: reviewedAt + week + 1 }, false],
])("judges %s for a seven-day grant", (_, change, accepted) => {
  expect(
    isReviewedOAuthExpiration({
      current: reviewedAt,
      reviewedAt,
      lifetimeDays: 7,
      expiresAt: reviewedAt + week,
      ...change,
    })
  ).toBe(accepted);
});

it("lets a code live a minute, access ten minutes and refresh 30 days, within the grant", () => {
  expect(oauthAuthorizationCodeExpiresAt(5)).toBe(60_005);
  expect(decideOAuthCredentialExpirations({ current: 5, grantExpiresAt: 9_000_000_000 })).toEqual({
    accessExpiresAt: 600_005,
    refreshExpiresAt: 2_592_000_005,
  });
  expect(decideOAuthCredentialExpirations({ current: 5, grantExpiresAt: 6 })).toEqual({
    accessExpiresAt: 6,
    refreshExpiresAt: 6,
  });
});

it.each([
  ["no request", Option.none(), Option.some(["read", "write"])],
  [
    "each scope once",
    Option.some("read dashboard write"),
    Option.some(["read", "dashboard", "write"]),
  ],
  ["a repeated scope", Option.some("read read"), Option.none()],
  ["an unknown scope", Option.some("read admin"), Option.none()],
])("resolves the scopes of %s", (_, requested, scopes) => {
  expect(requestedScopes(requested)).toEqual(scopes);
});

it.prop(
  "GR-03 caps both OAuth deadlines at the original grant across successive renewals",
  {
    lifetimeDays: Schema.Literals([7, 30, 90, 365]),
    progress: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 })),
  },
  ({ lifetimeDays, progress }) => {
    const duration = lifetimeDays * 86_400_000;
    const grantExpiresAt = reviewedAt + duration;
    const renewal = reviewedAt + (duration * progress) / 10_000;

    for (const current of [reviewedAt, renewal, grantExpiresAt - 1, grantExpiresAt]) {
      const { accessExpiresAt, refreshExpiresAt } = decideOAuthCredentialExpirations({
        current,
        grantExpiresAt,
      });

      expect(accessExpiresAt).toBeLessThanOrEqual(grantExpiresAt);
      expect(refreshExpiresAt).toBeLessThanOrEqual(grantExpiresAt);
      expect(accessExpiresAt).toBeGreaterThanOrEqual(current);

      expect(accessExpiresAt > current).toBe(current < grantExpiresAt);
      expect(refreshExpiresAt).toBeGreaterThanOrEqual(accessExpiresAt);
    }
  }
);
