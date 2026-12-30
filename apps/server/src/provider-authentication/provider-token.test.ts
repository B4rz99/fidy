import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { type JWTPayload, SignJWT, exportJWK, generateKeyPair } from "jose";
import { ProviderOidcHttpRequest } from "~/outbound-http/declarations";
import { makeGoogleOutboundHttp, makeMicrosoftOutboundHttp } from "~/outbound-http/operations";
import { browserOrigins } from "~/runtime/runtime-contract";
import {
  makeOutboundTransportFixture,
  testOutboundTransportResponse,
} from "~/test-support/outbound-http";
import type { SheetProvider } from "./declarations";
import { validateProviderToken } from "~/provider-authentication/internal/provider-token";
import { ProviderVerificationFailure } from "~/provider-authentication/internal/token-contract";

const nowSeconds = 1798545600;

const clientId = "fidy-web-client";

const nonce = "attempt-nonce-AAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const tenant = "9188040d-6c67-4c5b-b112-36a304b66dad";

const otherTenant = "aabbccdd-eeff-4567-8123-1234567890ab";

const microsoftIssuer = (company: string): string =>
  `https://login.microsoftonline.com/${company}/v2.0`;

const keyPair = Effect.tryPromise(() => generateKeyPair("RS256", { extractable: true })).pipe(
  Effect.orDie,
  Effect.cached,
  Effect.runSync
);

const environment = {
  BROWSER_ORIGIN: browserOrigins.production,
  GOOGLE_CLIENT_ID: clientId,
  GOOGLE_CLIENT_SECRET: "google-client-secret",
  GOOGLE_REDIRECT_URI: "https://api.fidyapp.com/providers/google/callback",
  MICROSOFT_CLIENT_ID: clientId,
  MICROSOFT_CLIENT_SECRET: "microsoft-client-secret",
  MICROSOFT_REDIRECT_URI: "https://api.fidyapp.com/providers/microsoft/callback",
};

const tokenEndpoints = {
  google: "https://oauth2.googleapis.com/token",
  microsoft: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
} as const;

const evidence = (provider: SheetProvider): Parameters<typeof validateProviderToken>[0] => ({
  environment,
  provider,
  query: new URLSearchParams({ code: "authorization-code" }),
  verifier: "pkce-verifier",
  attempt: { id: "attempt", nonce, expires_at_ms: (nowSeconds + 600) * 1000 },
});

type Variation = "none" | "altered signature" | "signing key of another tenant";

const sign = Effect.fn(function* (claims: JWTPayload, variation: Variation) {
  const { privateKey } = yield* keyPair;

  const token = yield* Effect.tryPromise(() =>
    new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "provider-key" }).sign(privateKey)
  ).pipe(Effect.orDie);

  if (variation !== "altered signature") return token;
  const [header, payload, signature = ""] = token.split(".");

  return `${header}.${payload}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
});

const validate = Effect.fn(function* (
  provider: SheetProvider,
  claims: JWTPayload,
  variation: Variation = "none"
) {
  const { publicKey } = yield* keyPair;
  const jwk = yield* Effect.tryPromise(() => exportJWK(publicKey)).pipe(Effect.orDie);
  const idToken = yield* sign(claims, variation);

  const issuer =
    variation === "signing key of another tenant"
      ? microsoftIssuer(otherTenant)
      : microsoftIssuer("{tenantid}");

  const signingKeys = { keys: [{ ...jwk, kid: "provider-key", alg: "RS256", use: "sig", issuer }] };

  const transport = makeOutboundTransportFixture((request) =>
    request.pipe(
      testOutboundTransportResponse(
        Response.json(
          request.url === tokenEndpoints[provider] ? { id_token: idToken } : signingKeys
        )
      ),
      Effect.succeed
    )
  );

  yield* TestClock.setTime(nowSeconds * 1000);

  return yield* validateProviderToken(evidence(provider)).pipe(
    Effect.provideService(HttpClient.HttpClient, transport)
  );
});

const refusal = (reason: ProviderVerificationFailure["reason"]): ProviderVerificationFailure =>
  new ProviderVerificationFailure({ reason, cause: Option.none() });

const google: JWTPayload = {
  iss: "https://accounts.google.com",
  aud: clientId,
  sub: "google-subject",
  nonce,
  iat: nowSeconds,
  exp: nowSeconds + 1,
  email: "ana@example.test",
};

const googleForTwoClients: JWTPayload = { ...google, aud: [clientId, "another-client"] };

const microsoft: JWTPayload = {
  ...google,
  iss: microsoftIssuer(tenant),
  sub: "microsoft-subject",
  tid: tenant,
  ver: "2.0",
};

describe("Google ID tokens", () => {
  it.effect("accepts a token signed by Google for this client and attempt", () =>
    Effect.gen(function* () {
      expect(yield* validate("google", google)).toStrictEqual({
        issuer: "https://accounts.google.com",
        subject: "google-subject",
        contactEmail: Option.some("ana@example.test"),
        expiresAtMs: (nowSeconds + 1) * 1000,
      });
    })
  );

  it.effect.each([
    ["a wrong signature", google, "altered signature", "signature_invalid"],
    ["another audience", { ...google, aud: "another-client" }, "none", "audience_mismatch"],
    [
      "a second audience without an authorized party",
      googleForTwoClients,
      "none",
      "authorized_party_mismatch",
    ],
    ["another issuer", { ...google, iss: "https://invalid.example" }, "none", "issuer_mismatch"],
    ["another nonce", { ...google, nonce: "wrong" }, "none", "nonce_mismatch"],
    ["an expiry at the current second", { ...google, exp: nowSeconds }, "none", "token_expired"],
  ] as const)("refuses %s", ([, claims, variation, reason]) =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(validate("google", claims, variation))).toStrictEqual(
        refusal(reason)
      );
    })
  );

  it.effect("refuses an empty subject", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(validate("google", { ...google, sub: "" }));

      expect(failure).toBeInstanceOf(ProviderVerificationFailure);
      expect(failure).toMatchObject({ reason: "claims_invalid" });
    })
  );
});

describe("Microsoft ID tokens", () => {
  it.effect("accepts a token signed by Microsoft for this client, tenant and attempt", () =>
    Effect.gen(function* () {
      expect(yield* validate("microsoft", microsoft)).toStrictEqual({
        issuer: microsoftIssuer(tenant),
        subject: "microsoft-subject",
        contactEmail: Option.some("ana@example.test"),
        expiresAtMs: (nowSeconds + 1) * 1000,
      });
    })
  );

  it.effect.each([
    ["a wrong signature", microsoft, "altered signature"],
    ["another audience", { ...microsoft, aud: "another-client" }, "none"],
    ["another issuer", { ...microsoft, iss: "https://invalid.example" }, "none"],
    ["another nonce", { ...microsoft, nonce: "wrong" }, "none"],
    ["an expiry at the current second", { ...microsoft, exp: nowSeconds }, "none"],
    ["an empty subject", { ...microsoft, sub: "" }, "none"],
    ["an invalid tenant", { ...microsoft, tid: "not-a-guid" }, "none"],
    ["an issuer of another tenant", { ...microsoft, iss: microsoftIssuer(otherTenant) }, "none"],
    ["a signing key of another issuer", microsoft, "signing key of another tenant"],
    ["another token version", { ...microsoft, ver: "1.0" }, "none"],
    ["a token issued one second in the future", { ...microsoft, iat: nowSeconds + 1 }, "none"],
  ] as const)("refuses %s", ([, claims, variation]) =>
    Effect.gen(function* () {
      expect(Exit.isFailure(yield* Effect.exit(validate("microsoft", claims, variation)))).toBe(
        true
      );
    })
  );
});

describe.each(["google", "microsoft"] as const)("%s provider transport", (provider) => {
  it.effect("refuses a provider that does not answer within ten seconds", () =>
    Effect.gen(function* () {
      const fiber = yield* validateProviderToken(evidence(provider)).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          makeOutboundTransportFixture(() => Effect.never)
        ),
        Effect.exit,
        Effect.forkChild
      );

      yield* TestClock.adjust("10 seconds");

      expect(Exit.isFailure(yield* Fiber.join(fiber))).toBe(true);
    })
  );

  it.effect("returns a redirect as is with one manual-redirect call for each request", () =>
    Effect.gen(function* () {
      const redirects: Array<string> = [];

      const fetch = Object.assign(
        (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          redirects.push(init?.redirect ?? "follow");

          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } })
          );
        },
        { preconnect: globalThis.fetch.preconnect }
      );

      const services = yield* Layer.build(FetchHttpClient.layer);
      const make = provider === "google" ? makeGoogleOutboundHttp : makeMicrosoftOutboundHttp;

      const http = make({
        clientId,
        clientSecret: Redacted.make("client-secret"),
        redirectUri: environment.GOOGLE_REDIRECT_URI,
        httpClient: Context.get(services, HttpClient.HttpClient),
      });

      const responses = yield* Effect.all([
        http.execute(ProviderOidcHttpRequest.SigningKeys()),
        http.execute(
          ProviderOidcHttpRequest.TokenExchange({
            code: Redacted.make("code"),
            verifier: Redacted.make("verifier"),
          })
        ),
      ]).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));

      expect(responses.map(({ status }) => status)).toStrictEqual([302, 302]);
      expect(redirects).toStrictEqual(["manual", "manual"]);
    })
  );
});
