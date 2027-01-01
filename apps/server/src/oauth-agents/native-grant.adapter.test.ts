import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { closeSharedNativeRuntimes } from "~/test-support/financial-user-store.test-fixture";
import { inProcessPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  connect,
  connectedJourney,
  issuedPair,
  listTools,
  requesting,
} from "./connection.test-fixture";
import { discoveryCases } from "./discovery.test-fixture";
import { nativeGrantWithScopes } from "~/test-support/native-grant.test-fixture";

afterAll(closeSharedNativeRuntimes);

const api = "https://api.fidyapp.com";

const resourceDocument = "/.well-known/oauth-protected-resource/mcp";

const decodeToolNames = Schema.decodeUnknownEffect(
  Schema.Struct({
    result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  })
);

const readTools = discoveryCases.find(({ scopes }) => scopes.join() === "read")?.tools.toSorted();

const handshake = Effect.gen(function* () {
  const { runtime } = yield* inProcessPlatform;

  const get = (path: string): ReturnType<typeof runtime.dispatchFetch> =>
    runtime.dispatchFetch(api + path, { headers: { "cf-connecting-ip": "192.0.2.75" } });

  const document = (path: string): Effect.Effect<unknown> =>
    native(() => get(path).then((reply) => reply.json()));

  expect(yield* document(resourceDocument)).toMatchObject({
    resource: api + "/mcp",
    authorization_servers: [api],
    scopes_supported: ["read", "write"],
  });
  expect(yield* document("/.well-known/oauth-authorization-server")).toMatchObject({
    issuer: api,
    authorization_endpoint: api + "/oauth/authorize",
    token_endpoint: api + "/oauth/token",
    registration_endpoint: api + "/oauth/register",
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["read", "write", "dashboard"],
  });
  const refused = yield* native(() => get("/mcp"));
  expect(refused.status).toBe(401);
  expect(refused.headers.get("www-authenticate")).toBe(
    `Bearer resource_metadata="${api}${resourceDocument}", scope="read write"`
  );

  const { credential } = yield* nativeGrantWithScopes(
    ["read"],
    Effect.succeed(() => Effect.succeed(runtime))
  );

  const tools = yield* requesting(runtime)(credential.access_token, listTools);
  expect(tools.status).toBe(200);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "takes an unknown client from discovery through one review to a working token",
    () => handshake
  );

  test.effect("keeps a refresh token through every refused or failed refresh", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["read"]);
      const { access, refreshToken, refresh, statusFor, directory } = db;

      const refusals = yield* Effect.all([
        refresh(access),
        refresh(refreshToken, { client_id: db.stranger.user }),
        refresh(refreshToken, { resource: api }),
        refresh(refreshToken, { scope: "read write" }),
      ]);

      expect(refusals).toEqual(
        refusals.map(() => ({ status: 400, text: '{"error":"invalid_grant"}' }))
      );
      expect(yield* statusFor(refreshToken)).toBe(401);
      yield* native(() =>
        directory.exec(
          "CREATE TRIGGER full BEFORE INSERT ON oauth_routes BEGIN SELECT RAISE(ABORT,'full'); END"
        )
      );
      expect(yield* refresh(refreshToken)).toEqual({
        status: 503,
        text: '{"error":"temporarily_unavailable"}',
      });
      yield* native(() => directory.exec("DROP TRIGGER full"));
      expect((yield* refresh(refreshToken)).status).toBe(200);

      const routeTo = (user: string): Effect.Effect<unknown> =>
        native(() =>
          directory.exec(
            "UPDATE oauth_routes SET user_id=? WHERE kind='access' AND connection_id=?",
            user,
            db.connection
          )
        );

      yield* routeTo(db.stranger.user);
      expect(yield* statusFor(access)).toBe(401);
      yield* routeTo(db.holder.user);
      expect(yield* statusFor(access)).toBe(200);
    })
  );

  test.effect("grants a refresh only the scopes that both it and the Connection keep", () =>
    Effect.gen(function* () {
      const db = yield* connectedJourney(["read", "write"]);

      const narrow = yield* issuedPair(
        (yield* db.refresh(db.refreshToken, { scope: "read" })).text
      );

      const listed = yield* db.request(narrow.access_token, listTools);
      const { result } = yield* decodeToolNames(yield* native(() => listed.json()));
      expect(result.tools.map(({ name }) => name)).toEqual(readTools);
      expect((yield* db.refresh(narrow.refresh_token, { scope: "write" })).status).toBe(400);

      const wide = yield* connect(db, db.holder.user, ["read", "write"]);
      yield* native(() =>
        db.exec("UPDATE oauth_connections SET scopes_json='[\"read\"]' WHERE id=?", wide.connection)
      );
      expect(yield* db.statusFor(wide.access)).toBe(401);
      expect((yield* wide.refresh(wide.refreshToken, { scope: "write" })).status).toBe(400);
      expect((yield* wide.refresh(wide.refreshToken, { scope: "read" })).status).toBe(200);
    })
  );

  test.effect(
    "revokes the whole Connection and its subscription when an expired consumed token comes back",
    () =>
      Effect.gen(function* () {
        const db = yield* connectedJourney(["read"]);
        const mounted = yield* db.listen;
        const newest = yield* issuedPair((yield* db.refresh(db.refreshToken)).text);
        expect(yield* db.statusFor(newest.access_token)).toBe(200);
        yield* native(() =>
          db.exec(
            "UPDATE oauth_credentials SET issued_at_ms=1,expires_at_ms=2 WHERE consumed_at_ms IS NOT NULL"
          )
        );
        expect((yield* db.refresh(db.refreshToken)).status).toBe(400);
        yield* mounted.closed;
        expect(yield* db.statusFor(newest.access_token)).toBe(401);
        expect((yield* db.refresh(newest.refresh_token)).status).toBe(400);
      })
  );
});
