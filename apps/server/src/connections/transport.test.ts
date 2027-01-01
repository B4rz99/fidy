import { expect, it } from "@effect/vitest";
import { Option, Result, Schema } from "effect";
import { ConnectionContinuationReview } from "./declarations";
import { connectionBrowserTransport } from "./runtime";

const forwardedHeaders = ["content-type", "cookie", "origin"];

it("recognizes each browser endpoint by its exact path, operation, method and headers", () => {
  expect(Option.getOrThrow(connectionBrowserTransport("/web/connections/review"))).toStrictEqual({
    operation: "review",
    method: "GET",
    forwardedHeaders,
  });
  expect(Option.getOrThrow(connectionBrowserTransport("/web/connections/begin"))).toStrictEqual({
    operation: "begin",
    method: "POST",
    forwardedHeaders,
  });
});

it("does not treat any other path as a browser transport", () => {
  const paths = [
    "/connections",
    "/web/connections",
    "/web/connections/unknown",
    "/web/connections/review/extra",
    "/web/connections/review/",
    "/web/connections/Review",
    "/web/connections/%72eview",
  ];

  expect(paths.filter((path) => Option.isSome(connectionBrowserTransport(path)))).toStrictEqual([]);
});

type Authorized = Readonly<{ authorization: Readonly<{ url: string; expiresAt: string }> }>;

const reviewed = (phase: string, authorization: Authorized | {}): boolean =>
  Result.isSuccess(
    Schema.decodeResult(Schema.toCodecJson(ConnectionContinuationReview))({
      connection: {
        id: "10000000-0000-4000-8000-000000000001",
        institutionId: "bancolombia",
        state: "Connecting",
      },
      institutionName: "Bancolombia",
      expiresAt: "2026-01-01T00:10:00.000Z",
      phase,
      ...authorization,
    })
  );

const authorizedUntil = (expiresAt: string): Authorized => ({
  authorization: {
    url: "https://auth1-api-open-finance-sandbox.ambientesbc.com/auth?response_type=code&scope=accounts&client_id=10000000-0000-4000-8000-000000000001&request_uri=urn:ietf:params:oauth:request_uri:test",
    expiresAt,
  },
});

const attemptEnd = authorizedUntil("2026-01-01T00:10:00.000Z");

it.each(["ready", "preparing", "failed"])("refuses a bank authorization in phase %s", (phase) => {
  expect(reviewed(phase, {})).toBe(true);
  expect(reviewed(phase, attemptEnd)).toBe(false);
});

it("carries a prepared bank authorization that ends no later than its ConnectionAttempt", () => {
  expect(reviewed("prepared", {})).toBe(true);
  expect(reviewed("prepared", attemptEnd)).toBe(true);
  expect(reviewed("prepared", authorizedUntil("2026-01-01T00:10:00.001Z"))).toBe(false);
});
