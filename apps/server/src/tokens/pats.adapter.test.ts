import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Exit, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { newId } from "~/secret-material/secret-material";
import {
  type NativeSubject,
  category,
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  makeSharedNativeTransactionJourney,
  nativeBrowserWrite,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import {
  type InProcessPlatform,
  inProcessPlatform,
} from "~/test-support/in-process-platform.test-fixture";
import {
  native,
  nativeTransactionReadPlatform,
  settledRows,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import { PATPairingDeviceCode, PATPairingId, PATPairingPublicCode } from "./model.pure";

const week = 604_800_000;

const reviewWindow = 600_000;

const wrongCode = "A".repeat(43);

const grant = { recipientLabel: "agent", scopes: ["read", "write"], lifetimeDays: 7 };

const purchase = {
  money: { amount: "25000.00", currency: "COP" },
  direction: "outflow",
  occurredAt: "2026-01-01T00:00:00Z",
  categoryId: category,
};

const objects: Array<InProcessPlatform["objects"]> = [];

const inProcess: typeof nativeTransactionReadPlatform = Effect.succeed(() =>
  Effect.map(inProcessPlatform, (platform) => {
    objects.push(platform.objects);

    return platform.runtime;
  })
);

afterAll(closeSharedNativeRuntimes);

const iso = (milliseconds: number): string => DateTime.formatIso(DateTime.makeUnsafe(milliseconds));

const answer = Effect.fn(function* (call: Effect.Effect<Response>) {
  const response = yield* call;
  const text = yield* native(() => response.text());

  return {
    status: response.status,
    text,
    body: yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text),
    remaining: response.headers.get("Fidy-Canonical-Remaining"),
  };
});

type Answer = ReturnType<typeof answer>;

const statusOf = ({ status }: Effect.Success<Answer>): number => status;

type Rows = Effect.Effect<ReadonlyArray<unknown>>;

type Bindings = ReadonlyArray<string | number>;

const Issued = Schema.Struct({
  bearer: Schema.String,
  pat: Schema.Struct({ shortId: Schema.String, expiresAt: Schema.String }),
});

const Pairing = Schema.Struct({
  pairingId: PATPairingId,
  publicCode: PATPairingPublicCode,
  privateDeviceCode: PATPairingDeviceCode,
});

const issuance = Effect.map(Clock.currentTimeMillis, (now) => ({
  requestId: newId(),
  grant: { ...grant, reviewExpiresAt: iso(now + week) },
}));

const world = Effect.fn(function* (platform: typeof nativeTransactionReadPlatform = inProcess) {
  const db = yield* makeSharedNativeTransactionJourney(platform);
  yield* grantProcessingForJourney(db);
  const [owner, other] = db.subjects;

  const sql = (query: string, ...bindings: Bindings): Rows =>
    native(() => db.exec(query, ...bindings));

  const directory = (query: string, ...bindings: Bindings): Rows =>
    native(() => db.directory.exec(query, ...bindings));

  const browser = (
    input: Parameters<ReturnType<typeof nativeBrowserWrite>>[1],
    subject: NativeSubject = owner
  ): Answer => answer(nativeBrowserWrite(db)(subject, input));

  const client = (path: string, input: Partial<{ bearer: string; body: unknown }>): Answer => {
    const headers = new Headers({ "content-type": "application/json" });

    if ("bearer" in input) headers.set("authorization", `Bearer ${input.bearer}`);

    const init =
      "body" in input
        ? { method: "POST", headers, body: JSON.stringify(input.body) }
        : { method: "GET", headers };

    return answer(native(() => db.send(new Request("https://api.fidyapp.com" + path, init))));
  };

  return {
    db,
    owner,
    other,
    sql,
    directory,
    browser,
    client,
    start: client("/pat-pairings", { body: grant }).pipe(
      Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Pairing)(body))
    ),
    claim: (
      { pairingId, privateDeviceCode }: typeof Pairing.Type,
      code: string = privateDeviceCode
    ): Answer => client("/pat-pairings/claim", { body: { pairingId, privateDeviceCode: code } }),
    issue: issuance.pipe(
      Effect.flatMap((body) => browser({ path: "/pats", method: "POST", body })),
      Effect.flatMap(({ body }) =>
        Schema.decodeUnknownEffect(Schema.Struct({ data: Issued }))(body)
      ),
      Effect.map(({ data }) => data)
    ),
    batch: (
      calls: ReadonlyArray<readonly [operation: string, payload: unknown]>,
      subject: NativeSubject = owner
    ): Answer =>
      browser(
        {
          path: "/operations/atomic-batch",
          method: "POST",
          body: {
            calls: calls.map(([operation, payload]) => ({
              callId: newId(),
              operation: "pats." + operation,
              input: { payload },
            })),
          },
        },
        subject
      ),
    seeded: Effect.fn(function* (scopes: ReadonlyArray<string>) {
      const token = `fin_${newId().slice(0, 8)}_${"s".repeat(43)}`;
      const current = yield* Clock.currentTimeMillis;
      yield* seedNativePAT({ db, userId: owner.user, token, scopes, current });

      return token;
    }),
    refill: (subject: NativeSubject): Effect.Effect<void> =>
      native(() => db.refillRequestBurst(subject.user)),
    rowsRead: userStoreOf(db.runtime)(owner.user).pipe(
      Effect.flatMap((store) => native(() => store.fetch("https://fixture.invalid/rows-read"))),
      Effect.flatMap((response) => native(() => response.json()))
    ),
    userAlarm: native(() =>
      Promise.all(objects.map(({ UserStore }) => UserStore.getByName(owner.user).runAlarm()))
    ),
    directoryAlarm: native(() =>
      Promise.all(objects.map(({ Directory }) => Directory.getByName("directory-v1").runAlarm()))
    ),
  };
});

const receiptsWithBearers = `SELECT text FROM (SELECT body AS text FROM canonical_request_receipts
  UNION ALL SELECT part FROM canonical_receipt_parts
  UNION ALL SELECT body FROM agent_operation_receipt_bodies) WHERE instr(text,'fin_')>0`;

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("GR-02 delivers the approved PAT once to its recipient", () =>
    Effect.gen(function* () {
      const { batch, claim, directory, owner, start } = yield* world();
      yield* directory("DELETE FROM bootstrap_admissions");
      const pairing = yield* start;
      expect(
        yield* directory(
          "SELECT substr(scope,1,6) AS scope,count(*) AS n FROM bootstrap_admissions WHERE scope='global' OR scope LIKE 'source:%' GROUP BY 1 ORDER BY 1"
        )
      ).toEqual([
        { scope: "global", n: 1 },
        { scope: "source", n: 1 },
      ]);

      const pending = yield* claim(pairing);
      expect(pending.status).toBe(202);
      expect(pending.body).toMatchObject({ status: "pending_approval", pollingIntervalSeconds: 5 });
      expect((yield* claim(pairing)).status).toBe(429);
      yield* directory("UPDATE pat_bootstrap SET last_poll_at_ms=NULL");
      const { pairingId } = pairing;

      const reviewed = yield* batch([["inspectPATPairing", { publicCode: pairing.publicCode }]]);
      expect(reviewed.status).toBe(200);
      expect(reviewed.text).not.toContain(pairing.privateDeviceCode);
      expect(reviewed.text).not.toContain("fin_");
      expect(reviewed.body).toMatchObject({
        data: { results: [{ output: { data: { pairingId, ...grant } } }] },
      });
      expect((yield* batch([["approvePATPairing", { pairingId }]])).status).toBe(200);
      expect((yield* claim(pairing, wrongCode)).status).toBe(400);
      const claimed = yield* claim(pairing);
      expect(claimed.status).toBe(200);
      const { bearer, pat } = yield* Schema.decodeUnknownEffect(Issued)(claimed.body);
      expect(bearer.startsWith(`fin_${pat.shortId}_`)).toBe(true);
      expect(
        yield* directory("SELECT user_id FROM pat_routes WHERE short_id=?", pat.shortId)
      ).toEqual([{ user_id: owner.user }]);
      const again = yield* claim(pairing);
      expect(again.status).toBe(400);
      expect(again.text).not.toContain("fin_");
    })
  );

  test.effect(
    "answers a poll at the longest interval without a write and deletes a pairing at its fifth wrong code",
    () =>
      Effect.gen(function* () {
        const { claim, directory, start } = yield* world();
        const pairing = yield* start;
        const remaining = directory("SELECT id FROM pat_bootstrap WHERE id=?", pairing.pairingId);
        yield* directory(
          "UPDATE pat_bootstrap SET minimum_poll_seconds=60,last_poll_at_ms=? WHERE id=?",
          yield* Clock.currentTimeMillis,
          pairing.pairingId
        );
        yield* directory(
          "CREATE TRIGGER no_poll_write BEFORE UPDATE ON pat_bootstrap BEGIN SELECT RAISE(ABORT,'written'); END"
        );
        expect((yield* claim(pairing)).status).toBe(429);
        yield* directory("DROP TRIGGER no_poll_write");

        const guess = Effect.map(claim(pairing, wrongCode), statusOf);
        expect(yield* Effect.all([guess, guess, guess, guess])).toEqual([400, 400, 400, 400]);
        expect(yield* remaining).toHaveLength(1);
        expect(yield* guess).toBe(400);
        expect(yield* remaining).toEqual([]);
        expect((yield* claim(pairing)).status).toBe(400);
      })
  );

  test.effect("discloses a manual PAT once and lists its stored metadata", () =>
    Effect.gen(function* () {
      const { browser, sql } = yield* world();
      const request = { path: "/pats", method: "POST", body: yield* issuance };
      const issued = yield* browser(request);
      expect(issued.status).toBe(200);

      const { data } = yield* Schema.decodeUnknownEffect(Schema.Struct({ data: Issued }))(
        issued.body
      );

      expect(data.bearer.startsWith("fin_")).toBe(true);
      const again = yield* browser(request);
      expect(again.status).toBe(409);
      expect(again.text).not.toContain("fin_");
      expect(yield* sql(receiptsWithBearers)).toEqual([]);

      const [stored] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ created: Schema.Finite, expires: Schema.Finite })])
      )(yield* sql("SELECT created_at_ms AS created,expires_at_ms AS expires FROM pats"));

      expect((yield* browser({ path: "/pats", method: "GET" })).body).toEqual({
        data: {
          pats: [
            {
              shortId: data.pat.shortId,
              recipientLabel: "agent",
              scopes: ["read", "write"],
              createdAt: iso(stored.created),
              expiresAt: iso(stored.expires),
              lastUsedAt: null,
            },
          ],
        },
        next: [],
      });
    })
  );

  test.effect("issues a manual PAT only within ten minutes of its review", () =>
    Effect.gen(function* () {
      const { browser, sql } = yield* world();
      const now = yield* Clock.currentTimeMillis;

      const reviewedAgo = (age: number): Answer =>
        browser({
          path: "/pats",
          method: "POST",
          body: { requestId: newId(), grant: { ...grant, reviewExpiresAt: iso(now + week - age) } },
        });

      const late = yield* reviewedAgo(reviewWindow + 1);
      expect(late.status).toBe(422);
      expect(late.text).not.toContain("fin_");
      expect(yield* sql("SELECT id FROM pats")).toEqual([]);
      expect((yield* reviewedAgo(reviewWindow / 2)).status).toBe(200);
    })
  );

  test.effect(
    "issues from a batch only as a whole, for a live session and within twelve routes",
    () =>
      Effect.gen(function* () {
        const { batch, db, directory, other, owner, sql } = yield* world();
        const call = ["createManualPAT", yield* issuance] as const;

        const routes = (user: string): Rows =>
          directory("SELECT count(*) AS n FROM pat_routes WHERE user_id=?", user);

        yield* native(() =>
          db.owner(other.user).exec("UPDATE web_sessions SET idle_expires_at_ms=created_at_ms")
        );
        expect((yield* batch([call], other)).status).toBe(401);
        expect(yield* routes(other.user)).toEqual([{ n: 0 }]);
        expect((yield* batch([call], { ...owner, bearer: "" })).status).toBe(401);
        expect(yield* routes(owner.user)).toEqual([{ n: 0 }]);

        const refused = yield* batch([call, ["approvePATPairing", { pairingId: newId() }]]);
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ error: { failedCallIndex: 1 } });
        expect(yield* sql("SELECT id FROM pats")).toEqual([]);

        const issued = yield* batch([call]);
        expect(issued.status).toBe(200);
        expect(issued.text).toContain('"bearer":"fin_');
        expect(yield* sql(receiptsWithBearers)).toEqual([]);
        const again = yield* batch([call]);
        expect(again.status).toBe(400);
        expect(again.text).not.toContain("fin_");

        yield* directory(
          "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10) INSERT INTO pat_routes SELECT lower(hex(randomblob(4))),?,'pat','route-'||x,? FROM n",
          owner.user,
          (yield* Clock.currentTimeMillis) + week
        );
        expect((yield* batch([["createManualPAT", yield* issuance]])).status).toBe(200);
        expect((yield* batch([["createManualPAT", yield* issuance]])).status).toBe(400);
        expect(yield* routes(owner.user)).toEqual([{ n: 12 }]);
      })
  );

  test.effect("GR-04 GR-05 preserves other Users’ PATs across individual and bulk revocation", () =>
    Effect.gen(function* () {
      const { browser, client, issue, other, owner, sql } = yield* world();
      const first = yield* issue;
      const second = yield* issue;
      const one = { path: "/pats/" + first.pat.shortId, method: "DELETE" };
      const list = { path: "/pats", method: "GET" };
      const peer = yield* browser({ path: "/pats", method: "POST", body: yield* issuance }, other);
      expect(peer.status).toBe(200);

      const { data } = yield* Schema.decodeUnknownEffect(Schema.Struct({ data: Issued }))(
        peer.body
      );

      const peerList = yield* browser(list, other);
      expect(peerList.status).toBe(200);
      expect(peerList.body).toMatchObject({ data: { pats: [{ shortId: data.pat.shortId }] } });
      expect(peerList.text).not.toContain("fin_");
      const live = sql("SELECT short_id FROM pats WHERE revoked_at_ms IS NULL");

      expect((yield* browser(one, other)).status).toBe(404);
      const activity = yield* browser({ path: one.path + "/activity", method: "GET" });
      expect(activity.status).toBe(200);
      expect(activity.text).not.toContain("fin_");
      const mine = yield* browser(list);
      expect(mine.status).toBe(200);
      expect(mine.text).not.toContain(data.pat.shortId);
      expect(mine.text).not.toContain("fin_");

      yield* sql(
        "INSERT INTO consent_history(user_id,record_type,grant_record_id,session_id,occurred_at_ms) VALUES(?,'processing_withdrawal',?,?,1)",
        owner.user,
        newId(),
        owner.session
      );
      expect((yield* browser(list)).status).toBe(401);
      expect((yield* browser(one)).status).toBe(200);
      expect(yield* live).toEqual([{ short_id: second.pat.shortId }]);
      expect((yield* browser(list, other)).body).toStrictEqual(peerList.body);
      const all = yield* browser({ path: "/pats", method: "DELETE" });
      expect(all.status).toBe(200);
      expect(all.body).toMatchObject({ data: { revokedCount: 1 } });
      expect(yield* live).toEqual([]);
      expect((yield* browser(list, other)).body).toStrictEqual(peerList.body);
      expect((yield* client("/categories", { bearer: first.bearer })).status).toBe(401);
      expect((yield* client("/categories", { bearer: second.bearer })).status).toBe(401);
      expect(
        yield* sql(
          "SELECT operation,count(*) AS n FROM audit_entries WHERE record_type='credential_call' AND operation<>'pats.createManualPAT' GROUP BY operation ORDER BY operation"
        )
      ).toEqual([
        { operation: "pats.getPATActivity", n: 1 },
        { operation: "pats.listPATs", n: 1 },
        { operation: "pats.revokeAllPATs", n: 1 },
        { operation: "pats.revokePAT", n: 1 },
      ]);
    })
  );

  test.effect("neither revokes nor uses a PAT when the audit entry cannot be written", () =>
    Effect.gen(function* () {
      const { browser, client, issue, sql } = yield* world();
      const { bearer, pat } = yield* issue;
      const create = client("/transactions", { bearer, body: purchase });

      const state = sql(
        "SELECT last_used_at_ms AS used,revoked_at_ms AS revoked,(SELECT count(*) FROM transactions) AS transactions,(SELECT count(*) FROM consent_history WHERE record_type='pat_revocation') AS revocations FROM pats"
      );

      yield* sql(
        "CREATE TRIGGER no_audit BEFORE INSERT ON audit_entries WHEN NEW.record_type='credential_call' BEGIN SELECT RAISE(IGNORE); END"
      );
      expect((yield* browser({ path: "/pats/" + pat.shortId, method: "DELETE" })).status).toBe(503);
      expect((yield* create).status).toBe(503);
      expect(yield* state).toEqual([
        { used: null, revoked: null, transactions: 0, revocations: 0 },
      ]);
      yield* sql("DROP TRIGGER no_audit");

      expect((yield* create).status).toBe(201);

      const [stored] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([Schema.Struct({ used: Schema.Finite })])
      )(yield* state);

      expect((yield* browser({ path: "/pats", method: "GET" })).body).toMatchObject({
        data: {
          pats: [{ shortId: pat.shortId, expiresAt: pat.expiresAt, lastUsedAt: iso(stored.used) }],
        },
      });
    })
  );

  test.effect(
    "charges no refused PAT call and fails a read whose scope is lost while it runs",
    () =>
      Effect.gen(function* () {
        const { client, seeded, sql } = yield* world();
        const bearer = yield* seeded(["read", "write"]);
        const reader = yield* seeded(["read"]);
        expect(yield* client("/transactions", { bearer: reader, body: purchase })).toMatchObject({
          status: 403,
          remaining: "50",
        });
        expect(yield* client("/transactions", { bearer, body: {} })).toMatchObject({
          status: 400,
          remaining: "50",
        });

        const read = Effect.map(
          Effect.all([client("/categories", { bearer }), client("/transactions", { bearer })]),
          (answers) => answers.map(statusOf)
        );

        yield* sql(
          "CREATE TRIGGER lost_scope AFTER INSERT ON audit_entries WHEN NEW.record_type='request_admission' BEGIN UPDATE pats SET scopes_json='[\"write\"]'; END"
        );
        expect(yield* read).toEqual([503, 503]);
        expect(yield* sql("SELECT id FROM audit_entries WHERE outcome='accepted'")).toEqual([]);
        yield* sql("DROP TRIGGER lost_scope");
        expect(yield* read).toEqual([200, 200]);
      })
  );

  test.effect(
    "limits each Web session to ten pairing reviews per ten minutes, malformed codes included",
    () =>
      Effect.gen(function* () {
        const { browser, other, owner, refill, sql } = yield* world();

        const review = Effect.fn(function* (subject: NativeSubject) {
          yield* refill(subject);

          const { status } = yield* browser(
            { path: "/pats/pairings/inspect", method: "POST", body: { publicCode: "malformed" } },
            subject
          );

          return status;
        });

        const reviews = (count: number): Effect.Effect<Array<number>, Schema.SchemaError> =>
          Effect.all(Array.from({ length: count }, () => review(owner)));

        const before = yield* Clock.currentTimeMillis;
        expect(yield* reviews(11)).toEqual([...Array.from({ length: 10 }, () => 400), 429]);
        const after = yield* Clock.currentTimeMillis;
        expect(
          yield* sql(
            "SELECT id FROM pat_review_events WHERE expires_at_ms BETWEEN ? AND ?",
            before + reviewWindow,
            after + reviewWindow
          )
        ).toHaveLength(10);
        expect(yield* review(other)).toBe(400);
        yield* sql(
          "UPDATE pat_review_events SET expires_at_ms=? WHERE id IN(SELECT id FROM pat_review_events LIMIT 2)",
          after
        );
        expect(yield* reviews(3)).toEqual([400, 400, 429]);
      })
  );

  test.effect(
    "expires PATs and unclaimed pairings with one Consent record each, or not at all",
    () =>
      Effect.gen(function* () {
        const { batch, client, directory, directoryAlarm, issue, owner, sql, start, userAlarm } =
          yield* world();

        const { bearer, pat } = yield* issue;
        const kept = yield* issue;
        const { pairingId } = yield* start;
        const { pairingId: abandoned } = yield* start;
        expect((yield* batch([["approvePATPairing", { pairingId }]])).status).toBe(200);
        yield* directory("UPDATE pat_bootstrap SET expires_at_ms=1 WHERE id=?", abandoned);
        yield* directoryAlarm;
        expect(
          yield* directory("SELECT id FROM pat_bootstrap WHERE id IN(?,?)", abandoned, pairingId)
        ).toEqual([{ id: pairingId }]);

        const now = yield* Clock.currentTimeMillis;
        yield* sql(
          "UPDATE pats SET created_at_ms=issued_at_ms-1,expires_at_ms=? WHERE short_id=?",
          now,
          pat.shortId
        );
        yield* sql("UPDATE pat_pairings SET expires_at_ms=?", now);
        yield* sql("INSERT INTO canonical_request_buckets VALUES('user:expired',1)");
        yield* sql(
          "INSERT INTO pat_review_events(session_id,expires_at_ms) VALUES(?1,1),(?1,?2)",
          owner.session,
          now + reviewWindow
        );
        yield* sql(
          "INSERT INTO canonical_request_receipts SELECT ?1,printf('%064d',column1),'live',printf('%064d',0),column1,200,NULL FROM (VALUES(1),(?2))",
          owner.user,
          now
        );

        const state = sql(
          "SELECT (SELECT group_concat(short_id) FROM pats WHERE revoked_at_ms IS NULL) AS live,(SELECT state FROM pat_pairings) AS pairing,(SELECT count(*) FROM consent_history WHERE record_type='pat_revocation') AS revocations"
        );

        const unchanged = yield* state;

        const failsWithout = Effect.fn(function* (write: string) {
          yield* sql(`CREATE TRIGGER blocked BEFORE ${write} BEGIN SELECT RAISE(IGNORE); END`);
          expect(Exit.isFailure(yield* Effect.exit(userAlarm))).toBe(true);
          expect(yield* state).toEqual(unchanged);
          yield* sql("DROP TRIGGER blocked");
        });

        yield* failsWithout("INSERT ON consent_history WHEN NEW.pat_id IS NOT NULL");
        yield* failsWithout("UPDATE ON pat_pairings");
        yield* userAlarm;
        yield* userAlarm;
        expect(yield* state).toEqual([
          { live: kept.pat.shortId, pairing: "revoked_unclaimed", revocations: 2 },
        ]);
        expect(
          yield* sql(
            "SELECT record_type AS type,reason,session_id AS session FROM consent_history WHERE pairing_id=? OR pat_id=(SELECT id FROM pats WHERE short_id=?) ORDER BY reason",
            pairingId,
            pat.shortId
          )
        ).toEqual([
          { type: "pat_grant", reason: null, session: owner.session },
          { type: "pat_revocation", reason: "pat-approved-unclaimed-expiry", session: null },
          { type: "pat_revocation", reason: "pat-fixed-lifetime-expiry", session: null },
        ]);
        expect(
          yield* sql(
            "SELECT (SELECT group_concat(subject) FROM canonical_request_buckets) AS bucket,(SELECT group_concat(expires_at_ms) FROM pat_review_events) AS review,(SELECT group_concat(accepted_at_ms) FROM canonical_request_receipts) AS receipt"
          )
        ).toEqual([
          {
            bucket: "user:" + owner.user,
            review: String(now + reviewWindow),
            receipt: String(now),
          },
        ]);
        expect((yield* client("/categories", { bearer })).status).toBe(401);
      })
  );

  test.effect("revokes an expired PAT when the real alarm fires", () =>
    Effect.gen(function* () {
      const { db, issue, owner, sql } = yield* world(nativeTransactionReadPlatform);
      yield* issue;
      yield* sql("UPDATE pats SET created_at_ms=0,expires_at_ms=1");
      const store = yield* userStoreOf(db.runtime)(owner.user);
      yield* native(() => store.fetch(ownerCheckUrl, { method: "POST" }));
      expect(
        yield* settledRows(
          store,
          "SELECT reason FROM consent_history WHERE record_type='pat_revocation'"
        )
      ).toEqual([{ reason: "pat-fixed-lifetime-expiry" }]);
    })
  );

  test.effect("shows the fifty newest calls of one PAT without reading its whole history", () =>
    Effect.gen(function* () {
      const { browser, rowsRead, seeded, sql } = yield* world(nativeTransactionReadPlatform);
      const shortId = (yield* seeded(["read"])).slice(4, 12);
      yield* seeded(["read"]);
      const now = yield* Clock.currentTimeMillis;
      yield* sql(
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<4000) INSERT INTO audit_entries(record_type,id,user_id,pat_id,operation,outcome,occurred_at_ms) SELECT 'credential_call',short_id||x,user_id,id,CASE short_id WHEN ? THEN 'transactions.listTransactions' ELSE 'categories.listCategories' END,CASE x%2 WHEN 0 THEN 'accepted' ELSE 'rejected' END,?-x*1000 FROM n,pats",
        shortId,
        now
      );
      yield* rowsRead;
      const activity = yield* browser({ path: `/pats/${shortId}/activity`, method: "GET" });
      const cost = yield* rowsRead;
      expect(cost).toBeGreaterThan(0);
      expect(cost).toBeLessThan(500);
      expect(activity.body).toMatchObject({
        data: {
          hasMore: true,
          entries: Array.from({ length: 50 }, (_, index) => ({
            operation: "transactions.listTransactions",
            outcome: index % 2 === 0 ? "rejected" : "succeeded",
            occurredAt: iso(now - (index + 1) * 1000),
          })),
        },
      });
    })
  );
});
