import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect } from "effect";
import { expect } from "vitest";
import { inProcessPlatform } from "~/test-support/in-process-platform.test-fixture";
import { directoryName } from "~/directory/directory-contract";
import { native } from "~/test-support/user-store.test-fixture";

const refused = { status: 400, body: { error: "invalid_grant" } };

const limited = { status: 429, body: { error: "slow_down" } };

const directory = Effect.gen(function* () {
  const { runtime, objects } = yield* inProcessPlatform;

  const call = (
    path: string,
    init: { method: "GET" } | { method: "POST"; body: string } = { method: "GET" },
    { address = "192.0.2.1", type = "application/x-www-form-urlencoded" } = {}
  ): Effect.Effect<Readonly<{ status: number; body: unknown }>> =>
    native(() =>
      runtime
        .dispatchFetch("https://api.fidyapp.com/oauth/" + path, {
          headers: { "cf-connecting-ip": address, "content-type": type },
          ...init,
        })
        .then((reply) => reply.json().then((json) => ({ status: reply.status, body: json })))
    );

  expect(yield* call("token", { method: "POST", body: "" })).toEqual(refused);
  const { sql } = objects.Directory.getByName(directoryName).storage;

  return {
    call,
    token: (address = "192.0.2.1"): ReturnType<typeof call> =>
      call("token", { method: "POST", body: "grant_type=refresh_token" }, { address }),
    exec: (...query: Parameters<typeof sql.exec>): ReadonlyArray<object> =>
      sql.exec(...query).toArray(),
    now: yield* Clock.currentTimeMillis,
  };
});

const upTo =
  "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO ";

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("admits 300 anonymous and, separately, 300 credentialed requests a minute", () =>
    Effect.gen(function* () {
      const { call, token, exec, now } = yield* directory;

      const fill = (flow: string, limit: number): ReadonlyArray<object> =>
        exec(
          upTo + "bootstrap_admissions(scope,expires_at_ms) SELECT ?,? FROM n",
          limit,
          "oauth/global/" + flow,
          now + 60000
        );

      fill("bootstrap", 299);
      expect((yield* call("authorize")).status).toBe(400);
      expect(yield* call("authorize")).toEqual(limited);
      expect(yield* token()).toEqual(refused);
      fill("credentialed", 297);
      expect(yield* token()).toEqual(refused);
      expect(yield* token()).toEqual(limited);
      exec("DELETE FROM bootstrap_admissions");
      expect(yield* token()).toEqual(refused);
    })
  );

  test.effect("refuses a ninth request in flight from one source only", () =>
    Effect.gen(function* () {
      const { token, exec, now } = yield* directory;

      const lease = (id: string): ReadonlyArray<object> =>
        exec(
          "INSERT INTO oauth_leases(id,expires_at_ms,source) SELECT ?||value,?,substr(scope,14) FROM bootstrap_admissions,json_each('[1,2,3,4,5,6,7]') WHERE scope LIKE 'oauth/source/%' LIMIT ?",
          id,
          now + 60000,
          id === "seven" ? 7 : 1
        );

      lease("seven");
      expect(yield* token()).toEqual(refused);
      lease("eighth");
      expect(yield* token()).toEqual(limited);
      expect(yield* token("192.0.2.2")).toEqual(refused);
    })
  );

  test.effect("makes room among 10000 clients only by evicting ones unused for a day", () =>
    Effect.gen(function* () {
      const { call, exec, now } = yield* directory;

      const register = call(
        "register",
        {
          method: "POST",
          body: '{"client_name":"New client","redirect_uris":["https://client.example/callback"]}',
        },
        { type: "application/json" }
      ).pipe(Effect.map(({ status }) => status));

      const day = 86400000;
      const age = "UPDATE oauth_public_clients SET created_at_ms=?,last_used_at_ms=?";
      exec(upTo + "oauth_public_clients SELECT i,'{}',?,? FROM n", 9999, now, now);
      expect(yield* register).toBe(201);
      expect(yield* register).toBe(503);
      exec(age, now - 2 * day, now - 3500000);
      expect(yield* register).toBe(503);
      exec(age, now - day, now - day);
      expect(yield* register).toBe(201);
      expect(exec("SELECT count(*) AS clients FROM oauth_public_clients")).toEqual([
        { clients: 9969 },
      ]);
    })
  );
});
