import { Effect, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { directoryName } from "~/directory/directory-contract";
import { maintenanceName } from "~/maintenance/maintenance-contract";
import { browser } from "~/test-support/browser-bootstrap.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import type { ProviderBrowserProof, SheetProvider } from "./declarations";

type Proof = typeof ProviderBrowserProof.Type;

type Identity = Readonly<{ subject: string; scenario: string }>;

export const identity = (subject: string): Identity => ({ subject, scenario: "valid" });

type Bindings = Array<string | number>;

const JsonBody = Schema.fromJsonString(Schema.Unknown);

const Routes = Schema.Array(Schema.Struct({ user_id: Schema.String }));

export const reply = Effect.fn(function* (
  response: Awaited<ReturnType<Miniflare["dispatchFetch"]>>
) {
  const text = yield* native(() => response.text());

  return {
    status: response.status,
    body: text.length === 0 ? null : yield* Effect.orDie(Schema.decodeEffect(JsonBody)(text)),
    cookie: response.headers.get("set-cookie") ?? "",
  };
});

export const directoryRows = Effect.fn(function* (
  runtime: Miniflare,
  query: string,
  ...bindings: Bindings
) {
  const sql = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "Directory", { name: directoryName })
  );

  return yield* native(() => sql.exec(query, ...bindings));
});

export const maintenanceRows = Effect.fn(function* (runtime: Miniflare, query: string) {
  const sql = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "Maintenance", { name: maintenanceName })
  );

  return yield* native(() => sql.exec(query));
});

export const userStoreRows = Effect.fn(function* (runtime: Miniflare, user: string, query: string) {
  const sql = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: user })
  );

  return yield* native(() => sql.exec(query));
});

export const usersOf = Effect.fn(function* (runtime: Miniflare, subject: string) {
  const rows = yield* directoryRows(
    runtime,
    "SELECT user_id FROM provider_routes WHERE subject=?",
    subject
  );

  return (yield* Effect.orDie(Schema.decodeUnknownEffect(Routes)(rows))).map(
    ({ user_id }) => user_id
  );
});

export const post = Effect.fn(function* (runtime: Miniflare, path: string, data: unknown) {
  return yield* reply(yield* browser(runtime).post(path, data));
});

export const providerStep = Effect.fn(function* (
  runtime: Miniflare,
  path: `${SheetProvider}/${"status" | "complete"}`,
  proof: Proof
) {
  return yield* post(runtime, `/web/providers/${path}`, proof);
});

export const providerCallback = Effect.fn(function* (
  runtime: Miniflare,
  provider: SheetProvider,
  { query, cookie }: Readonly<{ query: Readonly<Record<string, string>>; cookie: string }>
) {
  const { api, headers } = browser(runtime);
  const url = new URL(`/providers/${provider}/callback`, api);
  url.search = new URLSearchParams(query).toString();

  return yield* reply(
    yield* native(() =>
      runtime.dispatchFetch(url.href, { headers: { ...headers, cookie }, redirect: "manual" })
    )
  );
});

export const beginProvider = Effect.fn(function* (runtime: Miniflare, provider: SheetProvider) {
  const { proof, authorization, cookie } = yield* browser(runtime).begin(provider);
  const state = authorization.searchParams.get("state") ?? "";
  const nonce = authorization.searchParams.get("nonce") ?? "";

  return { proof, state, nonce, cookie };
});

export const verifyProvider = Effect.fn(function* (
  runtime: Miniflare,
  provider: SheetProvider,
  { subject, scenario }: Identity
) {
  const begun = yield* beginProvider(runtime, provider);
  const code = `${begun.nonce}.${subject}.${scenario}`;

  yield* providerCallback(runtime, provider, {
    query: { state: begun.state, code },
    cookie: begun.cookie,
  });

  return begun;
});

export const signUpWith = Effect.fn(function* (
  runtime: Miniflare,
  provider: SheetProvider,
  identity: Identity
) {
  const verified = yield* verifyProvider(runtime, provider, identity);

  return {
    ...verified,
    completed: yield* providerStep(runtime, `${provider}/complete`, verified.proof),
  };
});

export const redeemPairing = Effect.fn(function* (runtime: Miniflare, proof: Proof) {
  const redeemed = yield* post(runtime, "/web/pairings/redeem", proof);

  return {
    status: redeemed.status,
    session: redeemed.cookie.startsWith("__Host-fidy_session="),
  };
});
