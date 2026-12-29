import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { type JWTPayload, SignJWT, exportJWK, generateKeyPair } from "jose";
import { HttpClient } from "effect/http";
import {
  makeOutboundTransportFixture,
  testOutboundTransportResponse,
} from "~/test-support/outbound-http";
import { AppleIdentityToken } from "./declarations";
import { verifyAppleIdentityToken } from "~/provider-authentication/internal/apple-token";
import { ProviderVerificationFailure } from "~/provider-authentication/internal/token-contract";

const nowSeconds = 1798545600;

const audience = "com.obarbozaa.Fidy";

const nonce = "n0nce-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const keyId = "apple-key";

const keys = Effect.tryPromise(() =>
  Promise.all([
    generateKeyPair("RS256", { extractable: true }),
    generateKeyPair("RS256", { extractable: true }),
  ])
).pipe(Effect.cached, Effect.runSync);

const accepted: JWTPayload = {
  iss: "https://appleid.apple.com",
  aud: audience,
  sub: "001234.apple-subject",
  nonce,
  iat: nowSeconds,
  exp: nowSeconds + 1,
  email: "x7k2m9q4@privaterelay.appleid.com",
};

const verify = Effect.fn(function* (claims: JWTPayload, signer: "apple" | "other" = "apple") {
  const [apple, other] = yield* keys;
  const publicKey = yield* Effect.tryPromise(() => exportJWK(apple.publicKey));

  const token = yield* Effect.tryPromise(() =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: keyId })
      .sign(signer === "apple" ? apple.privateKey : other.privateKey)
  );

  yield* TestClock.setTime(nowSeconds * 1000);

  return yield* verifyAppleIdentityToken({
    token: Redacted.make(yield* Schema.decodeEffect(AppleIdentityToken)(token)),
    audience,
    nonce,
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      makeOutboundTransportFixture((request) =>
        Effect.succeed(
          request.pipe(
            testOutboundTransportResponse(
              request.url === "https://appleid.apple.com/auth/keys"
                ? Response.json({ keys: [{ ...publicKey, kid: keyId, alg: "RS256", use: "sig" }] })
                : new Response(null, { status: 404 })
            )
          )
        )
      )
    )
  );
});

describe("Apple identity token verification", () => {
  it.effect("accepts a token issued now that expires in one second", () =>
    Effect.gen(function* () {
      expect(yield* verify(accepted)).toStrictEqual({
        issuer: "https://appleid.apple.com",
        subject: "001234.apple-subject",
        contactEmail: Option.some("x7k2m9q4@privaterelay.appleid.com"),
        expiresAtMs: (nowSeconds + 1) * 1000,
      });
    })
  );

  it.effect.each([
    {
      refused: "another signature",
      claims: accepted,
      signer: "other",
      reason: "signature_invalid",
    },
    {
      refused: "the web Services ID as audience",
      claims: { ...accepted, aud: "test-browser-client" },
      reason: "audience_mismatch",
    },
    {
      refused: "another issuer",
      claims: { ...accepted, iss: "https://appleid.apple.co" },
      reason: "issuer_mismatch",
    },
    {
      refused: "another nonce",
      claims: { ...accepted, nonce: "n0nce-BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
      reason: "nonce_mismatch",
    },
    {
      refused: "an expiry at the current second",
      claims: { ...accepted, exp: nowSeconds },
      reason: "token_expired",
    },
    { refused: "an empty subject", claims: { ...accepted, sub: "" }, reason: "claims_invalid" },
    {
      refused: "an issue time one second ahead",
      claims: { ...accepted, iat: nowSeconds + 1 },
      reason: "issued_in_future",
    },
  ] as const)("refuses a token with $refused", ({ claims, reason, ...rest }) =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(verify(claims, "signer" in rest ? rest.signer : "apple"))
      ).toStrictEqual(new ProviderVerificationFailure({ reason, cause: Option.none() }));
    })
  );
});
