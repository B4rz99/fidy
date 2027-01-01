import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Layer, Predicate, Schema, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient, Statement } from "effect/sql";
import { afterAll, expect } from "vitest";
import { handleLocalProcessingConsent } from "./consent-runtime";
import type { DisclosureSnapshot } from "./declarations";
import { webSignupDisclosure, whatsappSignupDisclosure } from "./operations";
import { StoreCapacity } from "~/runtime/sqlite/sqlite-contract";
import { newId } from "~/secret-material/secret-material";
import {
  type NativeSubject,
  closeSharedNativeRuntimes,
  sharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";

afterAll(closeSharedNativeRuntimes);

const acceptedAtMs = 1_700_000_000_000;

const webGrant = "Web_grant-".padEnd(43, "0");

const whatsappGrant = "10000000-0000-4000-8000-000000000901";

const otherReference = "10000000-0000-4000-8000-000000000902";

const origin = "https://app.fidyapp.com";

const freshMs = 600_000;

const lifetimeMs = 7_776_000_000;

const idleMs = 60_000;

const webDisclosureJson = JSON.stringify(webSignupDisclosure());

const routes = {
  status: { method: "GET", path: "/web/consent" },
  authorization: { method: "GET", path: "/web/consent/authorization" },
  withdraw: { method: "POST", path: "/web/consent/withdraw" },
  renew: { method: "POST", path: "/web/consent/renew" },
} as const;

type Action = keyof typeof routes;

const consentRequest = (
  subject: NativeSubject,
  action: Action,
  init: RequestInit = {}
): Request => {
  const headers = new Headers({
    origin,
    cookie: "__Host-fidy_session=" + subject.bearer,
    "Fidy-Session-Binding": subject.session,
    "content-type": "application/json",
  });

  new Headers(init.headers).forEach((value, name) => headers.set(name, value));

  return new Request("https://api.fidyapp.com" + routes[action].path, {
    method: routes[action].method,
    ...init,
    headers,
  });
};

const Withdrawn = Schema.Struct({
  status: Schema.Literal("Revoked"),
  withdrawal: Schema.Struct({
    reference: Schema.String,
    occurredAtMs: Schema.Int,
    erasesAtMs: Schema.Int,
  }),
});

const Renewed = Schema.Struct({
  status: Schema.Literal("Granted"),
  renewal: Schema.Struct({
    reference: Schema.String,
    withdrawalReference: Schema.String,
    acceptedAtMs: Schema.Int,
  }),
});

const unauthenticated = {
  status: 401,
  body: {
    error: {
      code: "unauthenticated",
      message: "Present a currently authorized credential and retry.",
    },
    next: [],
  },
};

const unavailable = {
  status: 503,
  body: {
    error: { code: "unavailable", message: "The operation is unavailable. Retry later." },
    next: [],
  },
};

const forbidden = { status: 403, body: { error: { code: "consent_unavailable" } } };

type Answer = Readonly<{ status: number; body: unknown }>;

const authorizationOf = (
  reference: string,
  disclosure: DisclosureSnapshot,
  since = acceptedAtMs
): Answer => ({
  status: 200,
  body: { authorization: { reference, acceptedAtMs: since, disclosure } },
});

const beforeGrant = Effect.gen(function* () {
  const db = yield* sharedNativeTransactionJourney;
  const [alice, bob] = db.subjects;

  const sql = (
    subject: NativeSubject,
    statement: string,
    ...params: ReadonlyArray<unknown>
  ): Effect.Effect<ReadonlyArray<unknown>> =>
    native(() => db.owner(subject.user).exec(statement, ...params));

  const grant = (
    subject: NativeSubject,
    reference: string,
    disclosure: DisclosureSnapshot
  ): ReturnType<typeof sql> =>
    sql(
      subject,
      `CREATE TRIGGER unlimited_burst AFTER INSERT ON canonical_request_buckets
        BEGIN DELETE FROM canonical_request_buckets; END;
      INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json)
        VALUES(?,?,'processing_grant',?,?)`,
      reference,
      subject.user,
      acceptedAtMs,
      JSON.stringify(disclosure)
    );

  const grantAlice = grant(alice, webGrant, webSignupDisclosure());
  yield* grant(bob, whatsappGrant, whatsappSignupDisclosure());

  const call = Effect.fn(function* (subject: NativeSubject, action: Action, init?: RequestInit) {
    const response = yield* native(() => db.send(consentRequest(subject, action, init)));
    const body: unknown = yield* native(() => response.json());

    return { status: response.status, body };
  });

  const evidence = (subject: NativeSubject): ReturnType<typeof sql> =>
    sql(
      subject,
      `SELECT (SELECT json_group_array(json_array(id,record_type,session_id,occurred_at_ms)) FROM consent_history) AS decisions,
        (SELECT json_group_array(id) FROM audit_entries WHERE operation LIKE 'consent.%') AS audit`
    );

  const ageSession = Effect.fn(function* (ageMs: number, idleMs: number, revoked: boolean = false) {
    yield* sql(
      alice,
      `UPDATE web_sessions SET created_at_ms=now-?,fresh_until_ms=now+?,idle_expires_at_ms=now+?,
        hard_expires_at_ms=now+?,revoked_at_ms=iif(?,now,NULL) FROM (SELECT unixepoch()*1000 AS now)`,
      ageMs,
      freshMs - ageMs,
      idleMs,
      lifetimeMs - ageMs,
      Number(revoked)
    );
  });

  return { db, alice, bob, sql, call, evidence, ageSession, grantAlice };
});

const readHistory = Effect.fnUntraced(function* (
  db: Effect.Success<typeof sharedNativeTransactionJourney>,
  index: number
) {
  const response = yield* native(() => db.browser(index));
  yield* native(() => response.arrayBuffer());

  return response.status;
});

const scenario = Effect.gen(function* () {
  const user = yield* beforeGrant;
  yield* user.grantAlice;

  return user;
});

type Scenario = Effect.Success<typeof scenario>;

type Changes = Readonly<Record<string, string | boolean>>;

type Decision = Readonly<{ body: string }>;

const withdrawing = (decisionReference: string, changes: Changes = {}): Decision => ({
  body: JSON.stringify({ confirm: true, decisionReference, ...changes }),
});

const renewing = (withdrawalReference: string, changes: Changes = {}): Decision => ({
  body: JSON.stringify({
    confirm: true,
    withdrawalReference,
    authorizationReference: webGrant,
    disclosureSha256: webSignupDisclosure().contentSha256,
    ...changes,
  }),
});

const withdrawOnce = Effect.fn(function* ({ db, alice, sql, call }: Scenario) {
  expect(yield* call(alice, "status")).toEqual({
    status: 200,
    body: { status: "Granted", decisionReference: webGrant, withdrawal: null },
  });
  const decision = withdrawing(webGrant);

  const [first, second] = yield* Effect.all(
    [call(alice, "withdraw", decision), call(alice, "withdraw", decision)],
    { concurrency: 2 }
  );

  const { withdrawal } = yield* Schema.decodeUnknownEffect(Withdrawn)(first.body);
  expect(first.status).toBe(200);
  expect(second).toEqual(first);
  expect(yield* call(alice, "withdraw", decision)).toEqual(first);
  expect(yield* call(alice, "status")).toEqual(first);
  expect(
    yield* sql(
      alice,
      "SELECT id,user_id,grant_record_id,session_id,occurred_at_ms FROM consent_history WHERE record_type='processing_withdrawal'"
    )
  ).toEqual([
    {
      id: withdrawal.reference,
      user_id: alice.user,
      grant_record_id: webGrant,
      session_id: alice.session,
      occurred_at_ms: withdrawal.occurredAtMs,
    },
  ]);
  expect((yield* native(() => db.browser(0))).status).toBe(401);
  expect((yield* native(() => db.browser(1))).status).toBe(200);

  return withdrawal;
});

const renewOnce = Effect.fn(function* (
  { db, alice, bob, sql, call, evidence }: Scenario,
  withdrawal: typeof Withdrawn.Type.withdrawal
) {
  const decision = renewing(withdrawal.reference);
  const before = yield* Effect.all([evidence(alice), evidence(bob)]);

  const refused = yield* Effect.all([
    call(bob, "renew", decision),
    call(alice, "renew", renewing(otherReference)),
    call(alice, "renew", renewing(withdrawal.reference, { authorizationReference: whatsappGrant })),
    call(alice, "renew", renewing(withdrawal.reference, { disclosureSha256: "0".repeat(64) })),
  ]);

  expect(refused).toEqual(refused.map(() => forbidden));
  expect(yield* Effect.all([evidence(alice), evidence(bob)])).toEqual(before);

  const renewed = yield* call(alice, "renew", decision);
  const { renewal } = yield* Schema.decodeUnknownEffect(Renewed)(renewed.body);
  expect(renewed.status).toBe(200);
  expect(renewal.withdrawalReference).toBe(withdrawal.reference);
  expect(yield* call(alice, "renew", decision)).toEqual(renewed);
  expect(yield* call(alice, "renew", renewing(otherReference))).toEqual(forbidden);
  expect((yield* native(() => db.browser(0))).status).toBe(200);
  expect(
    yield* sql(
      alice,
      "SELECT id,withdrawal_id,grant_record_id,session_id,disclosure_json,occurred_at_ms FROM consent_history WHERE record_type='processing_renewal'"
    )
  ).toEqual([
    {
      id: renewal.reference,
      withdrawal_id: withdrawal.reference,
      grant_record_id: webGrant,
      session_id: alice.session,
      disclosure_json: webDisclosureJson,
      occurred_at_ms: renewal.acceptedAtMs,
    },
  ]);
  expect(
    yield* sql(
      alice,
      "SELECT user_id,session_id,operation,outcome,occurred_at_ms FROM audit_entries WHERE operation LIKE 'consent.%' ORDER BY rowid"
    )
  ).toEqual(
    [
      { operation: "consent.withdraw", occurred_at_ms: withdrawal.occurredAtMs },
      { operation: "consent.renew", occurred_at_ms: renewal.acceptedAtMs },
    ].map((entry) => ({
      ...entry,
      user_id: alice.user,
      session_id: alice.session,
      outcome: "accepted",
    }))
  );

  return { decision, renewal };
});

const refusesRewriting = Effect.fn(function* (
  { db }: Scenario,
  record: "processing_withdrawal" | "processing_renewal"
) {
  yield* native(() =>
    expect(
      db.exec("UPDATE consent_history SET occurred_at_ms=0 WHERE record_type=?", record)
    ).rejects.toThrow("consent_immutable")
  );
  yield* native(() =>
    expect(db.exec("DELETE FROM consent_history WHERE record_type=?", record)).rejects.toThrow(
      "consent_history_retention_required"
    )
  );
});

const isSqliteClient = (client: SqlClient.SqlClient): client is typeof SqliteClient.Service =>
  Predicate.isFunction(client);

const makeAbortController = (): AbortController => new AbortController();

const decideInStore = Effect.fn(function* (
  { alice, sql }: Scenario,
  request: Request,
  {
    aborted,
    owner,
  }: Readonly<{
    aborted: "never" | "before the request" | "after its body is read";
    owner: NativeSubject;
  }>
) {
  const controller = makeAbortController();

  if (aborted === "before the request") controller.abort();

  const rows = (statement: string, params: ReadonlyArray<unknown>): ReturnType<typeof sql> =>
    sql(alice, statement, ...params);

  const client = yield* SqlClient.make({
    acquirer: Effect.succeed({
      execute: rows,
      executeRaw: rows,
      executeStream: () => Stream.empty,
      executeValues: () => Effect.succeed([]),
      executeValuesUnprepared: () => Effect.succeed([]),
      executeUnprepared: () => Effect.succeed([]),
    }),
    begin: () =>
      Effect.sync(() => {
        if (aborted === "after its body is read") controller.abort();
      }),
    commit: () => Effect.void,
    compiler: Statement.makeCompilerSqlite(),
    driver: "native-store",
    spanAttributes: [],
  });

  if (!isSqliteClient(client)) return yield* Effect.die("Missing SQLite client");

  const capacity = Effect.succeed({
    owner: "user",
    bytes: 1,
    ceilingBytes: 2,
    band: "normal",
  } as const);

  return yield* handleLocalProcessingConsent({
    request: new Request(request, { signal: controller.signal }),
    origin,
    storage: { getAlarm: () => Promise.resolve(null), setAlarm: () => Promise.resolve() },
    owns: (id) => id === owner.user,
  }).pipe(
    Effect.provideService(SqliteClient, client),
    Effect.provideService(SqlClient.SqlClient, client),
    Effect.provideService(StoreCapacity, { measure: capacity, observe: capacity }),
    Effect.map(({ status }) => status)
  );
});

const refusedRequests = Effect.fn(function* (user: Scenario) {
  const { alice, bob, call } = user;
  const withdrawal = withdrawing(webGrant);
  const foreign = { origin: "https://foreign.example" };
  const bearer = { authorization: "Bearer " + alice.bearer };
  const foreignBinding = { "Fidy-Session-Binding": bob.session };
  const foreignCookie = { cookie: "__Host-fidy_session=" + bob.bearer };
  const unreferenced = { body: '{"confirm":true}' };
  const oversized = withdrawal.body.padEnd(1025);

  const refusals: ReadonlyArray<readonly [number, Action, RequestInit]> = [
    [403, "withdraw", { ...withdrawal, headers: foreign }],
    [403, "withdraw", { ...withdrawal, headers: bearer }],
    [401, "withdraw", { ...withdrawal, headers: foreignBinding }],
    [405, "withdraw", { ...withdrawal, method: "PUT" }],
    [400, "withdraw", unreferenced],
    [400, "withdraw", withdrawing(webGrant, { confirm: false })],
    [400, "withdraw", withdrawing(webGrant, { extra: true })],
    [400, "withdraw", { body: oversized }],
    [400, "renew", unreferenced],
    [400, "renew", renewing(otherReference, { confirm: false })],
    [400, "renew", renewing(otherReference, { extra: true })],
  ];

  const atStore: ReadonlyArray<readonly [number, Action, RequestInit]> = [
    [200, "authorization", {}],
    [403, "withdraw", { ...withdrawal, headers: foreign }],
    [403, "withdraw", { ...withdrawal, headers: bearer }],
    [405, "withdraw", { ...withdrawal, method: "PUT" }],
    [401, "authorization", { headers: foreignBinding }],
    [401, "authorization", { headers: foreignCookie }],
  ];

  expect(
    yield* Effect.forEach(refusals, ([, action, init]) =>
      call(alice, action, init).pipe(Effect.map(({ status }) => status))
    )
  ).toEqual(refusals.map(([status]) => status));
  expect(
    yield* Effect.forEach(atStore, ([, action, init]) =>
      decideInStore(user, consentRequest(alice, action, init), {
        aborted: "never",
        owner: alice,
      })
    )
  ).toEqual(atStore.map(([status]) => status));
});

const spentBurst = Effect.fn(function* ({ db, alice, sql, call }: Scenario) {
  const now = yield* Clock.currentTimeMillis;
  yield* sql(
    alice,
    "DROP TRIGGER unlimited_burst; INSERT INTO canonical_request_buckets VALUES(?,?)",
    "user:" + alice.user,
    now + freshMs
  );
  const limited = yield* native(() => db.send(consentRequest(alice, "status")));
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("1");
  expect(limited.headers.get("cache-control")).toBe("no-store");
  yield* native(() => db.refillRequestBurst(alice.user));
  expect((yield* call(alice, "status")).status).toBe(200);
});

const malformedAuthorizations = Effect.fn(function* ({ alice, sql, call }: Scenario) {
  const disclosure = webDisclosureJson;
  yield* sql(alice, "DROP TRIGGER credential_consent_immutable");

  const stored = Effect.fn(function* (reference: string, json: string) {
    yield* sql(
      alice,
      "DELETE FROM canonical_request_buckets; UPDATE consent_history SET id=?,disclosure_json=?",
      reference,
      json
    );

    return yield* call(alice, "authorization");
  });

  const malformed = yield* Effect.all([
    stored(webGrant.slice(1), disclosure),
    stored(webGrant + "0", disclosure),
    stored("+" + webGrant.slice(1), disclosure),
    stored(webGrant, disclosure.slice(1)),
    stored(webGrant, disclosure.padEnd(32_769)),
  ]);

  expect(malformed).toEqual(malformed.map(() => unavailable));
  expect(yield* stored(webGrant, disclosure.padEnd(32_768))).toEqual(
    authorizationOf(webGrant, webSignupDisclosure())
  );
});

const deadSessions = Effect.fn(function* (user: Scenario) {
  const { db, alice, bob, call, ageSession } = user;

  const refusedEverywhere = Effect.fn(function* (state: string) {
    yield* native(() => db.refillRequestBurst(alice.user));

    const answers = yield* Effect.all([
      call(alice, "status"),
      call(alice, "authorization"),
      call(alice, "withdraw", withdrawing(webGrant)),
    ]);

    expect(answers, state).toEqual(answers.map(() => unauthenticated));
  });

  yield* ageSession(freshMs, 0);
  yield* refusedEverywhere("idle-expired");
  yield* ageSession(lifetimeMs, 0);
  yield* refusedEverywhere("past its lifetime");
  yield* ageSession(0, idleMs, true);
  yield* refusedEverywhere("revoked");
  yield* ageSession(0, idleMs);
  yield* native(() =>
    db.directory.exec(
      "UPDATE session_routes SET user_id=? WHERE session_id=?",
      bob.user,
      alice.session
    )
  );
  yield* refusedEverywhere("routed to another User");
  expect(
    yield* decideInStore(user, consentRequest(alice, "authorization"), {
      aborted: "never",
      owner: bob,
    })
  ).toBe(401);
  yield* native(() =>
    db.directory.exec("DELETE FROM session_routes WHERE session_id=?", alice.session)
  );
  yield* refusedEverywhere("without its route");
});

const interruptions = [
  ["SELECT RAISE(IGNORE)", "BEFORE", unavailable],
  ["SELECT RAISE(ABORT,'audit')", "BEFORE", unavailable],
  ["UPDATE web_sessions SET revoked_at_ms=1", "AFTER", unauthenticated],
] as const;

const decidesAtomically = Effect.fn(function* (
  user: Scenario,
  action: "withdraw" | "renew",
  decision: Decision
) {
  const { alice, sql, call, evidence } = user;
  const before = yield* evidence(alice);

  yield* Effect.forEach(interruptions, ([effect, moment, refusal]) =>
    Effect.gen(function* () {
      yield* sql(
        alice,
        `CREATE TRIGGER interrupted_audit ${moment} INSERT ON audit_entries BEGIN ${effect}; END`
      );
      expect(yield* call(alice, action, decision), action + " " + effect).toEqual(refusal);
      yield* sql(alice, "DROP TRIGGER interrupted_audit");
      expect(yield* evidence(alice), action + " " + effect).toEqual(before);
    })
  );

  yield* Effect.forEach(["before the request", "after its body is read"] as const, (moment) =>
    Effect.gen(function* () {
      const status = yield* decideInStore(user, consentRequest(alice, action, decision), {
        aborted: moment,
        owner: alice,
      });

      expect(status, action + " aborted " + moment).toBe(503);
      expect(yield* evidence(alice), action + " aborted " + moment).toEqual(before);
    })
  );

  const decided = yield* call(alice, action, decision);
  expect(decided.status).toBe(200);
  expect(yield* call(alice, action, decision)).toEqual(decided);

  return decided.body;
});

it.layer(Layer.merge(NodeFileSystem.layer, Reactivity.layer), { excludeTestServices: true })(
  (test) => {
    test.effect(
      "CN-01 rechecks the same read across missing, granted, withdrawn and renewed Consent",
      () =>
        Effect.gen(function* () {
          const user = yield* beforeGrant;
          const { alice, bob, db, evidence } = user;

          const both = Effect.all([readHistory(db, 0), readHistory(db, 1)]);
          const absent = yield* evidence(alice);
          const peer = yield* evidence(bob);

          expect(yield* user.call(alice, "status")).toMatchObject({
            status: 200,
            body: { status: "Missing" },
          });
          expect(yield* user.sql(alice, "SELECT record_type FROM consent_history")).toEqual([]);
          expect(yield* both).toEqual([401, 200]);
          expect(yield* evidence(alice)).toEqual(absent);
          yield* user.grantAlice;
          expect(yield* both).toEqual([200, 200]);
          const withdrawn = yield* user.call(alice, "withdraw", withdrawing(webGrant));
          expect(withdrawn.status).toBe(200);
          const { withdrawal } = yield* Schema.decodeUnknownEffect(Withdrawn)(withdrawn.body);
          expect(yield* both).toEqual([401, 200]);
          const renewed = yield* user.call(alice, "renew", renewing(withdrawal.reference));
          expect(renewed.status).toBe(200);
          expect(yield* both).toEqual([200, 200]);
          expect(yield* evidence(bob)).toEqual(peer);
        })
    );

    test.effect(
      "withdraws and renews processing Consent once per decision, for its own User only",
      () =>
        Effect.gen(function* () {
          const user = yield* scenario;
          const { alice, bob, call } = user;
          const original = authorizationOf(webGrant, webSignupDisclosure());
          expect(yield* call(alice, "authorization")).toEqual(original);
          expect(yield* call(bob, "authorization")).toEqual(
            authorizationOf(whatsappGrant, whatsappSignupDisclosure())
          );

          const withdrawal = yield* withdrawOnce(user);
          expect(yield* call(alice, "authorization")).toEqual(original);
          const { decision: earlier, renewal } = yield* renewOnce(user, withdrawal);
          expect(yield* call(alice, "authorization")).toEqual(
            authorizationOf(webGrant, webSignupDisclosure(), renewal.acceptedAtMs)
          );

          expect(yield* call(alice, "withdraw", withdrawing(webGrant))).toEqual(forbidden);
          const again = yield* call(alice, "withdraw", withdrawing(renewal.reference));
          const next = (yield* Schema.decodeUnknownEffect(Withdrawn)(again.body)).withdrawal;
          expect(next.reference).not.toBe(withdrawal.reference);
          expect(yield* call(alice, "renew", earlier)).toEqual(forbidden);
          expect((yield* call(alice, "renew", renewing(next.reference))).status).toBe(200);
          expect(yield* call(alice, "renew", earlier)).toEqual(forbidden);

          yield* refusesRewriting(user, "processing_withdrawal");
          yield* refusesRewriting(user, "processing_renewal");
        })
    );

    test.effect("refuses unproven, limited and malformed requests without any effect", () =>
      Effect.gen(function* () {
        const user = yield* scenario;
        const { alice, bob, sql, call, evidence } = user;
        const before = yield* Effect.all([evidence(alice), evidence(bob)]);
        yield* refusedRequests(user);

        yield* sql(
          alice,
          "CREATE TRIGGER revoke_read AFTER INSERT ON canonical_request_buckets BEGIN UPDATE web_sessions SET revoked_at_ms=1; END"
        );
        expect(yield* call(alice, "authorization")).toEqual(unauthenticated);
        yield* sql(alice, "DROP TRIGGER revoke_read");
        expect((yield* call(alice, "authorization")).status).toBe(200);

        yield* spentBurst(user);
        yield* malformedAuthorizations(user);
        yield* deadSessions(user);
        expect(yield* Effect.all([evidence(alice), evidence(bob)])).toEqual(before);
      })
    );

    test.effect("records a decision with its Audit entry and a live session, or not at all", () =>
      Effect.gen(function* () {
        const user = yield* scenario;
        const { alice, sql, call, evidence, ageSession } = user;
        const withdrawal = withdrawing(webGrant);
        const revoked = yield* decidesAtomically(user, "withdraw", withdrawal);
        const { reference } = (yield* Schema.decodeUnknownEffect(Withdrawn)(revoked)).withdrawal;
        const renewal = renewing(reference);

        const withdrawn = yield* evidence(alice);
        yield* ageSession(freshMs, idleMs);
        expect(yield* call(alice, "renew", renewal)).toEqual(unauthenticated);
        expect(yield* evidence(alice)).toEqual(withdrawn);
        yield* ageSession(0, idleMs);
        yield* decidesAtomically(user, "renew", renewal);

        const renewed = yield* evidence(alice);
        yield* sql(
          alice,
          "INSERT INTO erasure_requests(id,user_id,state) VALUES(?,?,'Draining')",
          newId(),
          alice.user
        );
        expect(yield* call(alice, "withdraw", withdrawal)).toEqual(unauthenticated);
        expect(yield* call(alice, "renew", renewal)).toEqual(unauthenticated);
        expect(yield* evidence(alice)).toEqual(renewed);
      })
    );
  }
);
