import { Clock, Effect, Predicate, Redacted, Schema } from "effect";
import { Hex } from "effect/encoding";
import type { Miniflare } from "miniflare";
import {
  makeSharedNativeTransactionJourney,
  receivedStatus,
} from "~/test-support/financial-user-store.test-fixture";
import { inProcessUserPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { newId, newSecret, secretDigest } from "~/secret-material/secret-material";
import { oauthIssuer, oauthPaths, oauthResource } from "./declarations";
import { tokenPair } from "~/test-support/native-grant.test-fixture";

const lifetimeMs = 600_000;

const modern = "2026-07-28";

const source = { "cf-connecting-ip": "192.0.2.75" };

type Reply = Awaited<ReturnType<Miniflare["dispatchFetch"]>>;

export type OAuthJourney = Pick<
  Effect.Success<ReturnType<typeof makeSharedNativeTransactionJourney>>,
  "directory" | "exec" | "runtime"
>;

const scopesJson = (scopes: ReadonlyArray<string>): string => JSON.stringify(scopes);

const issue = Effect.fn(function* (
  db: OAuthJourney,
  grant: Readonly<{ user: string; connection: string; scopes: string; now: number }>,
  kind: "access" | "refresh"
) {
  const secret = yield* newSecret;
  const digest = yield* secretDigest({ purpose: "oauth-" + kind, value: secret });
  const id = newId();
  const { user, connection, scopes, now } = grant;
  yield* native(() =>
    db.exec(
      "INSERT INTO oauth_credentials(kind,id,user_id,connection_id,digest,issued_at_ms,expires_at_ms,scopes_json) VALUES(?,?,?,?,?,?,?,?)",
      kind,
      id,
      user,
      connection,
      digest,
      now,
      now + lifetimeMs,
      scopes
    )
  );
  yield* native(() =>
    db.directory.exec(
      "INSERT INTO oauth_routes(kind,digest,user_id,connection_id,record_id,operation,expires_at_ms) VALUES(?,?,?,?,?,'fixture',?)",
      kind,
      Hex.encode(digest),
      user,
      connection,
      id,
      now + lifetimeMs
    )
  );

  return Redacted.value(secret);
});

type TokenFields = Readonly<Record<string, string>>;

const refreshed = Effect.fn(function* (
  runtime: Miniflare,
  client: string,
  [token, fields]: [string, TokenFields]
) {
  const reply = yield* native(() =>
    runtime.dispatchFetch(oauthIssuer + oauthPaths.token, {
      method: "POST",
      headers: { ...source, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: token,
        client_id: client,
        resource: oauthResource,
        ...fields,
      }).toString(),
    })
  );

  return { status: reply.status, text: yield* native(() => reply.text()) };
});

export const issuedPair = Schema.decodeEffect(Schema.fromJsonString(tokenPair));

export const connect = Effect.fn(function* (
  db: OAuthJourney,
  user: string,
  scopes: ReadonlyArray<string>
) {
  const connection = newId();
  const client = newId();
  const now = yield* Clock.currentTimeMillis;
  const grant = { user, connection, scopes: scopesJson(scopes), now };
  yield* native(() =>
    db.exec(
      "INSERT INTO oauth_connections(id,request_id,user_id,client_id,claimed_client_name,redirect_uri,resource,scopes_json,approved_at_ms,expires_at_ms,refresh_allowed) VALUES(?1,?1,?2,?3,'Public client','https://client.example/callback',?4,?5,?6,?7,1)",
      connection,
      user,
      client,
      oauthResource,
      grant.scopes,
      now,
      now + lifetimeMs
    )
  );
  yield* native(() =>
    db.exec(
      "INSERT INTO consent_history(user_id,record_type,connection_id,occurred_at_ms) VALUES(?,'oauth_grant',?,?)",
      user,
      connection,
      now
    )
  );

  return {
    connection,
    access: yield* issue(db, grant, "access"),
    refreshToken: yield* issue(db, grant, "refresh"),
    refresh: (token: string, fields: TokenFields = {}): ReturnType<typeof refreshed> =>
      refreshed(db.runtime, client, [token, fields]),
  };
});

export type JsonFields = Readonly<Record<string, Schema.Json>>;

type Message = Readonly<{
  method: string;
  headers: Readonly<Record<string, string>>;
  params: JsonFields;
  meta: Readonly<Record<string, string>>;
}>;

const plain = (method: string, params: JsonFields = {}): Message => ({
  method,
  headers: {},
  params,
  meta: {},
});

export const listTools = plain("tools/list");

export const tool = (
  ...[name, input = {}, retryKey = ""]: [name: string, input?: Schema.Json, retryKey?: string]
): Message => ({
  method: "tools/call",
  headers: { "mcp-name": name },
  params: { name, arguments: input },
  meta: retryKey === "" ? {} : { "co.fidy/retryKey": retryKey },
});

const requestingWith =
  (capabilities: JsonFields) =>
  (runtime: Miniflare) =>
  (bearer: string, { method, headers, params, meta }: Message): Effect.Effect<Reply> =>
    native(() =>
      runtime.dispatchFetch(oauthResource, {
        method: "POST",
        headers: {
          ...source,
          ...headers,
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": modern,
          "mcp-method": method,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              ...meta,
              "io.modelcontextprotocol/protocolVersion": modern,
              "io.modelcontextprotocol/clientCapabilities": capabilities,
            },
          },
        }),
      })
    );

export const requesting = requestingWith({ elicitation: { form: {} } });

const requestingUnconfirmed = requestingWith({});

type Request = ReturnType<typeof requesting>;

const Result = Schema.Struct({ result: Schema.Record(Schema.String, Schema.Unknown) });

const Review = Schema.Struct({
  requestState: Schema.String,
  inputRequests: Schema.Struct({
    review: Schema.Struct({ params: Schema.Struct({ message: Schema.String }) }),
  }),
});

const accepted = { action: "accept", content: { confirm: true } };

const resultOf = Effect.fn(function* (sent: ReturnType<Request>) {
  const reply = yield* sent;

  return (yield* Schema.decodeUnknownEffect(Result)(yield* native(() => reply.json()))).result;
});

const reviewOf = Effect.fn(function* (sent: ReturnType<Request>) {
  const review = yield* Schema.decodeUnknownEffect(Review)(yield* resultOf(sent));

  return { reference: review.requestState, message: review.inputRequests.review.params.message };
});

const subscriptionOf = Effect.fn(function* (sent: ReturnType<Request>) {
  const { body, status } = yield* sent;
  const reader = body?.getReader();

  const next = (): Promise<string> =>
    reader === undefined
      ? Promise.resolve("")
      : reader.read().then((chunk) => {
          const bytes: unknown = chunk.value;

          return Predicate.isUint8Array(bytes) ? new TextDecoder().decode(bytes) : "";
        });

  const drained = (): Promise<void> => next().then((text) => (text === "" ? undefined : drained()));

  return { status, first: yield* native(next), closed: native(drained) };
});

const listen = plain("subscriptions/listen", { notifications: { toolsListChanged: true } });

export const connected = Effect.fn(function* (
  db: OAuthJourney,
  user: string,
  scopes: ReadonlyArray<string>
) {
  yield* native(() => db.directory.exec("DELETE FROM bootstrap_admissions"));
  yield* native(() =>
    db.exec(
      "INSERT INTO consent_history(user_id,record_type,occurred_at_ms) VALUES(?,'processing_grant',1)",
      user
    )
  );
  const connection = yield* connect(db, user, scopes);
  const request = requesting(db.runtime);
  const { access } = connection;

  return {
    ...connection,
    request,
    call: (message: Message, bearer = access): ReturnType<typeof resultOf> =>
      resultOf(request(bearer, message)),
    callWithoutConfirmation: (message: Message): ReturnType<typeof resultOf> =>
      resultOf(requestingUnconfirmed(db.runtime)(access, message)),
    ask: (message: Message): ReturnType<typeof reviewOf> => reviewOf(request(access, message)),
    answer: (
      { params, ...message }: Message,
      requestState: string,
      review: Schema.Json = accepted
    ): ReturnType<typeof resultOf> =>
      resultOf(
        request(access, {
          ...message,
          params: { ...params, requestState, inputResponses: { review } },
        })
      ),
    listen: subscriptionOf(request(access, listen)),
    statusFor: (bearer: string): ReturnType<typeof receivedStatus> =>
      receivedStatus(request(bearer, listTools)),
  };
});

export const connectedJourney = Effect.fn(function* (
  scopes: ReadonlyArray<string>,
  platform: typeof inProcessUserPlatform = inProcessUserPlatform
) {
  const db = yield* makeSharedNativeTransactionJourney(platform);
  const [holder, stranger] = db.subjects;

  return { ...(yield* connected(db, holder.user, scopes)), ...db, holder, stranger };
});
