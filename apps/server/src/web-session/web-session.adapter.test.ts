import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Option, Schema } from "effect";
import { expect } from "vitest";
import { categoryIds } from "~/categories/model.pure";
import { whatsappSignupDisclosure } from "~/consent/operations";
import type { ProcessingConsentRenewal } from "~/processing-consent/declarations";
import { browserOrigins } from "~/runtime/runtime-contract";
import { inProcessPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  appBearerAs,
  appFixtureUsers,
  fixtureGrantId,
  linkFixtureProviders,
  prepareFixtureUser,
} from "./app-login.test-fixture";
import { type Call, browserSessionAs, sendAs } from "./browser-session.test-fixture";

const { alice, bob } = appFixtureUsers;

const origin = browserOrigins.production;

const lima = { locale: "es-CO", timeZone: "America/Lima" };

const monthMs = 2_592_000_000;

type Headers = Readonly<Record<string, string>>;

const UserAnswer = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Struct({ id: Schema.String, timeZone: Schema.String }) })
);

const StoredSession = Schema.Struct({
  id: Schema.String,
  idle: Schema.Finite,
  hard: Schema.Finite,
});

const setup = Effect.gen(function* () {
  const { runtime, objects } = yield* inProcessPlatform;
  yield* prepareFixtureUser(runtime, alice);
  yield* prepareFixtureUser(runtime, bob);
  const owner = objects.UserStore.getByName(alice.userId).storage.sql;
  const neighbour = objects.UserStore.getByName(bob.userId).storage.sql;
  const now = yield* Clock.currentTimeMillis;

  const call = Effect.fn(function* (path: string, init: Call) {
    return yield* sendAs(runtime, path, init);
  });

  const status = Effect.fn(function* (path: string, init: Call) {
    return (yield* sendAs(runtime, path, init)).status;
  });

  const session = Effect.fn(function* (user: typeof alice) {
    return yield* browserSessionAs(runtime, user);
  });

  const app = Effect.map(appBearerAs(runtime, alice), (token) => ({
    token,
    headers: { authorization: `Bearer ${token}` },
  }));

  const digestOf = Effect.fn(function* (token: string) {
    return yield* native(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  });

  const age = Effect.fn(function* (token: string, idle: number, hard: number) {
    const created = hard - 7_776_000_000;
    owner.exec(
      "UPDATE web_sessions SET created_at_ms=?,fresh_until_ms=?,idle_expires_at_ms=?,hard_expires_at_ms=? WHERE token_digest=?",
      created,
      created + 600_000,
      idle,
      hard,
      yield* digestOf(token)
    );
  });

  const sessionOf = Effect.fn(function* (token: string) {
    const digest = yield* digestOf(token);

    return yield* Schema.decodeUnknownEffect(StoredSession)(
      owner
        .exec(
          "SELECT id,idle_expires_at_ms AS idle,hard_expires_at_ms AS hard FROM web_sessions WHERE token_digest=?",
          digest
        )
        .one()
    );
  });

  const audits = (): number =>
    Number(
      owner.exec("SELECT count(*) AS n FROM audit_entries WHERE record_type='identity_read'").one()
        .n
    );

  return { runtime, owner, neighbour, now, call, status, session, app, age, sessionOf, audits };
});

const tokenOf = (cookie: string): string => cookie.slice("__Host-fidy_session=".length);

it.live(
  "reads the User only with the binding of the cookie's own session, renewing it up to its hard deadline",
  () =>
    Effect.gen(function* () {
      const { now, call, session, age, sessionOf, audits } = yield* setup;
      const own = yield* session(alice);
      const other = yield* session(alice);
      const foreign = yield* session(bob);
      const token = tokenOf(own.cookie);
      yield* age(token, now + 60_000, now + 120_000);

      const refusals: ReadonlyArray<Headers> = [
        { origin, cookie: own.cookie },
        { origin, cookie: own.cookie, "Fidy-Session-Binding": "not-a-session" },
        { ...own.headers, "Fidy-Session-Binding": other.binding },
        { ...own.headers, cookie: `${own.cookie}; ${own.cookie}` },
        { ...own.headers, cookie: foreign.cookie },
        { ...own.headers, authorization: `Bearer ${token}` },
      ];

      const refused = yield* Effect.forEach(refusals, (headers) => call("/user", { headers }));
      expect(refused.map(({ status }) => status)).toEqual([401, 401, 401, 401, 401, 401]);
      expect(refused.filter(({ body }) => body.includes(alice.userId))).toEqual([]);
      expect((yield* sessionOf(token)).idle).toBe(now + 60_000);
      expect(audits()).toBe(0);
      const read = yield* call("/user", { headers: own.headers });
      expect((yield* Schema.decodeEffect(UserAnswer)(read.body)).data.id).toBe(alice.userId);
      expect(audits()).toBe(1);
      expect(yield* sessionOf(token)).toMatchObject({ idle: now + 120_000, hard: now + 120_000 });
    })
);

it.live.each([
  { deadline: "idle", idle: -1000, hard: monthMs },
  { deadline: "hard", idle: -1000, hard: -1000 },
])("refuses a session past its $deadline deadline", ({ idle, hard }) =>
  Effect.gen(function* () {
    const { now, status, session, age } = yield* setup;
    const own = yield* session(alice);
    yield* age(tokenOf(own.cookie), now + idle, now + hard);
    expect(yield* status("/user", { headers: own.headers })).toBe(401);
  })
);

it.live("answers 503 when a logout is lost and refuses the session once it is stored", () =>
  Effect.gen(function* () {
    const { owner, status, session } = yield* setup;
    const own = yield* session(alice);
    owner.exec(
      "CREATE TRIGGER lost BEFORE UPDATE OF revoked_at_ms ON web_sessions BEGIN SELECT RAISE(ABORT,'lost'); END"
    );
    const logout = { method: "POST", headers: own.headers };
    expect(yield* status("/web/session/logout", logout)).toBe(503);
    expect(yield* status("/user", { headers: own.headers })).toBe(200);
    owner.exec("DROP TRIGGER lost");
    expect(yield* status("/web/session/logout", logout)).toBe(204);
    expect(yield* status("/user", { headers: own.headers })).toBe(401);
  })
);

it.live("refuses a session revoked while it is being renewed without reading the User", () =>
  Effect.gen(function* () {
    const { owner, call, session, audits } = yield* setup;
    const own = yield* session(alice);
    owner.exec(
      "CREATE TRIGGER revoke AFTER UPDATE OF idle_expires_at_ms ON web_sessions BEGIN UPDATE web_sessions SET revoked_at_ms=1 WHERE id=NEW.id; END"
    );
    const read = yield* call("/user", { headers: own.headers });
    expect(read.status).toBe(401);
    expect(read.body).not.toContain(alice.userId);
    expect(audits()).toBe(0);
  })
);

it.live("lets an app bearer read the User and Categories and change preferences", () =>
  Effect.gen(function* () {
    const { call, app } = yield* setup;
    const { headers } = yield* app;
    const user = yield* call("/user", { headers });
    expect((yield* Schema.decodeEffect(UserAnswer)(user.body)).data.id).toBe(alice.userId);
    const categories = yield* call("/categories", { headers });
    expect(categories.status).toBe(200);
    expect(categories.body).toContain(categoryIds.mercado);
    const changed = yield* call("/user/preferences", { method: "PATCH", headers, body: lima });
    expect((yield* Schema.decodeEffect(UserAnswer)(changed.body)).data.timeZone).toBe(
      lima.timeZone
    );
  })
);

it.live("answers a repeated Fidy-Retry-Key with the same Transaction", () =>
  Effect.gen(function* () {
    const { owner, call, app } = yield* setup;
    const { headers } = yield* app;
    const occurredAt = DateTime.formatIso(yield* DateTime.now);

    const record = Effect.fn(function* (key: string) {
      return yield* call("/transactions", {
        method: "POST",
        headers: { ...headers, "Fidy-Retry-Key": key },
        body: {
          money: { amount: "18000", currency: "COP" },
          categoryId: categoryIds.transporte,
          direction: "outflow",
          counterparty: "Cabify",
          occurredAt,
        },
      });
    });

    const transactions = (): number =>
      Number(owner.exec("SELECT count(*) AS n FROM transactions").one().n);

    const first = yield* record("70000000-0000-4000-8000-000000000011");
    const repeated = yield* record("70000000-0000-4000-8000-000000000011");
    expect(first.status).toBe(201);
    expect(repeated).toEqual(first);
    expect(transactions()).toBe(1);
    const another = yield* record("70000000-0000-4000-8000-000000000012");
    expect(another.body).not.toBe(first.body);
    expect(transactions()).toBe(2);
  })
);

type Ending = Effect.Success<typeof setup>;

const endings: ReadonlyArray<
  Readonly<{
    end: string;
    run: (context: Ending, token: string) => Effect.Effect<ReadonlyArray<number | boolean>>;
    answers: ReadonlyArray<number | boolean>;
  }>
> = [
  {
    end: "idle deadline",
    run: (context, token) =>
      Effect.as(context.age(token, context.now - 1000, context.now + monthMs), []),
    answers: [],
  },
  {
    end: "hard deadline",
    run: (context, token) =>
      Effect.as(context.age(token, context.now - 1000, context.now - 1000), []),
    answers: [],
  },
  {
    end: "ErasureRequest",
    run: (context) =>
      Effect.flatMap(context.session(alice), (own) =>
        Effect.map(
          context.status("/web/privacy/erasure", {
            method: "POST",
            headers: own.headers,
            body: { confirm: true },
          }),
          (code) => [code]
        )
      ).pipe(Effect.orDie),
    answers: [202],
  },
  {
    end: "app logout",
    run: (context, token) =>
      Effect.map(
        context.call("/app/session/logout", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        }),
        ({ status, setCookie }) => [status, Option.isNone(setCookie)]
      ),
    answers: [204, true],
  },
];

it.live.each(endings)("refuses an app bearer after its $end", ({ run, answers }) =>
  Effect.gen(function* () {
    const context = yield* setup;
    const { token, headers } = yield* context.app;
    expect(yield* run(context, token)).toEqual(answers);
    expect(yield* context.status("/user", { headers })).toBe(401);
    expect(yield* context.status("/categories", { headers })).toBe(401);
  })
);

it.live(
  "refuses an app bearer's Category reads and preference changes after Consent withdrawal",
  () =>
    Effect.gen(function* () {
      const { owner, now, status, app } = yield* setup;
      const { headers } = yield* app;
      owner.exec(
        "INSERT INTO consent_history(record_type,id,user_id,grant_record_id,occurred_at_ms) VALUES('processing_withdrawal','withdrawal',?,?,?)",
        alice.userId,
        fixtureGrantId,
        now
      );
      expect(yield* status("/categories", { headers })).toBe(401);
      expect(yield* status("/user/preferences", { method: "PATCH", headers, body: lima })).toBe(
        401
      );
    })
);

it.live(
  "refuses logout everywhere without the session binding or the browser Origin and revokes nothing",
  () =>
    Effect.gen(function* () {
      const { status, session, app } = yield* setup;
      const own = yield* session(alice);
      const bearer = yield* app;

      const attempts: ReadonlyArray<Headers> = [
        { origin, cookie: own.cookie },
        { ...own.headers, "Fidy-Session-Binding": "70000000-0000-4000-8000-000000000033" },
        { cookie: own.cookie, "Fidy-Session-Binding": own.binding },
        { ...own.headers, origin: "https://evil.example" },
      ];

      const answers = yield* Effect.forEach(attempts, (headers) =>
        status("/web/session/logout-everywhere", { method: "POST", headers })
      );

      expect(answers).toEqual([401, 401, 403, 403]);
      expect(yield* status("/user", { headers: own.headers })).toBe(200);
      expect(yield* status("/user", { headers: bearer.headers })).toBe(200);
    })
);

it.live("ends every WebSession of the caller and no other User's on logout everywhere", () =>
  Effect.gen(function* () {
    const { call, status, session, app } = yield* setup;
    const own = yield* session(alice);
    const foreign = yield* session(bob);
    const bearer = yield* app;

    const everywhere = yield* call("/web/session/logout-everywhere", {
      method: "POST",
      headers: own.headers,
    });

    expect(everywhere.status).toBe(204);
    expect(Option.getOrElse(everywhere.setCookie, () => "")).toContain("Max-Age=0");
    expect(yield* status("/user", { headers: own.headers })).toBe(401);
    expect(yield* status("/user", { headers: bearer.headers })).toBe(401);
    expect(yield* status("/categories", { headers: bearer.headers })).toBe(401);
    expect(yield* status("/user", { headers: foreign.headers })).toBe(200);
  })
);

const cookieRoutes: ReadonlyArray<Call> = [
  { method: "POST", body: "/web/session/logout-everywhere" },
  { method: "GET", body: "/web/subscription/payment-enrollments/availability" },
  { method: "POST", body: "/web/subscription/payment-enrollments/prepare" },
  { method: "POST", body: "/web/privacy/transactions" },
];

const hostedRoutes = [
  "/web/hosted-turns",
  "/web/hosted-turns/progress",
  "/web/hosted-turns/delivery",
  "/web/hosted-turns/conversations",
  "/web/hosted-turns/conversation",
  "/web/hosted-turns/conversation/forget",
];

it.live("admits an app bearer to the hosted Turns, but never beside a browser's credentials", () =>
  Effect.gen(function* () {
    const { status, session, app, owner } = yield* setup;
    const own = yield* session(alice);
    const { headers } = yield* app;

    const answers = Effect.fn(function* (sent: Headers) {
      return yield* Effect.forEach(hostedRoutes, (path) =>
        status(path, { method: "POST", headers: sent, body: { id: "unknown" } })
      ).pipe(Effect.map((statuses) => [...new Set(statuses)]));
    });

    expect(yield* answers({ ...headers, origin })).toEqual([401]);
    expect(yield* answers({ ...headers, cookie: own.cookie })).toEqual([403]);
    expect(yield* answers({ authorization: `Bearer ${tokenOf(own.cookie)}` })).toEqual([401]);
    expect(yield* answers({})).toEqual([403]);
    expect(yield* answers(headers)).toEqual([400, 200]);
    owner.exec("UPDATE web_sessions SET revoked_at_ms=1");
    expect(yield* answers(headers)).toEqual([401]);
  })
);

it.live("gives an app bearer no authority on cookie-only browser routes", () =>
  Effect.gen(function* () {
    const { call, status, app } = yield* setup;
    const { headers } = yield* app;

    const routeStatuses = Effect.fn(function* (sent: Headers) {
      return yield* Effect.forEach(cookieRoutes, ({ method, body }) =>
        status(String(body), {
          method,
          headers: sent,
          body: method === "GET" ? undefined : { confirm: true },
        })
      );
    });

    expect(yield* routeStatuses(headers)).toEqual([403, 403, 403, 403]);
    expect(yield* routeStatuses({ ...headers, origin })).toEqual([401, 401, 401, 401]);
    const binding = yield* call("/web/session/binding", { headers: { ...headers, origin } });
    expect(binding.body).toBe('{"binding":null}');
    expect(
      yield* status("/web/session/logout", { method: "POST", headers: { ...headers, origin } })
    ).toBe(204);
    expect(yield* status("/user", { headers })).toBe(200);
  })
);

it.live("refuses each WebSession on the carrier it was not issued to", () =>
  Effect.gen(function* () {
    const { status, session, app, sessionOf } = yield* setup;
    const own = yield* session(alice);
    const bearer = yield* app;
    const { id } = yield* sessionOf(bearer.token);

    const appCookie = {
      origin,
      cookie: `__Host-fidy_session=${bearer.token}`,
      "Fidy-Session-Binding": id,
    };

    const browserBearer = { authorization: `Bearer ${tokenOf(own.cookie)}` };
    const preferences = { method: "PATCH", headers: browserBearer, body: lima };
    const logout = { method: "POST", headers: browserBearer };
    expect(yield* status("/user", { headers: appCookie })).toBe(401);
    expect(yield* status("/user", { headers: browserBearer })).toBe(401);
    expect(yield* status("/user/preferences", preferences)).toBe(401);
    expect(yield* status("/app/session/logout", logout)).toBe(401);
    expect(yield* status("/user", { headers: { ...bearer.headers, cookie: own.cookie } })).toBe(
      401
    );
    expect(yield* status("/user", { headers: bearer.headers })).toBe(200);
    expect(yield* status("/user", { headers: own.headers })).toBe(200);
  })
);

it.live("refuses a browser Origin or session cookie on the app login routes", () =>
  Effect.gen(function* () {
    const { status, session } = yield* setup;
    const own = yield* session(alice);

    const answers = yield* Effect.forEach(
      ["/app/pairings", "/app/pairings/redeem", "/app/session/logout"],
      (path) =>
        Effect.all([
          status(path, { method: "POST", headers: { origin } }),
          status(path, { method: "POST", headers: { cookie: own.cookie } }),
        ])
    );

    expect(answers).toEqual([
      [403, 403],
      [403, 403],
      [403, 403],
    ]);
  })
);

const StartedPATPairing = Schema.fromJsonString(
  Schema.Struct({
    pairingId: Schema.String,
    publicCode: Schema.String,
    privateDeviceCode: Schema.String,
  })
);

const BatchRefusal = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.String,
      failedCallIndex: Schema.Finite,
      operation: Schema.String,
    }),
  })
);

it.live("refuses an app bearer the PATPairing operations and the PAT list", () =>
  Effect.gen(function* () {
    const { call, status, app } = yield* setup;
    const { headers } = yield* app;

    const started = yield* call("/pat-pairings", {
      method: "POST",
      body: { recipientLabel: "CLI", scopes: ["read"], lifetimeDays: 7 },
    });

    const pairing = yield* Schema.decodeEffect(StartedPATPairing)(started.body);

    const batch = Effect.fn(function* (operation: string, payload: unknown) {
      const callId = "70000000-0000-4000-8000-000000000021";

      const refused = yield* call("/operations/atomic-batch", {
        method: "POST",
        headers,
        body: { calls: [{ callId, operation, input: { payload } }] },
      });

      return {
        status: refused.status,
        ...(yield* Schema.decodeEffect(BatchRefusal)(refused.body)),
      };
    });

    expect(yield* batch("pats.inspectPATPairing", { publicCode: pairing.publicCode })).toEqual({
      status: 400,
      error: { code: "scope_missing", failedCallIndex: 0, operation: "pats.inspectPATPairing" },
    });
    expect(yield* batch("pats.approvePATPairing", { pairingId: pairing.pairingId })).toEqual({
      status: 400,
      error: { code: "scope_missing", failedCallIndex: 0, operation: "pats.approvePATPairing" },
    });
    expect(yield* status("/pats", { headers })).toBe(403);
    const { pairingId, privateDeviceCode } = pairing;
    const claim = { method: "POST", body: { pairingId, privateDeviceCode } };
    expect(yield* status("/pat-pairings/claim", claim)).toBe(202);
  })
);

const Revoked = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Literal("Revoked"),
    withdrawal: Schema.Struct({ reference: Schema.String }),
  })
);

const withdrawing = { confirm: true, decisionReference: fixtureGrantId };

const renewing = (withdrawalReference: string): typeof ProcessingConsentRenewal.Encoded => ({
  confirm: true,
  withdrawalReference,
  authorizationReference: fixtureGrantId,
  disclosureSha256: whatsappSignupDisclosure().contentSha256,
});

const consentJourney = Effect.gen(function* () {
  const context = yield* setup;
  const { runtime, owner, now, call, status } = context;

  const withdrawAs = Effect.fn(function* (headers: Headers) {
    const answer = yield* call("/web/consent/withdraw", {
      method: "POST",
      headers,
      body: withdrawing,
    });

    return (yield* Schema.decodeEffect(Revoked)(answer.body)).withdrawal.reference;
  });

  const renewAs = Effect.fn(function* (headers: Headers, reference: string) {
    return yield* status("/web/consent/renew", {
      method: "POST",
      headers,
      body: renewing(reference),
    });
  });

  const eraseAs = Effect.fn(function* (headers: Headers) {
    return yield* status("/web/privacy/erasure", {
      method: "POST",
      headers,
      body: { confirm: true },
    });
  });

  const decisions = (): ReadonlyArray<unknown> =>
    owner.exec("SELECT record_type FROM consent_history ORDER BY rowid").toArray();

  const foreignBearer = Effect.map(appBearerAs(runtime, bob), (token) => ({
    authorization: `Bearer ${token}`,
  }));

  const stale = Effect.fn(function* (token: string) {
    yield* context.age(token, now + monthMs, now + monthMs);
  });

  return { ...context, withdrawAs, renewAs, eraseAs, decisions, foreignBearer, stale };
});

it.live("keeps the privacy controls of an app bearer after it withdraws Consent", () =>
  Effect.gen(function* () {
    const { call, status, app, withdrawAs, renewAs, foreignBearer } = yield* consentJourney;
    const { headers } = yield* app;
    const foreign = yield* foreignBearer;
    expect((yield* call("/web/consent", { headers })).body).toContain('"status":"Granted"');
    const reference = yield* withdrawAs(headers);
    const standing = yield* call("/web/consent", { headers });
    expect((yield* Schema.decodeEffect(Revoked)(standing.body)).withdrawal.reference).toBe(
      reference
    );
    expect((yield* call("/web/consent/authorization", { headers })).body).toContain(fixtureGrantId);
    expect(yield* status("/user", { headers })).toBe(401);
    expect(yield* status("/categories", { headers })).toBe(401);
    expect((yield* call("/web/consent", { headers: foreign })).body).toContain(
      '"status":"Granted"'
    );
    expect(yield* status("/categories", { headers: foreign })).toBe(200);
    expect(yield* renewAs(foreign, reference)).toBe(403);
    expect(yield* status("/categories", { headers })).toBe(401);
    expect(yield* renewAs(headers, reference)).toBe(200);
    expect(yield* status("/categories", { headers })).toBe(200);
  })
);

it.live("renews Consent after a new app login when the withdrawing bearer is no longer fresh", () =>
  Effect.gen(function* () {
    const { runtime, call, status, app, withdrawAs, renewAs, stale, decisions } =
      yield* consentJourney;

    const { token, headers } = yield* app;
    yield* stale(token);
    const reference = yield* withdrawAs(headers);
    const withdrawn = decisions();
    expect(yield* renewAs(headers, reference)).toBe(401);
    expect(decisions()).toEqual(withdrawn);
    expect((yield* call("/web/consent", { headers })).status).toBe(200);
    const fresh = { authorization: `Bearer ${yield* appBearerAs(runtime, alice)}` };
    expect(yield* renewAs(fresh, reference)).toBe(200);
    expect(yield* status("/app/session/logout", { method: "POST", headers })).toBe(204);
    expect(yield* status("/web/consent", { headers })).toBe(401);
  })
);

it.live("erases only the User of a fresh app bearer, which then opens nothing", () =>
  Effect.gen(function* () {
    const { runtime, owner, status, app, withdrawAs, eraseAs, foreignBearer, stale } =
      yield* consentJourney;

    const { token, headers } = yield* app;
    const foreign = yield* foreignBearer;
    yield* withdrawAs(headers);
    yield* stale(token);
    expect(yield* eraseAs(headers)).toBe(401);
    expect(yield* status("/web/consent", { headers })).toBe(200);
    expect(owner.exec("SELECT id FROM erasure_requests").toArray()).toEqual([]);
    const fresh = { authorization: `Bearer ${yield* appBearerAs(runtime, alice)}` };
    expect(yield* eraseAs(fresh)).toBe(202);
    expect(yield* status("/web/consent", { headers: fresh })).toBe(401);
    expect(yield* status("/web/user", { headers: fresh })).toBe(401);
    expect(yield* status("/web/user", { headers: foreign })).toBe(200);
    expect(yield* status("/categories", { headers: foreign })).toBe(200);
  })
);

const privacyRoutes: ReadonlyArray<readonly [method: string, path: string, body: unknown]> = [
  ["GET", "/web/consent", undefined],
  ["GET", "/web/consent/authorization", undefined],
  ["GET", "/web/user", undefined],
  ["POST", "/web/consent/withdraw", withdrawing],
  ["POST", "/web/consent/renew", renewing(fixtureGrantId)],
  ["POST", "/web/privacy/erasure", { confirm: true }],
];

const IssuedPAT = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Struct({ bearer: Schema.String }) })
);

it.live("refuses a PAT and every mix of carriers on the privacy controls", () =>
  Effect.gen(function* () {
    const { now, call, status, session, app, owner, decisions } = yield* consentJourney;
    const own = yield* session(alice);
    const { headers } = yield* app;

    const issued = yield* call("/pats", {
      method: "POST",
      headers: own.headers,
      body: {
        requestId: "70000000-0000-4000-8000-000000000041",
        grant: {
          recipientLabel: "CLI",
          scopes: ["read", "write"],
          lifetimeDays: 7,
          reviewExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 604_800_000)),
        },
      },
    });

    const pat = (yield* Schema.decodeEffect(IssuedPAT)(issued.body)).data.bearer;
    const before = decisions();

    const answers = Effect.fn(function* (sent: Headers) {
      owner.exec("DELETE FROM canonical_request_buckets");

      return yield* Effect.forEach(privacyRoutes, ([method, path, body]) =>
        status(path, { method, headers: sent, body })
      ).pipe(Effect.map((statuses) => [...new Set(statuses)]));
    });

    expect(yield* status("/user", { headers: { authorization: `Bearer ${pat}` } })).toBe(200);
    expect(yield* answers({ authorization: `Bearer ${pat}` })).toEqual([401]);
    expect(yield* answers({ authorization: `Bearer ${pat}`, origin })).toEqual([401]);
    expect(yield* answers({ ...headers, origin })).toEqual([401]);
    expect(yield* answers({ ...headers, cookie: own.cookie })).toEqual([403]);
    expect(yield* answers({ ...own.headers, ...headers })).toEqual([403]);
    expect(yield* answers({ authorization: `Bearer ${tokenOf(own.cookie)}` })).toEqual([401]);
    expect(yield* answers({ cookie: own.cookie, "Fidy-Session-Binding": own.binding })).toEqual([
      403,
    ]);
    expect(decisions()).toEqual(before);
    expect(owner.exec("SELECT id FROM erasure_requests").toArray()).toEqual([]);
  })
);

it.live("tells each WebSession its own User and logins before and after Consent withdrawal", () =>
  Effect.gen(function* () {
    const { runtime, owner, neighbour, call, session, app, withdrawAs, foreignBearer } =
      yield* consentJourney;

    yield* linkFixtureProviders(runtime, bob);
    neighbour.exec(
      "UPDATE provider_credentials SET contact_email='bob@example.com' WHERE issuer='https://accounts.google.com'"
    );
    const { headers } = yield* app;
    const own = yield* session(alice);

    const userOf = Effect.fn(function* (sent: Headers) {
      const answer = yield* call("/web/user", { headers: sent });
      expect(answer.status).toBe(200);

      return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(answer.body);
    });

    const [times] = owner
      .exec("SELECT created_at_ms AS created,trial_ends_at_ms AS ends FROM users")
      .toArray();

    const instantOf = (value: unknown): string =>
      DateTime.formatIso(DateTime.makeUnsafe(Number(value)));

    const whatsappOnly = {
      id: alice.userId,
      createdAt: instantOf(times?.["created"]),
      trialEndsAt: instantOf(times?.["ends"]),
      logins: { providers: [], whatsapp: { phoneNumber: "+573001234567" } },
    };

    const reads = (): number =>
      owner.exec("SELECT id FROM audit_entries WHERE record_type='identity_read'").toArray().length;

    const readBefore = reads();
    expect(yield* userOf(headers)).toEqual(whatsappOnly);
    expect(reads()).toBe(readBefore + 1);
    yield* withdrawAs(headers);
    expect(yield* userOf(headers)).toEqual(whatsappOnly);
    expect(yield* userOf(own.headers)).toEqual(whatsappOnly);

    const foreign = yield* foreignBearer;
    const before = yield* userOf(foreign);
    expect(before).toMatchObject({
      id: bob.userId,
      logins: {
        providers: [
          { provider: "apple", contactEmail: null },
          { provider: "google", contactEmail: "bob@example.com" },
          { provider: "microsoft", contactEmail: null },
        ],
      },
    });
    yield* withdrawAs(foreign);
    expect(yield* userOf(foreign)).toEqual(before);
  })
);

it.live.each(["/approve", "/fixtures/approve", "/app/fixtures/login"])(
  "does not serve %s",
  (path) =>
    Effect.gen(function* () {
      const { runtime } = yield* inProcessPlatform;
      expect((yield* sendAs(runtime, path, { method: "POST", body: {} })).status).toBe(404);
    })
);
