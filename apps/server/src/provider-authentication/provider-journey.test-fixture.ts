import { Effect, Option, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import type { Miniflare } from "miniflare";
import { webSignupDisclosure } from "~/consent/operations";
import { appleIdentityTokenUrl } from "~/directory/oidc-issuers.test-fixture";
import { BackupRecoveryCode } from "~/recovery/model.pure";
import { browserOrigins, productionTopology } from "~/runtime/runtime-contract";
import { native } from "~/test-support/user-store.test-fixture";
import { type SheetProvider, appleAppAudience } from "./declarations";

export const api = `https://${productionTopology.ingress.hostname}`;

export const browserOrigin = browserOrigins.production;

export const appleOrigin = "https://appleid.apple.com";

const bearerLength = 43;

export const sessionCookie = "__Host-fidy_session=" + "s".repeat(bearerLength);

export type Reply = Awaited<ReturnType<Miniflare["dispatchFetch"]>>;

export type Headers = Readonly<Record<string, string>>;

type Sent = Effect.Effect<Reply>;

export type Client = Readonly<{
  runtime: Miniflare;
  post: (path: string, body: unknown, headers?: Headers) => Sent;
  browser: (path: string, body: unknown, headers?: Headers) => Sent;
  form: (form: string, headers?: Headers) => Sent;
  get: (location: string, headers?: Headers) => Sent;
}>;

const defaults = { "content-type": "application/json", "CF-Connecting-IP": "192.0.2.1" };

export const client = (runtime: Miniflare): Client => {
  const dispatch = (
    location: string,
    init: Readonly<{ method: string; body: Option.Option<string>; headers: Headers }>
  ): Sent =>
    native(() =>
      runtime.dispatchFetch(new URL(location, api).href, {
        redirect: "manual",
        method: init.method,
        body: Option.getOrUndefined(init.body),
        headers: { ...defaults, ...init.headers },
      })
    );

  return {
    runtime,
    post: (path, body, headers = {}) =>
      dispatch(path, { method: "POST", body: Option.some(JSON.stringify(body)), headers }),
    browser: (path, body, headers = {}) =>
      dispatch(path, {
        method: "POST",
        body: Option.some(JSON.stringify(body)),
        headers: { origin: browserOrigin, ...headers },
      }),
    form: (form, headers = {}) =>
      dispatch("/providers/apple/callback", {
        method: "POST",
        body: Option.some(form),
        headers: {
          origin: appleOrigin,
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        },
      }),
    get: (location, headers = {}) =>
      dispatch(location, { method: "GET", body: Option.none(), headers }),
  };
};

const JsonText = Schema.fromJsonString(Schema.Unknown);

export const outcome = Effect.fn(function* (response: Reply) {
  const text = yield* native(() => response.text());

  if (text === "") return [response.status, null] as const;

  return [response.status, yield* Schema.decodeEffect(JsonText)(text).pipe(Effect.orDie)];
});

export const json = Effect.fn(function* (response: Reply) {
  return (yield* outcome(response))[1];
});

const Created = Schema.Struct({
  status: Schema.Literal("created"),
  backupRecoveryCode: BackupRecoveryCode,
});

export const completion = Effect.fn(function* (response: Reply) {
  const [status, body] = yield* outcome(response);

  return [status, Schema.is(Created)(body) ? "created" : body] as const;
});

export const field = Effect.fn(function* (response: Reply, name: string) {
  const decoded = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(
    yield* json(response)
  );

  return yield* Schema.decodeUnknownEffect(Schema.String)(decoded[name]);
});

export const storageRows = (
  runtime: Miniflare,
  owner: Readonly<{ type: "Directory" | "UserStore"; name: string }>,
  ...query: [string, ...ReadonlyArray<SqlStorageValue>]
): Effect.Effect<ReadonlyArray<unknown>> =>
  native(() =>
    runtime
      .unsafeGetDurableObjectStorage("core", owner.type, { name: owner.name })
      .then((storage) => storage.exec(...query))
  );

export const directoryRows = (
  runtime: Miniflare,
  ...query: [string, ...ReadonlyArray<SqlStorageValue>]
): Effect.Effect<ReadonlyArray<unknown>> =>
  storageRows(runtime, { type: "Directory", name: "directory-v1" }, ...query);

export const challengeOf = (verifier: string): Effect.Effect<string> =>
  native(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).pipe(
    Effect.map((digest) => Base64Url.encode(new Uint8Array(digest)))
  );

const Pairing = Schema.Struct({
  pairingId: Schema.String,
  privateVerifier: Schema.String,
  publicCode: Schema.String,
});

export type Proof = Readonly<{ pairingId: string; privateVerifier: string }>;

export const proofOf = ({ pairingId, privateVerifier }: Proof): Proof => ({
  pairingId,
  privateVerifier,
});

export type Carrier = "web" | "app";

export const pairing = Effect.fn(function* (at: Client, carrier: Carrier) {
  const started =
    carrier === "web"
      ? yield* at.browser("/web/pairings", {})
      : yield* at.post("/app/pairings", null);

  return yield* Schema.decodeUnknownEffect(Pairing)(yield* json(started));
});

export const signup = { intent: "signup", consentRevision: webSignupDisclosure().revision };

export const login = { intent: "login" };

type Intent = typeof signup | typeof login;

export const redeem = Effect.fn(function* (at: Client, carrier: Carrier, value: Proof) {
  return carrier === "web"
    ? yield* at.browser("/web/pairings/redeem", proofOf(value))
    : yield* at.post("/app/pairings/redeem", proofOf(value));
});

type AppleIdentity = Readonly<{ nonce: string; subject: string; scenario: string }>;

export const appleToken = Effect.fn(function* (at: Client, identity: AppleIdentity) {
  const { FIXTURE_PROVIDER } = yield* native(() =>
    at.runtime.getBindings<{ FIXTURE_PROVIDER: Pick<Fetcher, "fetch"> }>("core")
  );

  const minted = yield* native(() =>
    FIXTURE_PROVIDER.fetch(appleIdentityTokenUrl, {
      method: "POST",
      body: JSON.stringify({ audience: appleAppAudience, ...identity }),
    })
  );

  return yield* native(() => minted.text());
});

export const startNativeApple = Effect.fn(function* (
  at: Client,
  value: Proof,
  intent: Intent = signup
) {
  return yield* field(
    yield* at.post("/app/providers/apple/start", { ...proofOf(value), ...intent }),
    "nonce"
  );
});

export const completeNativeApple = Effect.fn(function* (
  at: Client,
  { value, token }: Readonly<{ value: Proof; token: string }>,
  headers: Headers = {}
) {
  return yield* at.post(
    "/app/providers/apple/complete",
    { ...proofOf(value), identityToken: token },
    headers
  );
});

export const nativeApple = Effect.fn(function* (
  at: Client,
  { subject, scenario }: Omit<AppleIdentity, "nonce">,
  intent: Intent = signup
) {
  const value = yield* pairing(at, "app");
  const nonce = yield* startNativeApple(at, value, intent);
  const token = yield* appleToken(at, { nonce, subject, scenario });

  return { value, nonce, token, completed: yield* completeNativeApple(at, { value, token }) };
});

type AppleClaims = Headers & Readonly<{ subject: string }>;

const appleCode = (authorization: URL, overrides: AppleClaims): string =>
  JSON.stringify({
    nonce: authorization.searchParams.get("nonce"),
    audience: "test-browser-client",
    scenario: "valid",
    challenge: authorization.searchParams.get("code_challenge"),
    redirectUri: "https://api.fidyapp.com/providers/apple/callback",
    ...overrides,
  });

export const startWebApple = Effect.fn(function* (at: Client, intent: Intent = signup) {
  const value = yield* pairing(at, "web");
  const started = yield* at.browser("/web/providers/apple/start", { ...proofOf(value), ...intent });
  const setCookie = started.headers.get("set-cookie") ?? "";
  const authorization = new URL(yield* field(started, "authorizationUrl"));

  return {
    value,
    authorization,
    setCookie,
    cookie: setCookie.split(";")[0] ?? "",
    state: authorization.searchParams.get("state") ?? "",
    code: (claims: AppleClaims): string => appleCode(authorization, claims),
  };
});

type WebApple = Effect.Success<ReturnType<typeof startWebApple>>;

export const followForm = Effect.fn(function* (at: Client, form: string, cookie: string) {
  const posted = yield* at.form(form);

  return yield* at.get(posted.headers.get("location") ?? "", { cookie });
});

export const appleReturn = Effect.fn(function* (at: Client, web: WebApple, code: string) {
  return yield* followForm(
    at,
    new URLSearchParams({ state: web.state, code }).toString(),
    web.cookie
  );
});

export const webApple = Effect.fn(function* (at: Client, subject: string, intent: Intent = signup) {
  const web = yield* startWebApple(at, intent);
  const returned = yield* appleReturn(at, web, web.code({ subject }));
  const completed = yield* at.browser("/web/providers/apple/complete", proofOf(web.value));

  return { ...web, returned, completed };
});

export const startSheet = Effect.fn(function* (
  at: Client,
  provider: SheetProvider,
  intent: Intent = signup
) {
  const value = yield* pairing(at, "app");

  const started = yield* at.post(`/app/providers/${provider}/start`, {
    ...proofOf(value),
    ...intent,
  });

  return { value, started, ticket: yield* field(started, "ticket") };
});

export const authorizeSheet = Effect.fn(function* (
  at: Client,
  provider: SheetProvider,
  ticket: string
) {
  return yield* at.get(`/app/providers/${provider}/authorize?ticket=${ticket}`);
});

type Authorized = Readonly<{ authorization: URL; cookie: string }>;

export const authorized = (reply: Reply): Authorized => ({
  authorization: new URL(reply.headers.get("location") ?? ""),
  cookie: (reply.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
});

export const providerCallback = Effect.fn(function* (
  at: Client,
  provider: SheetProvider,
  { authorization, subject, cookie }: Authorized & Readonly<{ subject: string }>
) {
  const callback = new URL(`/providers/${provider}/callback`, api);
  callback.search = new URLSearchParams({
    state: authorization.searchParams.get("state") ?? "",
    code: `${authorization.searchParams.get("nonce")}.${subject}.valid`,
  }).toString();

  return yield* at.get(callback.href, { cookie });
});

export const authorizedSheet = Effect.fn(function* (
  at: Client,
  provider: SheetProvider,
  intent: Intent = signup
) {
  const sheet = yield* startSheet(at, provider, intent);
  const reply = yield* authorizeSheet(at, provider, sheet.ticket);

  return {
    ...sheet,
    reply,
    ...authorized(reply),
    setCookie: reply.headers.get("set-cookie") ?? "",
  };
});

export const returnedSheet = Effect.fn(function* (
  at: Client,
  { provider, subject }: Readonly<{ provider: SheetProvider; subject: string }>,
  intent: Intent = signup
) {
  const sheet = yield* authorizedSheet(at, provider, intent);
  const returned = yield* providerCallback(at, provider, { ...sheet, subject });
  const location = new URL(returned.headers.get("location") ?? "");

  return { ...sheet, returned, returnProof: location.searchParams.get("proof") ?? "" };
});

type SheetCompletion = Proof | (Proof & Readonly<{ returnProof: string }>);

export const completeSheet = Effect.fn(function* (
  at: Client,
  provider: SheetProvider,
  body: SheetCompletion
) {
  return yield* at.post(`/app/providers/${provider}/complete`, body);
});
