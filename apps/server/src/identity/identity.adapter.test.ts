import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { User, UserPreferences } from "./model.pure";
import { expect } from "vitest";
import { operationCatalog } from "~/api";
import { publishOperationAccess } from "~/canonical-policy/declarations";
import { inProcessPlatform } from "~/test-support/in-process-platform.test-fixture";
import { signedWebhook } from "~/test-support/signed-whatsapp.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { appFixtureUsers, prepareFixtureUser } from "~/web-session/app-login.test-fixture";
import { browserSessionAs, sendAs } from "~/web-session/browser-session.test-fixture";

const { alice, bob } = appFixtureUsers;

const lima = { locale: "es-CO", timeZone: "America/Lima" };

const ReadUser = Schema.Struct({
  id: Schema.String,
  locale: Schema.String,
  timeZone: Schema.String,
});

const UserAnswer = Schema.fromJsonString(Schema.Struct({ data: ReadUser }));

const BatchAnswer = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      results: Schema.Array(Schema.Struct({ output: Schema.Struct({ data: ReadUser }) })),
    }),
  })
);

const preferencesCall = {
  callId: "70000000-0000-4000-8000-000000000001",
  operation: "identity.updateUserPreferences",
  input: { payload: lima },
};

const failingCall = {
  callId: "70000000-0000-4000-8000-000000000002",
  operation: "transactions.deleteTransaction",
  input: { params: { id: "70000000-0000-4000-8000-000000000099" } },
};

const preferencesSetup = Effect.gen(function* () {
  const { runtime, objects } = yield* inProcessPlatform;
  yield* prepareFixtureUser(runtime, alice);
  const { headers } = yield* browserSessionAs(runtime, alice);

  const call = Effect.fn(function* (path: string, method: string, body?: unknown) {
    return yield* sendAs(runtime, path, { method, body, headers });
  });

  const read = Effect.flatMap(call("/user", "GET"), ({ body }) =>
    Schema.decodeEffect(UserAnswer)(body)
  );

  return { runtime, objects, call, read };
});

const profile = Schema.fromJsonString(Schema.Struct({ data: Schema.toCodecJson(User) }));

it("ID-01 ID-02 scopes every assembled Identity operation to its User", () => {
  const inventory = operationCatalog.operations
    .filter(({ id }) => id.startsWith("identity."))
    .map(({ id, method, route, policy }) => ({
      id,
      method,
      route,
      access: publishOperationAccess(policy.access),
    }))
    .toSorted((left, right) => left.id.localeCompare(right.id));

  expect(inventory).toStrictEqual([
    {
      id: "identity.getCurrentUser",
      method: "GET",
      route: "/user",
      access: {
        type: "user-owned-agent-scoped",
        scope: { evaluation: "operation", capability: "read" },
      },
    },
    {
      id: "identity.updateUserPreferences",
      method: "PATCH",
      route: "/user/preferences",
      access: {
        type: "user-owned-agent-scoped",
        scope: { evaluation: "operation", capability: "write" },
      },
    },
  ]);
});

it.live("ID-01 ID-02 ID-07 keeps two current Users and their preferences independent", () =>
  Effect.gen(function* () {
    const { runtime, call } = yield* preferencesSetup;
    yield* prepareFixtureUser(runtime, bob);
    const { headers } = yield* browserSessionAs(runtime, bob);

    const second = Effect.fnUntraced(function* (path: string, method: string, body?: unknown) {
      return yield* sendAs(runtime, path, { method, body, headers });
    });

    const get = Effect.fnUntraced(function* (request: typeof call) {
      const reply = yield* request("/user", "GET");
      expect(reply.status).toBe(200);

      return (yield* Schema.decodeEffect(profile)(reply.body)).data;
    });

    const first = yield* get(call);
    const other = yield* get(second);
    expect(first).toMatchObject({
      id: alice.userId,
      serviceMarket: "CO",
      timeZone: "America/Bogota",
    });
    expect(other).toMatchObject({
      id: bob.userId,
      serviceMarket: "CO",
      timeZone: "America/Bogota",
    });
    const fixture = Schema.decodeUnknownEffect(UserPreferences);
    const west = yield* fixture(lima);
    const east = yield* fixture({ locale: "es-CO", timeZone: "Asia/Tokyo" });

    const update = Effect.fnUntraced(function* (
      request: typeof call,
      preferences: UserPreferences
    ) {
      const changed = yield* request("/user/preferences", "PATCH", preferences);
      expect(changed.status).toBe(200);

      return (yield* Schema.decodeEffect(profile)(changed.body)).data;
    });

    const mine = { ...first, ...west };
    const theirs = { ...other, ...east };
    expect(yield* update(call, west)).toStrictEqual(mine);
    expect(yield* get(second)).toStrictEqual(other);
    expect(yield* update(second, east)).toStrictEqual(theirs);
    expect(yield* get(call)).toStrictEqual(mine);

    const invalid = yield* call("/user/preferences", "PATCH", {
      locale: "es-CO",
      timeZone: "Unknown/Invalid",
    });

    expect(invalid.status).toBe(400);
    expect(yield* get(call)).toStrictEqual(mine);
    expect(yield* get(second)).toStrictEqual(theirs);

    const failed = yield* second("/operations/atomic-batch", "POST", {
      calls: [preferencesCall, failingCall],
    });

    expect(failed.status).toBe(400);
    expect(yield* get(second)).toStrictEqual(theirs);
    expect(yield* get(call)).toStrictEqual(mine);
  })
);

it.live("reads the User of a PAT with the read scope", () =>
  Effect.gen(function* () {
    const { runtime, objects } = yield* preferencesSetup;
    const pat = "70000000-0000-4000-8000-0000000000aa";
    const shortId = "p".repeat(8);
    const token = `fin_${shortId}_${"q".repeat(43)}`;
    const now = yield* Clock.currentTimeMillis;

    const digest = yield* native(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
    );

    objects.UserStore.getByName(alice.userId).storage.sql.exec(
      "INSERT INTO pats(id,user_id,short_id,bearer_digest,recipient_label,scopes_json,lifetime_days,created_at_ms,issued_at_ms,expires_at_ms,request_id) VALUES(?,?,?,?,'agent','[\"read\"]',7,?,?,?,?)",
      pat,
      alice.userId,
      shortId,
      digest,
      now,
      now,
      now + 600_000,
      pat
    );
    objects.Directory.getByName("directory-v1").storage.sql.exec(
      "INSERT INTO pat_routes VALUES (?,?,?,'route-pat',?)",
      shortId,
      alice.userId,
      pat,
      now + 600_000
    );
    const read = yield* sendAs(runtime, "/user", { headers: { authorization: `Bearer ${token}` } });
    expect(read.status).toBe(200);
    expect((yield* Schema.decodeEffect(UserAnswer)(read.body)).data).toMatchObject({
      id: alice.userId,
      timeZone: "America/Bogota",
    });
  })
);

it.live("changes the locale and time zone of the browser session's User", () =>
  Effect.gen(function* () {
    const { call, read } = yield* preferencesSetup;
    const changed = yield* call("/user/preferences", "PATCH", lima);
    expect(changed.status).toBe(200);
    expect((yield* Schema.decodeEffect(UserAnswer)(changed.body)).data).toEqual({
      id: alice.userId,
      ...lima,
    });
    expect((yield* read).data.timeZone).toBe("America/Lima");
  })
);

it.live("leaves the preferences unchanged when a sibling in the atomic batch fails", () =>
  Effect.gen(function* () {
    const { call, read } = yield* preferencesSetup;

    const failed = yield* call("/operations/atomic-batch", "POST", {
      calls: [preferencesCall, failingCall],
    });

    expect(failed.status).toBe(400);
    expect((yield* read).data.timeZone).toBe("America/Bogota");
  })
);

it.live("returns the updated User from a successful atomic batch", () =>
  Effect.gen(function* () {
    const { call, read } = yield* preferencesSetup;
    const done = yield* call("/operations/atomic-batch", "POST", { calls: [preferencesCall] });
    expect(done.status).toBe(200);
    expect((yield* Schema.decodeEffect(BatchAnswer)(done.body)).data.results).toEqual([
      { output: { data: { id: alice.userId, ...lima } } },
    ]);
    expect((yield* read).data.timeZone).toBe("America/Lima");
  })
);

const next = "CO.Replacement";

const later = "24000000-0000-4000-8000-000000000777";

const changeSetup = Effect.gen(function* () {
  const { runtime, objects } = yield* inProcessPlatform;
  yield* prepareFixtureUser(runtime, alice);
  yield* prepareFixtureUser(runtime, bob);
  const directory = objects.Directory.getByName("directory-v1").storage.sql;
  const owner = objects.UserStore.getByName(alice.userId).storage.sql;
  const now = yield* Clock.currentTimeMillis;

  const change = Effect.fn(function* (replacement: string, secret: string) {
    const message = {
      id: "wamid.change",
      timestamp: String(Math.floor(now / 1000)),
      type: "system",
      system: {
        body: `User A changed from ${alice.caller} to ${replacement}`,
        user_id: replacement,
        type: "user_changed_user_id",
      },
    };

    const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ value: { messages: [message] } }] }],
    });

    const response = yield* signedWebhook(runtime, new TextEncoder().encode(body), secret);
    yield* native(() => response.arrayBuffer());

    return response.status;
  });

  const bsuid = Effect.suspend(() =>
    Schema.decodeUnknownEffect(Schema.Struct({ b: Schema.String }))(
      owner.exec("SELECT whatsapp_bsuid AS b FROM users").one()
    )
  ).pipe(Effect.map(({ b }) => b));

  const routes = (): ReadonlyArray<Record<string, SqlStorageValue>> =>
    directory
      .exec("SELECT bsuid,user_id FROM whatsapp_routes WHERE bsuid<>? ORDER BY bsuid", bob.caller)
      .toArray();

  return { directory, owner, change, bsuid, routes };
});

it.live("refuses a WhatsApp identity change with a wrong webhook secret", () =>
  Effect.gen(function* () {
    const { change, bsuid } = yield* changeSetup;
    expect(yield* change(next, "wrong-secret")).toBe(401);
    expect(yield* bsuid).toBe(alice.caller);
  })
);

it.live("refuses a WhatsApp identity change to a BSUID that another User owns", () =>
  Effect.gen(function* () {
    const { change, bsuid, routes } = yield* changeSetup;
    expect(yield* change(bob.caller, "test-kapso-secret")).toBe(409);
    expect(yield* bsuid).toBe(alice.caller);
    expect(routes()).toEqual([{ bsuid: alice.caller, user_id: alice.userId }]);
  })
);

const prior = { bsuid: alice.caller, user_id: alice.userId };

const replaced = { bsuid: next, user_id: alice.userId };

const claimed = { bsuid: alice.caller, user_id: later };

it.live.each([
  {
    lost: "the UserStore switch",
    store: "owner",
    trigger: "BEFORE UPDATE ON users",
    loss: "ABORT,'lost'",
    switched: alice.caller,
    laterClaim: false,
    remaining: [replaced],
  },
  {
    lost: "the Directory release, without an error,",
    store: "directory",
    trigger: "BEFORE DELETE ON whatsapp_routes",
    loss: "IGNORE",
    switched: next,
    laterClaim: false,
    remaining: [replaced],
  },
  {
    lost: "the Directory release of a route a later User claims",
    store: "directory",
    trigger: "BEFORE DELETE ON whatsapp_routes",
    loss: "ABORT,'lost'",
    switched: next,
    laterClaim: true,
    remaining: [claimed, replaced],
  },
] as const)(
  "answers 503 when $lost is lost and finishes the WhatsApp identity change on retry",
  ({ store, trigger, loss, switched, laterClaim, remaining }) =>
    Effect.gen(function* () {
      const setup = yield* changeSetup;
      const { change, bsuid, routes, directory, owner } = setup;
      owner.exec("UPDATE users SET whatsapp_phone='+573001234567'");
      setup[store].exec(`CREATE TRIGGER lost ${trigger} BEGIN SELECT RAISE(${loss}); END`);
      expect(yield* change(next, "test-kapso-secret")).toBe(503);
      expect(yield* bsuid).toBe(switched);
      expect(routes()).toEqual([prior, replaced]);
      setup[store].exec("DROP TRIGGER lost");
      directory.exec(
        "UPDATE whatsapp_routes SET user_id=?,attempt_id='later' WHERE bsuid=? AND ?",
        later,
        alice.caller,
        Number(laterClaim)
      );
      expect(yield* change(next, "test-kapso-secret")).toBe(200);
      expect(yield* change(next, "test-kapso-secret")).toBe(200);
      expect(yield* bsuid).toBe(next);
      expect(owner.exec("SELECT whatsapp_phone AS phone FROM users").one()).toEqual({
        phone: null,
      });
      expect(routes()).toEqual(remaining);
    })
);
