import { expect, it } from "@effect/vitest";
import {
  Array as Arr,
  Cause,
  Context,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Queue,
  Redacted,
  Schema,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { type JWK, SignJWT, exportJWK, exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { sandboxPublicKey } from "~/bancolombia-sandbox/bancolombia-sandbox-contract";
import { ConnectionAuthorizationUnavailable } from "~/connections/connections-contract";
import { ConnectionAttemptReference } from "~/connections/declarations";
import { UserId } from "~/identity/model.pure";
import { UnknownJsonString } from "~/schema-codecs/declarations";
import { expectNotInspected } from "~/test-support/credential-evidence-harness";
import { TestCrypto } from "~/test-support/crypto-harness";
import {
  activateBancolombiaSandbox,
  authenticateBancolombiaSandbox,
  authorizeBancolombiaSandbox,
  pushBancolombiaSandboxAuthorization,
  revokeBancolombiaSandboxGrant,
  verifyBancolombiaSandboxTokenLifecycle,
} from "./bancolombia-authentication";
import {
  BancolombiaAuthenticationFailed,
  BancolombiaAuthorizationFailed,
  BancolombiaConsentProfile,
} from "./bancolombia-authentication-contract";
import {
  bancolombiaSandboxPreparation,
  verifyBancolombiaSandboxAuthentication,
} from "./bancolombia-authentication-runtime";

const instant = 1_700_000_000_000;

const seconds = instant / 1000;

const minute = 60_000;

const clientId = "10000000-0000-4000-8000-0000000000c1";

const other = "10000000-0000-4000-8000-0000000000c2";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const callback = "https://api.fidyapp.com/connections/bancolombia/sandbox/callback";

const issuer = "https://auth1-api-open-finance-sandbox.ambientesbc.com";

const tokenHost = "https://as1-api-open-finance-sandbox.ambientesbc.com";

const accounts =
  "https://rs1-api-open-finance-sandbox.ambientesbc.com/open-banking/v1/deposits/accounts";

const requestUri = "urn:ietf:params:oauth:request_uri:pushed-1";

const permissions = ["ReadAccountsBasic", "ReadTransactionsDetail"] as const;

const proof = { state: "s".repeat(43), challenge: "c".repeat(43) };

const bankSecret = "bank-body-secret";

const foreign = "https://foreign.example";

const isoAt = (milliseconds: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(milliseconds));

const failedAt = (
  stage: BancolombiaAuthenticationFailed["stage"]
): Exit.Exit<never, BancolombiaAuthenticationFailed> =>
  Exit.fail(new BancolombiaAuthenticationFailed({ stage }));

const endpoints = {
  token_endpoint: `${tokenHost}/token`,
  pushed_authorization_request_endpoint: `${tokenHost}/par`,
  revocation_endpoint: `${tokenHost}/token/revoke`,
  introspection_endpoint: `${tokenHost}/introspection`,
};

const discovery = {
  ...endpoints,
  issuer,
  authorization_endpoint: `${issuer}/auth`,
  jwks_uri:
    "https://s3.us-east-1.amazonaws.com/keystore.sandbox.bancol.col-hub-prod.ozoneapi.co.uk/server",
  token_endpoint_auth_methods_supported: ["private_key_jwt"],
  token_endpoint_auth_signing_alg_values_supported: ["RS256"],
  code_challenge_methods_supported: ["S256"],
  tls_client_certificate_bound_access_tokens: true,
  mtls_endpoint_aliases: endpoints,
};

const signing = Effect.gen(function* () {
  const { privateKey, publicKey } = yield* Effect.tryPromise(() =>
    generateKeyPair("RS256", { extractable: true })
  );

  const identityFor = (consentId: string): Effect.Effect<string, Cause.UnknownError> =>
    Effect.tryPromise(() =>
      new SignJWT({ openbanking_intent_id: consentId })
        .setProtectedHeader({ alg: "RS256", kid: "bank-key" })
        .setIssuer(issuer)
        .setSubject("customer")
        .setAudience(clientId)
        .setIssuedAt(seconds)
        .setExpirationTime(seconds + 300)
        .sign(privateKey)
    );

  return {
    publicKey,
    pem: yield* Effect.tryPromise(() => exportPKCS8(privateKey)),
    jwk: yield* Effect.tryPromise(() => exportJWK(publicKey)),
    identity: yield* identityFor("consent-1"),
    foreignIdentity: yield* identityFor("consent-2"),
  };
}).pipe(Effect.orDie, Effect.cached, Effect.runSync);

type Body = Readonly<Record<string, Schema.Json>>;

type Reply = Readonly<{ status: number; body: Body }>;

type Answer = (usual: Reply) => Reply;

type Answers = Readonly<Record<string, Answer>>;

type Call = Readonly<{
  step: string;
  headers: Headers;
  body: string;
  form: Record<string, string>;
}>;

const bodies = (...rows: ReadonlyArray<Body>): ReadonlyArray<Body> => rows;

const reply =
  (status: number, body: Body = {}): Answer =>
  () => ({ status, body: { ...body, detail: bankSecret } });

const amend =
  (fields: Body): Answer =>
  ({ status, body }) => ({ status, body: { ...body, ...fields, detail: bankSecret } });

const readCall = (request: HttpClientRequest.HttpClientRequest, url: URL): Call => {
  const body = Predicate.isTagged(request.body, "Uint8Array")
    ? new TextDecoder().decode(request.body.body)
    : "";

  const form = Object.fromEntries(new URLSearchParams(body));
  const hint = String(form["token_type_hint"]);

  const steps = new Map([
    [`${issuer}/.well-known/openid-configuration`, "discovery"],
    [discovery.jwks_uri, "keys"],
    [endpoints.token_endpoint, form["grant_type"] === "authorization_code" ? "exchange" : "token"],
    [endpoints.pushed_authorization_request_endpoint, "par"],
    [endpoints.introspection_endpoint, `inspect ${hint}`],
    [endpoints.revocation_endpoint, `revoke ${hint}`],
    [`${accounts}/account-access-consent`, "create consent"],
    [`${accounts}/account-access-consent/consent-1`, "read consent"],
    [accounts, `accounts ${url.searchParams.get("pageNumber") ?? "1"}`],
  ]);

  const step = steps.get(url.origin + url.pathname) ?? url.href;

  return { step, headers: new Headers(request.headers), body, form };
};

const usualBodies = (jwk: JWK, identity: string): ReadonlyMap<string, Body> =>
  new Map<string, Body>([
    ["discovery", discovery],
    ["keys", { keys: [{ kty: "RSA", kid: "bank-key", n: String(jwk.n), e: String(jwk.e) }] }],
    ["token", { access_token: "app-bearer", token_type: "Bearer", expires_in: 600 }],
    [
      "exchange",
      {
        access_token: "customer-access",
        refresh_token: "customer-refresh",
        id_token: identity,
        token_type: "Bearer",
        expires_in: 900,
      },
    ],
    ["par", { request_uri: requestUri, expires_in: 60 }],
    ["create consent", { Data: { ConsentId: "consent-1" } }],
    [
      "read consent",
      { Data: { ConsentId: "consent-1", Status: "Authorised", Permissions: permissions } },
    ],
    [
      "accounts 1",
      {
        Data: {
          AccountReport: [{ AccountIdentification: "savings" }],
          Links: { Next: `${accounts}?pageNumber=2` },
        },
      },
    ],
    ["accounts 2", { Data: { AccountReport: [{ AccountIdentification: "checking" }] } }],
  ]);

const bank = Effect.fn(function* (
  answers: Answers = {},
  during: (step: string) => Effect.Effect<void> = () => Effect.void
) {
  yield* TestClock.setTime(instant);
  const { pem, jwk, identity, publicKey } = yield* signing;
  const services = yield* Layer.build(TestCrypto);
  const calls: Array<Call> = [];
  const steps: Array<string> = [];
  const answered: Array<string> = [];
  const revoked = new Set<string>();
  const usualBody = usualBodies(jwk, identity);

  const httpClient = HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const call = readCall(request, url);
      const { step, form } = call;
      calls.push(call);
      steps.push(step);
      yield* during(step);

      if (step.startsWith("revoke")) revoked.add(String(form["token"]));

      const usual = {
        status: ["par", "create consent"].includes(step) ? 201 : 200,
        body: usualBody.get(step) ?? {
          active: !revoked.has(String(form["token"])),
          client_id: clientId,
        },
      };

      const { status, body } = answers[step]?.(usual) ?? usual;
      answered.push(step);

      return HttpClientResponse.fromWeb(request, Response.json(body, { status }));
    })
  );

  const assertions = Effect.suspend(() =>
    Effect.forEach(
      calls.filter(({ form }) => "client_assertion" in form),
      ({ form }) =>
        Effect.tryPromise(() =>
          jwtVerify(String(form["client_assertion"]), publicKey, {
            currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(instant)),
          })
        )
    )
  );

  return {
    calls,
    steps,
    answered,
    assertions,
    call: (step: string): Call =>
      Option.getOrThrow(Arr.findFirst(calls, (call) => call.step === step)),
    client: {
      secureRandom: Context.get(services, SecureRandom.SecureRandom),
      digest: Context.get(services, Digest.Digest),
      clientId,
      privateKey: Redacted.make(pem),
      publicKey: { ...jwk, alg: "RS256", kid: "fidy-key" },
      httpClient,
    },
  };
});

const anyString: unknown = expect.any(String);

const anyUuid: unknown = expect.stringMatching(uuid);

const assertionForm = {
  client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
  client_assertion: anyString,
};

const expectRefused = (
  exit: Exit.Exit<unknown, BancolombiaAuthorizationFailed>,
  ...secrets: ReadonlyArray<string>
): void => {
  expect(Option.getOrThrow(Exit.findErrorOption(exit))).toBeInstanceOf(
    BancolombiaAuthorizationFailed
  );
  expectNotInspected(exit, ...secrets);
  expectNotInspected(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : exit, ...secrets);
};

it.effect("signs in as the application with one assertion the registered key verifies", () =>
  Effect.gen(function* () {
    const { client, steps, call, assertions } = yield* bank();

    expect(yield* Effect.exit(authenticateBancolombiaSandbox(client))).toStrictEqual(Exit.void);
    expect(steps).toEqual(["discovery", "token"]);
    expect(call("token").form).toEqual({
      ...assertionForm,
      grant_type: "client_credentials",
      scope: "accounts",
    });
    expect(yield* assertions).toMatchObject([
      {
        protectedHeader: { alg: "RS256", kid: "fidy-key" },
        payload: {
          iss: clientId,
          sub: clientId,
          aud: issuer,
          iat: seconds,
          exp: seconds + 300,
          jti: anyUuid,
        },
      },
    ]);
  })
);

it.effect("refuses a private key that does not match the registered key before any request", () =>
  Effect.gen(function* () {
    const { client, steps } = yield* bank();

    const failure = yield* Effect.flip(
      authenticateBancolombiaSandbox({ ...client, publicKey: sandboxPublicKey })
    );

    expect(failure).toStrictEqual(
      new BancolombiaAuthenticationFailed({ stage: "bancolombia_signing" })
    );
    expect(steps).toEqual([]);
  })
);

it.effect.each<{ name: string; answers: Answers; sent: ReadonlyArray<string> }>([
  ...bodies(
    { issuer: foreign },
    { token_endpoint: `${foreign}/token` },
    { token_endpoint_auth_signing_alg_values_supported: ["PS256"] }
  ).map((fields) => ({
    name: `discovery with ${JSON.stringify(fields)}`,
    answers: { discovery: amend(fields) },
    sent: ["discovery"],
  })),
  { name: "a 401", answers: { token: reply(401) }, sent: ["discovery", "token"] },
  {
    name: "a negative token lifetime",
    answers: { token: amend({ expires_in: -1 }) },
    sent: ["discovery", "token"],
  },
])("fails sign-in at the refused stage without a retry after $name", ({ answers, sent }) =>
  Effect.gen(function* () {
    const { client, steps } = yield* bank(answers);

    expect(yield* Effect.exit(authenticateBancolombiaSandbox(client))).toStrictEqual(
      failedAt(sent.includes("token") ? "bancolombia_authentication" : "bancolombia_discovery")
    );
    expect(steps).toEqual(sent);
  })
);

const attempt = { ...proof, consentId: "consent-1", expiresAtMilliseconds: instant + 5 * minute };

it.effect("pushes the exact authorization and returns the bank's page until the push expires", () =>
  Effect.gen(function* () {
    const { client, call, assertions } = yield* bank();
    const pushed = yield* pushBancolombiaSandboxAuthorization({ ...client, ...attempt });
    const url = new URL(pushed.url);

    expect(call("par").form).toEqual({
      ...assertionForm,
      client_id: clientId,
      redirect_uri: callback,
      scope: "accounts:consent-1 openid",
      state: proof.state,
      response_type: "code",
      code_challenge: proof.challenge,
      code_challenge_method: "S256",
    });
    expect(yield* assertions).toMatchObject([{ payload: { iss: clientId, iat: seconds } }]);
    expect(url.origin + url.pathname).toBe(`${issuer}/auth`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: clientId,
      response_type: "code",
      scope: "accounts",
      request_uri: requestUri,
    });
    expect(pushed.expiresAtMilliseconds).toBe(instant + minute);
  })
);

it.effect.each<{ name: string; answers: Answers; sent: ReadonlyArray<string> }>([
  ...bodies(
    { authorization_endpoint: foreign },
    { pushed_authorization_request_endpoint: foreign },
    { issuer: foreign },
    { mtls_endpoint_aliases: { ...endpoints, pushed_authorization_request_endpoint: foreign } },
    { code_challenge_methods_supported: ["plain"] }
  ).map((fields) => ({
    name: `discovery with another ${Object.keys(fields).join()}`,
    answers: { discovery: amend(fields) },
    sent: ["discovery"],
  })),
  ...[302, 500, 200].map((status) => ({
    name: `a push answered with ${status}`,
    answers: { par: reply(status, { request_uri: requestUri, expires_in: 60 }) },
    sent: ["discovery", "par"],
  })),
  ...bodies(
    { request_uri: `${foreign}/${bankSecret}` },
    { expires_in: 0 },
    { expires_in: 36_000 }
  ).map((fields) => ({
    name: `a push with ${JSON.stringify(fields)}`,
    answers: { par: amend(fields) },
    sent: ["discovery", "par"],
  })),
])("stops the authorization without a retry or the bank's body after $name", (row) =>
  Effect.gen(function* () {
    const { client, steps } = yield* bank(row.answers);

    expectRefused(
      yield* Effect.exit(pushBancolombiaSandboxAuthorization({ ...client, ...attempt })),
      bankSecret
    );
    expect(steps).toEqual(row.sent);
  })
);

const encodedProfile = {
  contract: "bancolombia-sandbox-consent-2026-10-27",
  userId: other,
  admission: {
    startsAt: isoAt(instant - minute),
    expiresAt: isoAt(instant + minute),
  },
  financialId: "fidy-financial",
  accountOwner: { SchemeName: "CC", Identification: "123" },
  intent: { permissions, historyPolicy: "bank-default", expiryPolicy: "bank-default" },
};

const profile = Schema.decodeUnknownSync(BancolombiaConsentProfile)(encodedProfile);

const ownAttempt = {
  ...proof,
  profile: Redacted.make(profile),
  expiresAtMilliseconds: instant + minute / 2,
};

it.effect.each<{ name: string; answers: Answers }>([
  { name: "only the consent id", answers: {} },
  {
    name: "every consent field",
    answers: {
      "create consent": reply(200, {
        Data: {
          ConsentId: "consent-1",
          Status: "AwaitingAuthorization",
          Permissions: permissions.toReversed(),
          ExpirationDateTime: isoAt(instant + minute),
        },
      }),
    },
  },
])("creates and records the consent before the push when the bank answers $name", ({ answers }) =>
  Effect.gen(function* () {
    const { client, steps, call, assertions } = yield* bank(answers);

    const authorized = yield* authorizeBancolombiaSandbox({
      ...client,
      ...ownAttempt,
      recordConsent: (id) => Effect.sync(() => steps.push(`record ${id}`)),
    });

    const consent = call("create consent");

    expect(steps).toEqual([
      "discovery",
      "token",
      "create consent",
      "record consent-1",
      "discovery",
      "par",
    ]);
    expect(consent.headers.get("authorization")).toBe("Bearer app-bearer");
    expect(consent.headers.get("x-fapi-financial-id")).toBe("fidy-financial");
    expect(consent.headers.get("x-fapi-interaction-id")).toMatch(uuid);
    expect(yield* Schema.decodeEffect(UnknownJsonString)(consent.body)).toEqual({
      Data: { Permissions: permissions, AccountOwner: encodedProfile.accountOwner },
    });
    expect(call("par").form["scope"]).toBe("accounts:consent-1 openid");
    expect(new Set((yield* assertions).map(({ payload }) => payload.jti)).size).toBe(2);
    expect(authorized.expiresAtMilliseconds).toBe(ownAttempt.expiresAtMilliseconds);
  })
);

const unrecorded = Effect.fail(new BancolombiaAuthorizationFailed({ cause: undefined }));

const consentWith = (
  status: number,
  ...granted: ReadonlyArray<string>
): Readonly<Record<"create consent", Answer>> => ({
  "create consent": reply(status, { Data: { ConsentId: "consent-1", Permissions: granted } }),
});

it.effect.each<{
  name: string;
  answers: Answers;
  record: Effect.Effect<void, BancolombiaAuthorizationFailed>;
}>([
  { name: "a 503", answers: consentWith(503, ...permissions), record: Effect.void },
  { name: "fewer permissions", answers: consentWith(201, permissions[0]), record: Effect.void },
  {
    name: "duplicated permissions",
    answers: consentWith(201, permissions[0], permissions[0]),
    record: Effect.void,
  },
  { name: "an unrecorded consent", answers: {}, record: unrecorded },
])("stops before the push after $name", ({ answers, record }) =>
  Effect.gen(function* () {
    const { client, steps } = yield* bank(answers);

    expectRefused(
      yield* Effect.exit(
        authorizeBancolombiaSandbox({ ...client, ...ownAttempt, recordConsent: () => record })
      )
    );
    expect(steps).toEqual(["discovery", "token", "create consent"]);
  })
);

const returned = {
  code: Redacted.make("bank-code"),
  verifier: Redacted.make("original-verifier"),
  consentId: "consent-1",
  state: proof.state,
  intent: profile.intent,
  expiresAtMilliseconds: instant + 5 * minute,
};

const heldGrant = {
  accessToken: Option.some(Redacted.make("customer-access")),
  refreshToken: Option.some(Redacted.make("customer-refresh")),
  expiresAtMilliseconds: instant + 900_000,
};

it.effect("retains the exchanged grant before reading every Account as the customer", () =>
  Effect.gen(function* () {
    const { client, steps, calls, call } = yield* bank();
    const retained: Array<unknown> = [];

    const found = yield* activateBancolombiaSandbox({
      ...client,
      ...returned,
      retainGrant: ({ accessToken, refreshToken, expiresAtMilliseconds }) =>
        Effect.sync(() => {
          steps.push("retain");
          retained.push(
            Option.map(accessToken, Redacted.value),
            Option.map(refreshToken, Redacted.value),
            expiresAtMilliseconds
          );
        }),
    }).pipe(Effect.provideService(SecureRandom.SecureRandom, client.secureRandom));

    expect(found).toEqual(["savings", "checking"]);
    expect(retained).toEqual([
      Option.some("customer-access"),
      Option.some("customer-refresh"),
      heldGrant.expiresAtMilliseconds,
    ]);
    expect(steps).toEqual([
      "discovery",
      "keys",
      "exchange",
      "retain",
      "discovery",
      "token",
      "read consent",
      "accounts 1",
      "accounts 2",
      "read consent",
    ]);
    expect(call("exchange").form).toEqual({
      ...assertionForm,
      grant_type: "authorization_code",
      scope: "accounts",
      code: "bank-code",
      code_verifier: "original-verifier",
      redirect_uri: callback,
    });
    expect(Array.from(call("keys").headers.keys())).toEqual(["accept"]);
    expect(
      calls
        .filter(({ step }) => step.startsWith("accounts"))
        .map(({ headers }) => headers.get("authorization"))
    ).toEqual(["Bearer customer-access", "Bearer customer-access"]);
  })
);

it.effect("reads no Account when the bank answers for another consent", () =>
  Effect.gen(function* () {
    const { foreignIdentity } = yield* signing;

    const foreignAnswers: ReadonlyArray<Answers> = [
      { exchange: amend({ id_token: foreignIdentity }) },
      {
        "read consent": reply(200, {
          Data: { ConsentId: "consent-2", Status: "Authorised", Permissions: permissions },
        }),
      },
    ];

    yield* Effect.forEach(
      foreignAnswers,
      Effect.fnUntraced(function* (answers) {
        const { client, steps } = yield* bank(answers);

        expectRefused(
          yield* activateBancolombiaSandbox({
            ...client,
            ...returned,
            retainGrant: () => Effect.void,
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, client.secureRandom),
            Effect.exit
          ),
          "customer-access"
        );
        expect(steps).toContain("exchange");
        expect(steps.filter((step) => step.startsWith("accounts"))).toEqual([]);
      }),
      { discard: true }
    );
  })
);

const cleanupSteps = [
  "inspect refresh_token",
  "inspect access_token",
  "revoke refresh_token",
  "inspect refresh_token",
  "revoke access_token",
  "inspect access_token",
];

it.effect("revokes a grant it cannot retain and stops that cleanup after 60 seconds", () =>
  Effect.gen(function* () {
    const arrivals = yield* Queue.unbounded<string>();

    const { client, steps, answered } = yield* bank({}, (step) =>
      Queue.offer(arrivals, step).pipe(Effect.andThen(Effect.sleep("9 seconds")))
    );

    yield* Queue.take(arrivals).pipe(
      Effect.andThen(TestClock.adjust("9 seconds")),
      Effect.forever,
      Effect.forkScoped
    );

    const exit = yield* activateBancolombiaSandbox({
      ...client,
      ...returned,
      retainGrant: () => unrecorded,
    }).pipe(Effect.provideService(SecureRandom.SecureRandom, client.secureRandom), Effect.exit);

    expect(exit).toStrictEqual(Exit.fail(new BancolombiaAuthorizationFailed({ cause: undefined })));
    expect(steps).toEqual(["discovery", "keys", "exchange", "discovery", ...cleanupSteps]);
    expect(answered).toEqual(steps.slice(0, -1));
  })
);

const unproven = { observedTokens: [], recordActive: (): Effect.Effect<void> => Effect.void };

it.effect("inspects, revokes and reinspects the refresh token and then the access token", () =>
  Effect.gen(function* () {
    const { client, steps, calls } = yield* bank();
    const active: Array<string> = [];
    yield* revokeBancolombiaSandboxGrant({
      ...client,
      grant: heldGrant,
      proof: Option.some({
        ...unproven,
        recordActive: (type) => Effect.sync(() => active.push(type)),
      }),
    });

    expect(steps).toEqual(["discovery", ...cleanupSteps]);
    expect(calls.slice(1, 3).map(({ form }) => form["token"])).toEqual([
      "customer-refresh",
      "customer-access",
    ]);
    expect(active).toEqual(["refresh_token", "access_token"]);
  })
);

const none = Option.none<Redacted.Redacted<string>>();

const inactive = reply(200, { active: false });

const inspected = (
  answer: Answer
): Readonly<Record<"inspect refresh_token" | "inspect access_token", Answer>> => ({
  "inspect refresh_token": answer,
  "inspect access_token": answer,
});

const bothRevoked = ["revoke refresh_token", "revoke access_token"];

type Cleanup = Readonly<{
  answers: Answers;
  revoked: ReadonlyArray<string>;
  held: Partial<typeof heldGrant>;
  record: Effect.Effect<void, BancolombiaAuthorizationFailed>;
}>;

it.effect.each<Readonly<{ name: string }> & Partial<Cleanup>>([
  {
    name: "the refresh token cannot be revoked",
    answers: { "revoke refresh_token": reply(500) },
    revoked: bothRevoked,
  },
  {
    name: "tokens stay active",
    answers: inspected(amend({ active: true })),
    revoked: bothRevoked,
  },
  {
    name: "tokens belong to another client",
    answers: inspected(amend({ client_id: other })),
  },
  { name: "tokens cannot be inspected", answers: inspected(reply(401)) },
  { name: "tokens were already inactive", answers: inspected(inactive) },
  {
    name: "only the access token's expiry explains an inactive refresh token",
    answers: inspected(inactive),
    held: { accessToken: none, expiresAtMilliseconds: instant },
  },
  { name: "active tokens cannot be recorded", record: unrecorded },
  {
    name: "discovery names another revocation endpoint",
    answers: { discovery: amend({ revocation_endpoint: foreign }) },
  },
  { name: "the grant holds no token", held: { accessToken: none, refreshToken: none } },
])("fails the cleanup without showing a token when $name", (row) =>
  Effect.gen(function* () {
    const { answers = {}, revoked = [], held = {}, record = Effect.void } = row;
    const { client, steps } = yield* bank(answers);

    const exit = yield* Effect.exit(
      revokeBancolombiaSandboxGrant({
        ...client,
        grant: { ...heldGrant, ...held },
        proof: Option.some({ ...unproven, recordActive: () => record }),
      })
    );

    expectRefused(exit, "customer-access", "customer-refresh");
    expect(steps.filter((step) => step.startsWith("revoke"))).toEqual(revoked);
  })
);

it.effect.each([
  { type: "access_token", held: { refreshToken: none } },
  { type: "refresh_token", held: { accessToken: none } },
])("cleans a grant that holds only its $type", ({ type, held }) =>
  Effect.gen(function* () {
    const { client, steps } = yield* bank();
    yield* revokeBancolombiaSandboxGrant({
      ...client,
      grant: { ...heldGrant, ...held },
      proof: Option.some(unproven),
    });

    expect(steps).toEqual(["discovery", `inspect ${type}`, `revoke ${type}`, `inspect ${type}`]);
  })
);

it.effect("accepts an inactive token that expired or that an earlier attempt saw active", () =>
  Effect.gen(function* () {
    const { client, steps } = yield* bank(inspected(inactive));
    yield* revokeBancolombiaSandboxGrant({
      ...client,
      grant: { ...heldGrant, expiresAtMilliseconds: instant },
      proof: Option.some({ ...unproven, observedTokens: ["refresh_token"] }),
    });

    expect(steps).toEqual(["discovery", ...cleanupSteps]);
  })
);

const lifecycleSteps = [
  "discovery",
  "token",
  "inspect access_token",
  "revoke access_token",
  "inspect access_token",
];

it.effect("proves the application token's lifecycle with a new assertion for every request", () =>
  Effect.gen(function* () {
    const { client, steps, calls, assertions } = yield* bank();
    yield* verifyBancolombiaSandboxTokenLifecycle(client);

    expect(steps).toEqual(lifecycleSteps);
    expect(calls.filter(({ headers }) => headers.has("authorization"))).toEqual([]);
    expect(calls.slice(2).map(({ form }) => form)).toEqual(
      Array.from({ length: 3 }, () => ({
        ...assertionForm,
        token: "app-bearer",
        token_type_hint: "access_token",
      }))
    );
    expect(new Set((yield* assertions).map(({ payload }) => payload.jti)).size).toBe(4);
  })
);

const throughRevocation = lifecycleSteps.slice(0, 4);

type Lifecycle = Readonly<{ name: string; answers: Answers; sent: ReadonlyArray<string> }>;

type Interlude = Readonly<{ during: (step: string) => Effect.Effect<void> }>;

it.effect.each<Lifecycle & Partial<Interlude>>([
  { name: "was inactive before", answers: inspected(inactive), sent: throughRevocation },
  {
    name: "belongs to another client",
    answers: inspected(amend({ client_id: other })),
    sent: throughRevocation,
  },
  { name: "cannot be inspected", answers: inspected(reply(401)), sent: throughRevocation },
  { name: "stays active", answers: inspected(amend({ active: true })), sent: lifecycleSteps },
  {
    name: "expires during the check",
    answers: { token: amend({ expires_in: 5 }) },
    sent: lifecycleSteps,
    during: (step): Effect.Effect<void> =>
      step.startsWith("revoke") ? TestClock.adjust("5 seconds") : Effect.void,
  },
  {
    name: "cannot be revoked",
    answers: { "revoke access_token": reply(500) },
    sent: throughRevocation,
  },
  {
    name: "would go to a foreign revocation endpoint",
    answers: { discovery: amend({ revocation_endpoint: foreign }) },
    sent: ["discovery"],
  },
])("fails the token lifecycle when the token $name", ({ answers, sent, during }) =>
  Effect.gen(function* () {
    const { client, steps } = yield* bank(answers, during);

    expect(yield* Effect.exit(verifyBancolombiaSandboxTokenLifecycle(client))).toStrictEqual(
      failedAt("bancolombia_token_lifecycle")
    );
    expect(steps).toEqual(sent);
  })
);

it.effect("refuses an incomplete configuration without sending anything", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const client = { BANCOLOMBIA_SANDBOX_CLIENT_ID: clientId };
    const key = { BANCOLOMBIA_SANDBOX_PRIVATE_KEY_PEM: (yield* signing).pem };

    const binding = {
      BANCOLOMBIA_SANDBOX_MTLS: {
        fetch: (input: unknown): Promise<Response> => {
          sent.push(input);

          return Promise.resolve(Response.json(discovery));
        },
      },
    };

    const exits = yield* Effect.forEach(
      [
        { ...client, ...key },
        { ...client, ...binding },
        { ...key, ...binding },
        { ...key, ...binding, BANCOLOMBIA_SANDBOX_CLIENT_ID: "not-a-uuid" },
      ],
      (environment) => Effect.exit(verifyBancolombiaSandboxAuthentication(environment))
    );

    expect(exits).toStrictEqual(
      Array.from({ length: 4 }, () => failedAt("bancolombia_configuration"))
    );
    expect(sent).toEqual([]);
  })
);

const installed = (text: string): ReturnType<typeof bancolombiaSandboxPreparation> =>
  bancolombiaSandboxPreparation({
    environment: { BANCOLOMBIA_SANDBOX_CONSENT_PROFILE: text },
    userId: other,
  });

const profileWith = (fields: Body): string => JSON.stringify({ ...encodedProfile, ...fields });

it("installs only a bounded, current consent profile of the same User", () => {
  const accepted = [
    profileWith({}).padEnd(8192),
    profileWith({ financialId: "" }),
    profileWith({ customerIpAddress: "192.0.2.1" }),
    profileWith({ customerIpAddress: "2001:db8::1" }),
  ];

  const refused = [
    "{",
    profileWith({}).padEnd(8193),
    profileWith({ contract: "bancolombia-sandbox-consent-2025-01-01" }),
    profileWith({ userId: clientId }),
    profileWith({ intent: { ...encodedProfile.intent, permissions: ["ReadEverything"] } }),
    profileWith({ financialId: "fidy\nfinancial" }),
    profileWith({ customerIpAddress: "not-an-address" }),
  ];

  expect(accepted.filter((text) => Option.isNone(installed(text)))).toEqual([]);
  expect(refused.filter((text) => Option.isSome(installed(text)))).toEqual([]);
});

it.effect("prepares no authorization without the mTLS binding", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(instant);

    const exit = yield* Effect.exit(
      Option.getOrThrow(installed(profileWith({}))).prepare({
        ...proof,
        userId: UserId.make(other),
        attempt: ConnectionAttemptReference.make(clientId),
        recordConsent: () => Effect.void,
        expiresAtMilliseconds: instant + minute,
      })
    );

    expect(exit).toStrictEqual(
      Exit.fail(
        new ConnectionAuthorizationUnavailable({
          cause: new BancolombiaAuthenticationFailed({ stage: "bancolombia_configuration" }),
        })
      )
    );
  })
);
