import { Option } from "effect";
import { expect, it } from "vitest";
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
