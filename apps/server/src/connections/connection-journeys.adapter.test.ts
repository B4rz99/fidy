import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Fiber, Predicate, Schema } from "effect";
import { expect } from "vitest";
import { alice, bob, seedNativePAT } from "~/test-support/financial-user-store.test-fixture";
import { admitPurge } from "~/test-support/erasure-purge.test-fixture";
import type { InProcessObject } from "~/test-support/in-process-objects.test-fixture";
import { erasureRegistryName } from "~/erasure/erasure-contract";
import { seedWebSession } from "~/onboarding/offer-journey.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  askBank,
  connectBody,
  connectionSteps,
  synchronize,
  tellBank,
  workOf,
} from "./connection-steps.test-fixture";
import { openConnections } from "./in-process-connections.test-fixture";

const attemptMs = 600_000;

const leaseMs = 60_000;

const cleanupRetryMs = 300_000;

const refreshMs = 3_600_000;

const requestUri: unknown = expect.stringMatching(/[?&]request_uri=[^&]+/u);

const uuid: unknown = expect.stringMatching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
);

const synchronizationQueue = "CONNECTION_SYNCHRONIZATION_QUEUE";

const open = Effect.gen(function* () {
  const fidy = yield* openConnections();
  const steps = connectionSteps(fidy);
  const store = fidy.user(alice.user);

  const answer = Effect.fn(function* (call: ReturnType<typeof steps.request>) {
    const reply = yield* call;

    return { status: reply.status, body: yield* native(() => reply.json()) };
  });

  const read = (subject: typeof alice, path: string): ReturnType<typeof answer> =>
    answer(steps.request(subject, { path, method: "GET" }));

  const batch = (calls: ReadonlyArray<unknown>): ReturnType<typeof answer> =>
    answer(
      steps.request(alice, { path: "/operations/atomic-batch", method: "POST", body: { calls } })
    );

  const job = Effect.suspend(() =>
    Schema.decodeUnknownEffect(Schema.String)(
      store.rows("SELECT id FROM connection_synchronizations ORDER BY rowid DESC LIMIT 1")[0]?.id
    )
  );

  const facts = Effect.sync(() => ({
    ...store.rows(
      `SELECT (SELECT count(*) FROM transactions) AS transactions,
        (SELECT count(*) FROM source_attestations) AS attestations,
        (SELECT count(*) FROM connection_movements) AS movements,
        (SELECT count(*) FROM audit_entries WHERE record_type='connection_synchronization') AS audits`
    )[0],
    ...store.rows("SELECT cursor,last_success_ms AS lastSuccess FROM connection_refresh")[0],
    jobs: store
      .rows("SELECT state FROM connection_synchronizations ORDER BY rowid")
      .map(({ state }) => state),
  }));

  const grants = (): ReturnType<typeof store.rows> =>
    store.rows(
      `SELECT g.state,g.envelope IS NOT NULL AS held,g.expires_at_ms AS expiresAt,g.cleaned_at_ms AS cleanedAt,
        g.cleanup_claim AS claim,g.cleanup_access_seen AS accessSeen,g.cleanup_after_ms AS cleanupAfter
      FROM connection_grants g JOIN connection_attempts a ON a.id=g.attempt_id ORDER BY a.rowid`
    );

  const connected = Effect.gen(function* () {
    expect((yield* steps.authorize({ code: "fixture" })).status).toBe(303);

    return yield* job;
  });

  const heldRead = Effect.fn(function* (jobId: string) {
    const work = yield* synchronize({ store, jobId }).pipe(
      Effect.forkChild({ startImmediately: true })
    );

    expect((yield* askBank(fidy.bank, "?calls=1")).calls).toBe(1);

    return { release: tellBank(fidy.bank, "release").pipe(Effect.andThen(Fiber.join(work))) };
  });

  const refresh = Effect.gen(function* () {
    yield* store.alarm;
    yield* fidy.drain(synchronizationQueue);
  });

  const consent = Effect.fn(function* (type: "withdrawal" | "renewal") {
    store.rows(
      "INSERT INTO consent_history(id,user_id,record_type,withdrawal_id,occurred_at_ms) VALUES(?,?,?,?,?)",
      type,
      alice.user,
      "processing_" + type,
      type === "renewal" ? "withdrawal" : null,
      yield* Clock.currentTimeMillis
    );
  });

  return {
    ...fidy,
    ...steps,
    store,
    answer,
    read,
    batch,
    job,
    facts,
    grants,
    connected,
    heldRead,
    refresh,
    consent,
  };
});

const nothing = {
  transactions: 0,
  attestations: 0,
  movements: 0,
  audits: 0,
  cursor: null,
  lastSuccess: null,
};

const once = { transactions: 1, attestations: 1, movements: 1, audits: 1 };

type StartCall = Readonly<{
  callId: string;
  operation: string;
  input: Readonly<{ payload: typeof connectBody }>;
}>;

const startCall = (callId: string): StartCall => ({
  callId,
  operation: "connections.connectInstitution",
  input: { payload: connectBody },
});

const ErasureRegistry = Schema.declare(
  (candidate: unknown): candidate is Pick<InProcessObject<{}>, "runAlarm" | "storage"> =>
    Predicate.hasProperty(candidate, "runAlarm")
);

const erasing = Effect.fn(function* (fidy: Effect.Success<typeof open>) {
  const namespace = yield* native(() => fidy.runtime.getDurableObjectNamespace("ERASURE", "core"));

  const registry = yield* Schema.decodeUnknownEffect(ErasureRegistry)(
    namespace.getByName(erasureRegistryName)
  );

  expect((yield* admitPurge(fidy.runtime)).status).toBe(202);

  const rows = (sql: string): ReturnType<typeof fidy.store.rows> =>
    registry.storage.sql.exec(sql).toArray();

  const step = Effect.gen(function* () {
    yield* fidy.store.alarm;
    yield* fidy.advance(leaseMs);
    yield* native(() => registry.runAlarm());
  });

  return { rows, step };
});

const custodians = ["Cloudflare", "Kapso", "Meta", "Resend", "Wompi"].map((custodian) => ({
  custodian,
}));

const interruptions = [
  {
    spoil: "UPDATE connections SET state='Ended'",
    restore: "UPDATE connections SET state='Active'",
    cursor: "page-7",
  },
  {
    spoil: "UPDATE connection_refresh SET cursor='page-8'",
    restore: "UPDATE connection_refresh SET cursor='page-7'",
    cursor: "page-8",
  },
  {
    spoil: "UPDATE connection_synchronizations SET expires_at_ms=admitted_at_ms+1000",
    restore: "UPDATE connection_synchronizations SET expires_at_ms=admitted_at_ms+600000",
    cursor: "page-7",
  },
  {
    spoil: "UPDATE connection_grants SET state='cleanup_required'",
    restore: "SELECT 1",
    cursor: "page-7",
  },
];

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("shows an institution as unavailable to a User who may not connect it", () =>
    Effect.gen(function* () {
      const { read, answer, request, user, start, advance } = yield* open;

      expect(yield* read(bob, "/institutions")).toStrictEqual({
        status: 200,
        body: {
          data: [
            {
              id: "bancolombia",
              displayName: "Bancolombia",
              availability: "unavailable",
              connection: null,
            },
          ],
          next: [],
        },
      });
      expect(
        user(bob.user).rows(
          "SELECT user_id,session_id,outcome FROM audit_entries WHERE operation='connections.listInstitutions'"
        )
      ).toStrictEqual([{ user_id: bob.user, session_id: bob.session, outcome: "success" }]);
      expect(
        (yield* answer(request(bob, { path: "/connections", method: "POST", body: connectBody })))
          .status
      ).toBe(400);
      expect(user(bob.user).rows("SELECT 1 FROM connections")).toStrictEqual([]);

      expect((yield* read(alice, "/institutions")).body).toMatchObject({
        data: [{ availability: "available" }],
      });
      yield* advance(attemptMs);
      expect((yield* start).status).toBe(400);
    })
  );

  test.effect(
    "starts one live attempt per institution, atomically with the rest of its batch",
    () =>
      Effect.gen(function* () {
        const { batch, store, start, answer, advance } = yield* open;

        const attempts = (): ReturnType<typeof store.rows> =>
          store.rows("SELECT status FROM connection_attempts ORDER BY rowid");

        yield* advance(-leaseMs / 2);
        expect((yield* batch([startCall(alice.user), startCall(bob.user)])).status).toBe(400);
        store.rows(
          "CREATE TRIGGER fail BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT,'unavailable'); END"
        );
        expect(
          (yield* batch([
            startCall(alice.user),
            {
              callId: bob.user,
              operation: "memory.remember",
              input: { payload: { text: "note" } },
            },
          ])).status
        ).toBe(503);
        expect(attempts()).toStrictEqual([]);
        expect(store.rows("SELECT 1 FROM connections")).toStrictEqual([]);
        expect(
          store.rows(
            "SELECT 1 FROM audit_entries WHERE operation='connections.connectInstitution' AND outcome='success'"
          )
        ).toStrictEqual([]);

        const startedAt = yield* Clock.currentTimeMillis;
        const first = yield* batch([startCall(alice.user)]);
        expect(first.status).toBe(200);
        yield* advance(attemptMs - 1);
        const direct = yield* answer(start);
        expect(direct).toMatchObject({
          status: 200,
          body: {
            data: {
              type: "continue_in_browser",
              connection: { institutionId: "bancolombia", state: "Connecting" },
              continuation: {
                expiresAt: DateTime.formatIso(DateTime.makeUnsafe(startedAt + attemptMs)),
              },
            },
          },
        });
        expect(first.body).toMatchObject({ data: { results: [{ output: direct.body }] } });
        expect(yield* answer(start)).toStrictEqual(direct);
        expect((yield* batch([startCall(alice.user)])).body).toMatchObject({
          data: { results: [{ output: direct.body }] },
        });
        expect(attempts()).toStrictEqual([{ status: "pending" }]);

        yield* advance(1);
        expect((yield* answer(start)).body).not.toStrictEqual(direct.body);
        expect(attempts()).toStrictEqual([{ status: "invalidated" }, { status: "pending" }]);
      })
  );

  test.effect("lets a PAT only read or only start Connections, as its scope says", () =>
    Effect.gen(function* () {
      const { journey, store, answer, advance } = yield* open;
      const current = yield* Clock.currentTimeMillis;

      const tokenFor = Effect.fn(function* (scope: "read" | "write", letter: string) {
        const token = `fin_${letter.repeat(8)}_${letter.repeat(43)}`;
        yield* seedNativePAT({ db: journey, userId: alice.user, token, scopes: [scope], current });

        return token;
      });

      const send = (token: string, init: RequestInit): ReturnType<typeof answer> => {
        const headers = {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          "Fidy-Retry-Key": "one-start",
        };

        return answer(
          native(() =>
            journey.send(new Request("https://api.fidyapp.com/connections", { ...init, headers }))
          )
        );
      };

      const listing = { method: "GET" };
      const starting = { method: "POST", body: '{"institutionId":"bancolombia"}' };
      const reader = yield* tokenFor("read", "r");
      const writer = yield* tokenFor("write", "w");
      expect((yield* send(reader, starting)).status).toBe(403);
      expect((yield* send(writer, listing)).status).toBe(403);
      expect(store.rows("SELECT 1 FROM connection_attempts")).toStrictEqual([]);
      const started = yield* send(writer, starting);
      expect(started.status).toBe(200);
      expect(yield* send(reader, listing)).toMatchObject({
        status: 200,
        body: { data: [{ institutionId: "bancolombia", state: "Connecting" }] },
      });
      yield* advance(attemptMs);
      expect(yield* send(writer, starting)).toStrictEqual(started);
      expect(store.rows("SELECT status FROM connection_attempts")).toStrictEqual([
        { status: "pending" },
      ]);
      store.rows("UPDATE pats SET revoked_at_ms=? WHERE scopes_json='[\"write\"]'", current);
      expect((yield* send(writer, starting)).status).toBe(401);
    })
  );

  test.effect("connects the owner's bank and records each movement once", () =>
    Effect.gen(function* () {
      const fidy = yield* open;
      const { prepare, read, callback, store, user, facts, bank, advance } = fidy;

      const reviewed = yield* read(
        alice,
        "/web/connections/review?attempt=" + (yield* fidy.attempt)
      );

      const { begun, state } = yield* prepare;

      const [connection] = store.rows(
        "SELECT id,institution_id AS institutionId,state FROM connections"
      );

      expect(reviewed).toMatchObject({ status: 200, body: { phase: "ready", connection } });
      expect(begun.status).toBe(200);
      expect(yield* native(() => begun.json())).toMatchObject({
        phase: "prepared",
        connection,
        authorization: { url: requestUri },
      });
      expect(store.rows("SELECT consent_id,phase FROM connection_authorizations")).toStrictEqual([
        { consent_id: "test-consent", phase: "prepared" },
      ]);

      expect(yield* callback(bob, { code: "fixture", state })).toBe(303);
      expect(fidy.grants()).toStrictEqual([]);
      expect(user(bob.user).rows("SELECT 1 FROM connection_grants")).toStrictEqual([]);

      const { bearer, binding } = yield* seedWebSession(fidy, alice.user, "3".repeat(43));
      const second = { user: alice.user, session: binding, bearer };
      expect(yield* callback(second, { code: "fixture", state })).toBe(303);
      expect(fidy.grants()).toStrictEqual([]);

      expect(yield* callback(alice, { code: "fixture", state })).toBe(303);
      const active = { ...connection, state: "Active" };
      yield* store.alarm;
      const jobId = yield* fidy.job;
      expect(fidy.queued(synchronizationQueue)).toStrictEqual([workOf(jobId)]);

      const reading = yield* fidy
        .drain(synchronizationQueue)
        .pipe(Effect.forkChild({ startImmediately: true }));

      expect((yield* askBank(bank, "?calls=1")).calls).toBe(1);

      const path =
        "/connections/" + (yield* Schema.decodeUnknownEffect(Schema.String)(connection?.id));

      expect(yield* read(alice, path)).toStrictEqual({
        status: 200,
        body: { data: active, next: [] },
      });
      expect(yield* read(alice, path + "/accounts")).toStrictEqual({
        status: 200,
        body: { data: [{ id: uuid, connectionId: connection?.id }], next: [] },
      });
      expect((yield* read(bob, path)).status).toBe(404);
      expect((yield* read(bob, path + "/accounts")).status).toBe(404);
      expect((yield* read(alice, "/transactions")).status).toBe(200);
      yield* tellBank(bank, "release");
      yield* Fiber.join(reading);

      const now = yield* Clock.currentTimeMillis;
      const first = { ...once, cursor: "page-1", lastSuccess: now, jobs: ["complete"] };
      expect(yield* facts).toStrictEqual(first);
      expect(store.rows("SELECT next_refresh_ms FROM connection_refresh")).toStrictEqual([
        { next_refresh_ms: now + refreshMs },
      ]);
      expect(store.rows("SELECT kind FROM source_attestations")).toStrictEqual([
        { kind: "connection-movement" },
      ]);
      expect((yield* read(alice, "/transactions")).body).toMatchObject({
        data: [{ counterparty: "Pago institución", money: { amount: "42", currency: "COP" } }],
      });
      expect((yield* read(bob, "/transactions")).body).toMatchObject({ data: [] });

      expect(yield* synchronize({ store: user(bob.user), jobId })).toBe(404);
      expect(yield* synchronize({ store, jobId })).toBe(204);
      expect((yield* askBank(bank)).calls).toBe(1);
      expect(yield* facts).toStrictEqual(first);

      store.rows("UPDATE connection_refresh SET next_refresh_ms=?", now + 1000);
      yield* advance(999);
      yield* fidy.refresh;
      expect(yield* facts).toStrictEqual(first);
      yield* advance(1);
      yield* fidy.refresh;
      expect(yield* facts).toStrictEqual({
        ...once,
        audits: 2,
        cursor: "page-2",
        lastSuccess: now + 1000,
        jobs: ["complete", "complete"],
      });
    })
  );

  test.effect("replaces a rejected authorization and revokes only the rejected grant", () =>
    Effect.gen(function* () {
      const { authorize, callback, store, grants, bank, advance } = yield* open;

      const connections = (): ReturnType<typeof store.rows> =>
        store.rows("SELECT state FROM connections");

      const now = yield* Clock.currentTimeMillis;
      const rejected = yield* authorize({ code: "reject-held" });
      expect(rejected.status).toBe(303);
      expect(grants()).toMatchObject([{ state: "cleanup_required", held: 1, cleanedAt: null }]);
      expect(connections()).toStrictEqual([{ state: "Action required" }]);

      yield* store.alarm;

      const refused = {
        state: "cleanup_required",
        held: 1,
        expiresAt: now + attemptMs,
        cleanedAt: null,
        claim: null,
        accessSeen: 1,
        cleanupAfter: now + cleanupRetryMs,
      };

      expect(grants()).toStrictEqual([refused]);

      expect((yield* authorize({ code: "fixture" })).status).toBe(303);
      expect(connections()).toStrictEqual([{ state: "Active" }]);
      const both = grants();
      expect(both).toMatchObject([refused, { state: "active", held: 1, cleanedAt: null }]);
      expect(yield* callback(alice, { code: "fixture", state: rejected.state })).toBe(303);
      expect(grants()).toStrictEqual(both);
      expect(connections()).toStrictEqual([{ state: "Active" }]);

      yield* tellBank(bank, "allow-cleanup");
      yield* advance(cleanupRetryMs - 1);
      yield* store.alarm;
      expect((yield* askBank(bank)).revocations).toBe(0);
      yield* advance(1);
      yield* store.alarm;
      yield* store.alarm;
      expect(yield* askBank(bank)).toMatchObject({
        revocations: 1,
        lastRevoked: "failed",
      });
      expect(grants()).toMatchObject([
        { state: "cleanup_required", held: 0, expiresAt: null, cleanedAt: now + cleanupRetryMs },
        both[1],
      ]);
    })
  );

  test.effect("erases a User who denied access at the bank without a revocation", () =>
    Effect.gen(function* () {
      const fidy = yield* open;
      const { authorize, store, grants, bank } = fidy;
      expect((yield* authorize({ error: "access_denied" })).status).toBe(303);
      expect(grants()).toMatchObject([
        { state: "cleanup_required", held: 0, expiresAt: null, cleanedAt: null },
      ]);
      expect(store.rows("SELECT consent_id,phase FROM connection_authorizations")).toStrictEqual([
        { consent_id: "test-consent", phase: "failed" },
      ]);

      const { rows, step } = yield* erasing(fidy);
      yield* step;
      const cleanedAt = yield* Clock.currentTimeMillis;
      yield* step;
      expect(rows("SELECT state,connection_blocked AS blocked FROM erasure_cases")).toStrictEqual([
        { state: "Sealing", blocked: 0 },
      ]);
      expect(
        rows("SELECT custodian FROM erasure_case_custodians ORDER BY custodian")
      ).toStrictEqual(custodians);
      expect(grants()).toMatchObject([
        { state: "cleanup_required", held: 0, cleanedAt: cleanedAt + leaseMs },
      ]);
      expect((yield* askBank(bank)).revocations).toBe(0);
      expect(store.rows("SELECT 1 FROM connection_authorizations")).toStrictEqual([]);
    })
  );

  test.effect("erases a User during a read, discarding the page and revoking the grant once", () =>
    Effect.gen(function* () {
      const fidy = yield* open;
      const { connected, heldRead, facts, store, grants, bank } = fidy;
      const { release } = yield* heldRead(yield* connected);
      const { rows, step } = yield* erasing(fidy);
      yield* release;
      expect(yield* facts).toMatchObject(nothing);
      yield* step;
      yield* step;
      expect(rows("SELECT state,connection_blocked AS blocked FROM erasure_cases")).toStrictEqual([
        { state: "Draining", blocked: 1 },
      ]);
      const cleanedAt = yield* Clock.currentTimeMillis;
      yield* step;
      expect(rows("SELECT state,connection_blocked AS blocked FROM erasure_cases")).toStrictEqual([
        { state: "Sealing", blocked: 0 },
      ]);
      expect(
        rows("SELECT custodian FROM erasure_case_custodians ORDER BY custodian")
      ).toStrictEqual(custodians);
      expect(yield* askBank(bank)).toMatchObject({
        calls: 1,
        revocations: 1,
        lastRevoked: "active",
      });
      expect(grants()).toMatchObject([
        {
          state: "cleanup_required",
          held: 0,
          expiresAt: null,
          cleanedAt,
        },
      ]);
      expect(store.rows("SELECT 1 FROM connection_authorizations")).toStrictEqual([]);
      expect(yield* facts).toMatchObject(nothing);
    })
  );

  test.effect(
    "finishes a read admitted before a withdrawal and pauses refreshes until renewal",
    () =>
      Effect.gen(function* () {
        const { connected, heldRead, consent, facts, store, refresh, bank, advance } = yield* open;
        const { release } = yield* heldRead(yield* connected);
        yield* consent("withdrawal");
        expect(yield* release).toBe(204);
        const now = yield* Clock.currentTimeMillis;
        const settled = { ...once, cursor: "page-1", lastSuccess: now, jobs: ["complete"] };
        expect(yield* facts).toStrictEqual(settled);

        store.rows("UPDATE connection_refresh SET next_refresh_ms=?", now);
        yield* refresh;
        expect(yield* facts).toStrictEqual(settled);
        yield* consent("renewal");
        yield* advance(leaseMs);
        yield* refresh;
        expect(yield* facts).toStrictEqual({
          ...settled,
          audits: 2,
          cursor: "page-2",
          lastSuccess: now + leaseMs,
          jobs: ["complete", "complete"],
        });
        expect((yield* askBank(bank)).calls).toBe(2);
      })
  );

  test.effect("reads one page at a time per Connection until the lease of the read ends", () =>
    Effect.gen(function* () {
      const { connected, heldRead, store, bank, advance } = yield* open;
      const first = yield* connected;
      const second = "10000000-0000-4000-8000-000000000099";
      store.rows(
        "INSERT INTO connection_accounts SELECT ?,connection_id,'account-two',grant_attempt_id FROM connection_accounts",
        second
      );
      store.rows(
        "INSERT INTO connection_refresh(account_id,grant_attempt_id) SELECT id,grant_attempt_id FROM connection_accounts WHERE id=?",
        second
      );
      store.rows(
        "INSERT INTO connection_synchronizations SELECT ?,?,grant_attempt_id,start_cursor,admitted_at_ms,expires_at_ms,offer_at_ms,state,NULL,NULL,NULL FROM connection_synchronizations",
        second,
        second
      );
      const now = yield* Clock.currentTimeMillis;
      const { release } = yield* heldRead(first);
      expect(
        store.rows("SELECT claim_until_ms FROM connection_synchronizations WHERE state='running'")
      ).toStrictEqual([{ claim_until_ms: now + leaseMs }]);
      yield* advance(leaseMs - 1);
      expect(yield* synchronize({ store, jobId: second })).toBe(503);
      expect(yield* synchronize({ store, jobId: first })).toBe(503);
      expect((yield* askBank(bank)).calls).toBe(1);
      expect(yield* release).toBe(204);
      store.rows(
        "UPDATE connection_synchronizations SET state='running',claim_token='lost',claim_until_ms=? WHERE id=?",
        now + leaseMs,
        second
      );
      expect(yield* synchronize({ store, jobId: second })).toBe(503);
      yield* advance(1);
      expect(yield* synchronize({ store, jobId: second })).toBe(204);
      expect((yield* askBank(bank)).calls).toBe(2);
      expect(
        store.rows("SELECT state,count(*) AS n FROM connection_synchronizations GROUP BY state")
      ).toStrictEqual([{ state: "complete", n: 2 }]);
    })
  );

  test.effect(
    "cancels for good a page whose Connection, cursor, job or grant changed meanwhile",
    () =>
      Effect.gen(function* () {
        const { connected, store, facts, consent, bank, advance } = yield* open;
        const jobId = yield* connected;
        yield* tellBank(bank, "release");
        yield* advance(1000);
        store.rows("UPDATE connection_refresh SET cursor='page-7',last_success_ms=7");
        store.rows("UPDATE connection_synchronizations SET start_cursor='page-7'");
        yield* consent("withdrawal");

        const cancels = Effect.fn(function* (
          { spoil, restore, cursor }: (typeof interruptions)[number],
          index: number
        ) {
          store.rows(
            `CREATE TRIGGER meanwhile AFTER UPDATE OF state ON connection_synchronizations WHEN NEW.state='running' BEGIN ${spoil}; END`
          );
          const cancelled = { ...nothing, lastSuccess: 7, jobs: ["cancelled"] };
          expect(yield* synchronize({ store, jobId })).toBe(204);
          expect((yield* askBank(bank)).calls).toBe(index + 1);
          expect(yield* facts).toStrictEqual({ ...cancelled, cursor });

          store.rows("DROP TRIGGER meanwhile");
          store.rows(restore);

          if (index === 0) yield* consent("renewal");
          expect(yield* synchronize({ store, jobId })).toBe(204);
          expect((yield* askBank(bank)).calls).toBe(index + 1);
          expect(yield* facts).toStrictEqual({ ...cancelled, cursor: "page-7" });
          store.rows("UPDATE connection_synchronizations SET state='pending'");
        });

        yield* Effect.forEach(interruptions, cancels, { discard: true });
      })
  );

  test.effect("replaces a read past its deadline and commits only the next refresh", () =>
    Effect.gen(function* () {
      const { connected, heldRead, store, facts, refresh, advance } = yield* open;
      const jobId = yield* connected;
      store.rows("UPDATE connection_synchronizations SET expires_at_ms=admitted_at_ms+1000");
      const { release } = yield* heldRead(jobId);
      yield* advance(999);
      yield* store.alarm;
      expect(yield* facts).toStrictEqual({ ...nothing, jobs: ["running"] });
      yield* advance(1);
      yield* store.alarm;
      expect(yield* facts).toStrictEqual({ ...nothing, jobs: ["cancelled"] });
      const rescheduled = (yield* Clock.currentTimeMillis) + leaseMs;
      expect(store.rows("SELECT next_refresh_ms FROM connection_refresh")).toStrictEqual([
        { next_refresh_ms: rescheduled },
      ]);
      expect(yield* release).toBe(204);
      expect(yield* facts).toStrictEqual({ ...nothing, jobs: ["cancelled"] });
      yield* advance(leaseMs);
      yield* refresh;
      yield* refresh;
      expect(yield* facts).toStrictEqual({
        ...once,
        cursor: "page-2",
        lastSuccess: yield* Clock.currentTimeMillis,
        jobs: ["complete"],
      });
    })
  );

  test.effect("commits a whole page or nothing, and refuses a page that does not advance", () =>
    Effect.gen(function* () {
      const { connected, store, facts, bank } = yield* open;
      const jobId = yield* connected;
      yield* tellBank(bank, "release");
      yield* tellBank(bank, "repeat");
      const pending = { ...nothing, cursor: "page-1", jobs: ["pending"] };
      store.rows("UPDATE connection_refresh SET cursor='page-1'");
      store.rows("UPDATE connection_synchronizations SET start_cursor='page-1'");
      expect(yield* synchronize({ store, jobId })).toBe(503);
      expect(yield* facts).toStrictEqual(pending);

      store.rows("UPDATE connection_refresh SET cursor='page-0'");
      store.rows("UPDATE connection_synchronizations SET start_cursor='page-0'");

      const rollsBack = Effect.fn(function* (write: string) {
        store.rows(
          `CREATE TRIGGER fail BEFORE ${write} BEGIN SELECT RAISE(ABORT,'unavailable'); END`
        );
        expect(yield* synchronize({ store, jobId })).toBe(503);
        expect(yield* facts).toStrictEqual({ ...pending, cursor: "page-0" });
        store.rows("DROP TRIGGER fail");
      });

      yield* rollsBack("INSERT ON audit_entries WHEN NEW.record_type='connection_synchronization'");
      yield* rollsBack("UPDATE ON connection_refresh");

      expect(yield* synchronize({ store, jobId })).toBe(204);

      const committed = {
        ...once,
        cursor: "page-1",
        lastSuccess: yield* Clock.currentTimeMillis,
        jobs: ["complete"],
      };

      expect(yield* facts).toStrictEqual(committed);
      expect(yield* synchronize({ store, jobId })).toBe(204);
      expect(yield* facts).toStrictEqual(committed);
    })
  );
});
