import { Effect, Predicate, type Scope } from "effect";
import { exportJWK, exportPKCS8, generateKeyPair } from "jose";
import { BrowserOidcFixture } from "~/directory/oidc.test-fixture";
import { appleSigningIdentity } from "~/directory/oidc-issuers.test-fixture";
import {
  type InProcessPlatform,
  inProcessPlatform,
} from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";

const appleSigningKey = Effect.runSync(
  native(() => generateKeyPair("ES256", { extractable: true })).pipe(
    Effect.flatMap(({ privateKey, publicKey }) =>
      Effect.all({
        privateKey: native(() => exportPKCS8(privateKey)),
        publicKey: native(() => exportJWK(publicKey)),
      })
    ),
    Effect.cached
  )
);

const settings = {
  MICROSOFT_CLIENT_ID: "test-browser-client",
  MICROSOFT_CLIENT_SECRET: "local-provider-fixture",
  MICROSOFT_REDIRECT_URI: "https://api.fidyapp.com/providers/microsoft/callback",
  APPLE_SERVICES_ID: "test-browser-client",
  APPLE_TEAM_ID: appleSigningIdentity.teamId,
  APPLE_KEY_ID: appleSigningIdentity.keyId,
  APPLE_REDIRECT_URI: "https://api.fidyapp.com/providers/apple/callback",
};

type FixtureParameters = ConstructorParameters<typeof BrowserOidcFixture>;

const supplied = <Value>(value: unknown): Value => {
  const accepts = (candidate: unknown): candidate is Value => Predicate.isNotNullish(candidate);

  if (!accepts(value)) throw new Error("A provider fixture binding is missing");

  return value;
};

type Send = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const withAppleExchange = (publicKey: unknown, others: Send): Send => {
  const apple = new BrowserOidcFixture(
    supplied<FixtureParameters[0]>({}),
    supplied<FixtureParameters[1]>({ APPLE_PUBLIC_KEY: publicKey })
  );

  return (input, init) => {
    const request = new Request(input, init);

    return request.url === "https://appleid.apple.com/auth/token"
      ? apple.fetch(request)
      : others(request);
  };
};

const routeEgress = (send: Send): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, "fetch") ?? {};
      Object.assign(globalThis, { fetch: send });

      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        Object.defineProperty(globalThis, "fetch", previous);
      })
  ).pipe(Effect.asVoid);

type ProviderBindings = Readonly<{ FIXTURE_PROVIDER: Readonly<{ fetch: Send }> }>;

export const inProcessProviders = (
  applePrivateKey: "configured" | "missing" = "configured"
): Effect.Effect<InProcessPlatform, never, Scope.Scope> =>
  Effect.gen(function* () {
    const platform = yield* inProcessPlatform;
    const { privateKey, publicKey } = yield* appleSigningKey;
    const bindings = yield* native(() => platform.runtime.getBindings<ProviderBindings>("core"));
    Object.assign(
      bindings,
      settings,
      applePrivateKey === "configured" ? { APPLE_PRIVATE_KEY: privateKey } : {}
    );
    yield* routeEgress(withAppleExchange(publicKey, bindings.FIXTURE_PROVIDER.fetch));

    return platform;
  });
