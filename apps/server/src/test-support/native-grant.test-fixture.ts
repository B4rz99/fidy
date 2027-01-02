import { SecureRandom } from "effect/crypto";
import { DateTime, Effect, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import { expect } from "vitest";
import { oauthIssuer, oauthPaths, oauthResource } from "~/oauth-agents/declarations";
import { alice, bob, seed } from "./financial-user-store.test-fixture";
import { browserOrigins } from "~/runtime/runtime-contract";
import { native, nativeOAuthPlatform } from "./user-store.test-fixture";
import type { Miniflare } from "miniflare";

type NativeResponse = Effect.Effect<Awaited<ReturnType<Miniflare["dispatchFetch"]>>>;

export const tokenPair = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
});

const headers = { "content-type": "application/json", "cf-connecting-ip": "192.0.2.75" };

const status = { created: 201, ok: 200, redirect: 302, invalid: 400 };

const weekMs = 604800000,
  proofLength = 43;

export const publicClient = Effect.fn(function* (
  runtime: Miniflare,
  scopes: ReadonlyArray<string>
) {
  const registration = yield* native(() =>
    runtime.dispatchFetch(oauthIssuer + oauthPaths.register, {
      method: "POST",
      headers,
      body: JSON.stringify({
        client_name: "Public client",
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["authorization_code", "refresh_token"],
      }),
    })
  );

  expect(registration.status).toBe(status.created);

  const { client_id } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ client_id: Schema.String })
  )(yield* native(() => registration.json()));

  const authorize = new URL(oauthIssuer + oauthPaths.authorize);
  const verifier = "test-verifier-".repeat(4);

  const challenge = Base64Url.encode(
    new Uint8Array(
      yield* native(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))
    )
  );

  const parameters = new URLSearchParams({
    client_id,
    response_type: "code",
    redirect_uri: "https://client.example/callback",
    resource: oauthResource,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });

  if (scopes.length !== 0) parameters.set("scope", scopes.join(" "));
  authorize.search = parameters.toString();

  const start = yield* native(() =>
    runtime.dispatchFetch(authorize.href, { headers, redirect: "manual" })
  );

  expect(start.status).toBe(status.redirect);
  expect(start.headers.get("location")).toMatch(/\/oauth\/review\/[\w-]+$/u);
  yield* native(() => start.text());
  authorize.searchParams.set("redirect_uri", "https://other.example/callback");

  const wrong = yield* native(() =>
    runtime.dispatchFetch(authorize.href, { headers, redirect: "manual" })
  );

  expect(wrong.status).toBe(status.invalid);
  yield* native(() => wrong.text());

  return { start, client_id, verifier };
});

export const seedOAuthOwners = Effect.fn(function* (runtime: Miniflare) {
  const owner = yield* seed(runtime, alice);
  const other = yield* seed(runtime, bob);

  yield* Effect.forEach(
    [
      [owner, alice.user],
      [other, bob.user],
    ] as const,
    ([store, user]) =>
      store.exec(
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES(?,?,'processing_grant',?)",
        "consent-test-" + SecureRandom.uuidV4Unsafe(),
        user,
        store.now
      ),
    { discard: true }
  );

  return owner;
});

export const oauthBrowserSession =
  (runtime: Miniflare) =>
  (path: string, subject: typeof alice, payload?: unknown): NativeResponse =>
    native(() =>
      runtime.dispatchFetch(oauthIssuer + path, {
        method: payload === undefined ? "GET" : "POST",
        headers: {
          ...headers,
          origin: browserOrigins.production,
          cookie: "__Host-fidy_session=" + subject.bearer,
          "Fidy-Session-Binding": subject.session,
        },
        body: payload === undefined ? null : JSON.stringify(payload),
      })
    );

export const reviewRequestId = (start: Awaited<ReturnType<Miniflare["dispatchFetch"]>>): string =>
  new URL(start.headers.get("location") ?? "").pathname.split("/").at(-1) ?? "";

export const reviewChoice = Effect.fn(function* (
  runtime: Miniflare,
  start: Awaited<ReturnType<Miniflare["dispatchFetch"]>>,
  { scopes, subject }: Readonly<{ scopes: ReadonlyArray<string>; subject: typeof alice }>
) {
  const requestId = reviewRequestId(start);

  const review = yield* oauthBrowserSession(runtime)(
    oauthPaths.review + "?requestId=" + requestId,
    subject
  );

  expect(review.status).toBe(status.ok);

  const { reviewedAt } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ reviewedAt: Schema.DateTimeUtcFromString })
  )(yield* native(() => review.json()));

  return {
    requestId,
    scopes,
    lifetimeDays: 7,
    reviewedAt: DateTime.formatIso(reviewedAt),
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(reviewedAt) + weekMs)),
  };
});

export const connectedReview = Schema.Struct({
  callback: Schema.String,
  connectionId: Schema.String,
});

export const authorizationCode = (callback: string): string =>
  new URL(callback).searchParams.get("code") ?? "";

type TokenFields = Readonly<Record<string, string>>;

const tokenRequest = (runtime: Miniflare, fields: TokenFields): NativeResponse =>
  native(() =>
    runtime.dispatchFetch(oauthIssuer + oauthPaths.token, {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    })
  );

type CodeExchange = Readonly<{ clientId: string; verifier: string; code: string }>;

type CodeFields = Readonly<
  Record<
    "client_id" | "resource" | "code" | "grant_type" | "redirect_uri" | "code_verifier",
    string
  >
>;

const codeFields = ({ clientId, verifier, code }: CodeExchange): CodeFields => ({
  client_id: clientId,
  resource: oauthResource,
  code,
  grant_type: "authorization_code",
  redirect_uri: "https://client.example/callback",
  code_verifier: verifier,
});

export const exchangeCode = ({
  runtime,
  ...exchange
}: CodeExchange & Readonly<{ runtime: Miniflare }>): NativeResponse =>
  tokenRequest(runtime, codeFields(exchange));

const connectAgent = Effect.fn(function* (
  runtime: Miniflare,
  start: Awaited<ReturnType<Miniflare["dispatchFetch"]>>,
  scopes: ReadonlyArray<string>
) {
  const session = oauthBrowserSession(runtime);
  const choice = yield* reviewChoice(runtime, start, { scopes, subject: alice });

  const foreign = yield* session(oauthPaths.connect, bob, { choice });
  expect(foreign.status).toBe(status.invalid);
  yield* native(() => foreign.text());

  const wider = yield* session(oauthPaths.connect, alice, {
    choice: { ...choice, scopes: [...scopes, "write"] },
  });

  expect(wider.status).toBe(status.invalid);
  yield* native(() => wider.text());
  const connect = yield* session(oauthPaths.connect, alice, { choice });
  expect(connect.status).toBe(status.ok);

  const { callback, connectionId } = yield* Schema.decodeUnknownEffect(connectedReview)(
    yield* native(() => connect.json())
  );

  return { session, connectionId, code: authorizationCode(callback) };
});

const approved = Effect.fn(function* (
  runtime: Miniflare,
  start: Awaited<ReturnType<Miniflare["dispatchFetch"]>>,
  scopes: ReadonlyArray<string>
) {
  const owner = yield* seedOAuthOwners(runtime);
  const connected = yield* connectAgent(runtime, start, scopes);

  return { owner, ...connected };
});

export const nativeGrantWithScopes = Effect.fn(function* (
  scopes: ReadonlyArray<string>,
  platform: typeof nativeOAuthPlatform = nativeOAuthPlatform,
  deployment: Readonly<Record<string, string>> = {}
) {
  const create = yield* platform,
    runtime = yield* create(undefined, [], deployment);

  const { start, client_id, verifier } = yield* publicClient(runtime, scopes);
  const { owner, session, code, connectionId } = yield* approved(runtime, start, scopes);

  const exchange = (fields: TokenFields): NativeResponse => tokenRequest(runtime, fields);

  const fields = codeFields({ clientId: client_id, verifier, code });
  const bad = yield* exchange({ ...fields, code_verifier: "z".repeat(proofLength) });
  expect(bad.status).toBe(status.invalid);
  yield* native(() => bad.text());
  const issued = yield* exchange(fields);
  expect(issued.status).toBe(status.ok);

  const credential = yield* Schema.decodeUnknownEffect(tokenPair)(
    yield* native(() => issued.json())
  );

  const lost = yield* exchange(fields);
  expect(lost.status).toBe(status.invalid);
  expect(yield* native(() => lost.text())).not.toContain(credential.access_token);

  return { runtime, owner, session, exchange, client_id, credential, connectionId };
});
