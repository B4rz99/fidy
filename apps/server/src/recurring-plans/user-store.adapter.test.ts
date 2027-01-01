import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Option, Schema } from "effect";
import { afterAll, expect } from "vitest";
import {
  category,
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  makeSharedNativeTransactionJourney,
  nativeBrowserWrite,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativeTransactionReadPlatform,
  settledCount,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import type { RecurringEdit, RecurringPlanInput } from "./model.pure";

afterAll(closeSharedNativeRuntimes);

const day = 86_400_000;

const uuid = (index: number): string =>
  `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const settings: typeof RecurringPlanInput.Encoded = {
  name: "Energía 💡",
  kind: "expense",
  currency: "COP",
  amountMode: "fixed",
  money: { amount: "80000", currency: "COP" },
  frequency: "monthly",
  firstDate: "2017-01-15",
  timeZone: "America/Bogota",
  counterparty: "Compañía de energía 💡",
};

const storedPlan = JSON.stringify(settings);

type Edit = typeof RecurringEdit.Encoded;

const createPlan = (id: number): Edit => ({ kind: "create", id: uuid(id), plan: settings });

const fulfill = (id: number, date: string): Edit => ({
  kind: "fulfill",
  fulfillment: {
    id: uuid(id),
    planId: uuid(0),
    date,
    actualDate: date,
    money: { amount: "80000", currency: "COP" },
    settled: true,
  },
});

type Journey = Effect.Success<ReturnType<typeof makeSharedNativeTransactionJourney>>;

type Agent = Readonly<{ db: Journey; token: string }>;

const connectAgent = Effect.fn(function* (db: Journey, shortId: string) {
  const token = `fin_${shortId}_${"p".repeat(43)}`;
  const current = yield* Clock.currentTimeMillis;
  const userId = db.subjects[0].user;
  yield* seedNativePAT({ db, userId, token, scopes: ["read", "write"], current });

  return { db, token };
});

type Write = Readonly<{ key: string; body: unknown }>;

const agentRequest = (token: string, path: string, write: Option.Option<Write>): Request => {
  const url = "https://api.fidyapp.com" + path;
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };

  return Option.match(write, {
    onNone: () => new Request(url, { headers }),
    onSome: ({ key, body }) =>
      new Request(url, {
        method: "POST",
        headers: { ...headers, "Fidy-Retry-Key": key },
        body: JSON.stringify(body),
      }),
  });
};

const call = Effect.fn(function* ({ db, token }: Agent, path: string, write?: Write) {
  const response = yield* native(() =>
    db.send(agentRequest(token, path, Option.fromUndefinedOr(write)))
  );

  return { status: response.status, body: yield* native(() => response.text()) };
});

const editsPath = "/recurring-plans/edits";

const seedPlans = Effect.fn(function* (db: Journey, user: string, plans: number) {
  const owner = db.owner(user);
  yield* native(() =>
    owner.exec(
      `INSERT INTO user_documents VALUES(?,'recurring-plan','{"excludedTransactionIds":[],"suggestions":[]}',1)`,
      user
    )
  );
  yield* native(() =>
    owner.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<?)
       INSERT INTO recurring_plans SELECT ?,printf('30000000-0000-4000-8000-%012d',i),i,'[]',NULL FROM n`,
      plans - 1,
      user
    )
  );
  yield* native(() =>
    owner.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<99)
       INSERT INTO recurring_plan_revisions
       SELECT user_id,id,i,date('2017-01-01','+'||i||' months'),? FROM recurring_plans CROSS JOIN n`,
      storedPlan
    )
  );
});

const takeRowsRead = (
  store: Effect.Success<ReturnType<ReturnType<typeof userStoreOf>>>
): Effect.Effect<number, Schema.SchemaError> =>
  native(() =>
    store.fetch("https://fixture.invalid/rows-read").then((response) => response.json())
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Int)));

const completed = Array.from({ length: 20 }, () => ({ date: "2025-10-15", status: "completed" }));

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("commits an audited edit once per retry key and only for its User", () =>
    Effect.gen(function* () {
      const db = yield* makeSharedNativeTransactionJourney(nativeTransactionReadPlatform);
      yield* grantProcessingForJourney(db);
      const [alice] = db.subjects;
      const agent = yield* connectAgent(db, "planedit");

      const rows = (sql: string): ReturnType<typeof native<Awaited<ReturnType<Journey["exec"]>>>> =>
        native(() => db.exec(sql));

      const create = Effect.fn(function* (id: number, expectedRevision: number) {
        const response = yield* nativeBrowserWrite(db)(alice, {
          path: editsPath,
          method: "POST",
          body: { expectedRevision, edit: createPlan(id) },
        });

        expect(response.status).toBe(200);
      });

      yield* create(0, 0);

      const payment = {
        key: "monthly-payment",
        body: { expectedRevision: 1, edit: fulfill(900, "2025-02-15") },
      };

      const marks = rows("SELECT id FROM recurring_plan_fulfillments");
      const receipts = rows("SELECT operation FROM canonical_request_receipts");
      const charges = rows("SELECT units FROM commercial_allowance_consumptions");

      const audits = rows(
        "SELECT record_type,outcome FROM audit_entries WHERE pat_id IS NOT NULL ORDER BY record_type"
      );

      yield* rows(
        "CREATE TRIGGER lose_audit BEFORE INSERT ON audit_entries WHEN NEW.record_type='credential_call' BEGIN SELECT RAISE(ABORT,'lost audit'); END"
      );
      expect((yield* call(agent, editsPath, payment)).status).toBe(503);
      expect(yield* Effect.all([marks, receipts, charges, audits])).toStrictEqual([[], [], [], []]);
      yield* rows("DROP TRIGGER lose_audit");

      const original = yield* call(agent, editsPath, payment);
      expect(original.status).toBe(200);
      yield* create(1, 2);
      expect(yield* call(agent, editsPath, payment)).toStrictEqual(original);
      expect(yield* marks).toStrictEqual([{ id: uuid(900) }]);
      expect(yield* receipts).toHaveLength(1);
      expect(yield* charges).toStrictEqual([{ units: 1 }]);
      expect(yield* audits).toStrictEqual([
        { record_type: "credential_call", outcome: "accepted" },
        { record_type: "credential_call", outcome: "accepted" },
        { record_type: "request_admission", outcome: null },
      ]);
      expect(yield* rows("SELECT id FROM transactions")).toStrictEqual([]);

      const path = "/recurring-plans?month=2025-02";
      const foreign = yield* native(() => db.browser(1, path));
      expect(yield* native(() => foreign.json())).toMatchObject({
        data: { document: { revision: 0, plans: [], fulfillments: [] }, occurrences: [] },
      });

      expect((yield* call(agent, path)).status).toBe(200);
      yield* rows("UPDATE pats SET revoked_at_ms=created_at_ms");
      expect((yield* call(agent, path)).status).toBe(401);
      expect((yield* native(() => db.browser(0, path))).status).toBe(200);
      yield* rows("UPDATE web_sessions SET revoked_at_ms=created_at_ms");
      expect((yield* native(() => db.browser(0, path))).status).toBe(401);
    })
  );

  test.effect("replays full-size answers byte for byte until their receipts expire", () =>
    Effect.gen(function* () {
      const db = yield* makeSharedNativeTransactionJourney(nativeTransactionReadPlatform);
      yield* grantProcessingForJourney(db);
      const [alice] = db.subjects;
      const agent = yield* connectAgent(db, "planfull");
      yield* seedPlans(db, alice.user, 100);

      const single = {
        key: "full-edit",
        body: { expectedRevision: 1, edit: fulfill(900, "2025-02-15") },
      };

      const batch = {
        key: "full-batch",
        body: {
          calls: [
            {
              callId: uuid(990),
              operation: "recurringPlans.applyRecurringEdit",
              input: {
                payload: { expectedRevision: 2, edit: fulfill(901, "2025-03-15") },
              },
            },
          ],
        },
      };

      const replayed = Effect.fn(function* (path: string, write: typeof single | typeof batch) {
        const original = yield* call(agent, path, write);
        const again = yield* call(agent, path, write);
        expect(original.status).toBe(200);
        expect(new TextEncoder().encode(original.body).length).toBeGreaterThan(2_000_000);
        expect(again.status).toBe(200);
        expect(again.body === original.body).toBe(true);
      });

      yield* replayed(editsPath, single);
      yield* replayed("/operations/atomic-batch", batch);

      const parts = yield* native(() =>
        db.exec(
          `SELECT operation,count(*)>1 AS several,min(length(part))>0 AS filled,max(length(CAST(part AS BLOB)))<1000000 AS bounded
           FROM canonical_request_receipts JOIN canonical_receipt_parts USING(user_id,retry_key_digest) GROUP BY operation ORDER BY operation`
        )
      );

      expect(parts).toStrictEqual([
        { operation: "operations.executeAtomicBatch", several: 1, filled: 1, bounded: 1 },
        { operation: "recurringPlans.applyRecurringEdit", several: 1, filled: 1, bounded: 1 },
      ]);

      yield* native(() =>
        db.exec("UPDATE canonical_request_receipts SET accepted_at_ms=accepted_at_ms-?", day)
      );
      expect((yield* native(() => db.checkWork(alice.user))).status).toBe(204);
      const store = yield* userStoreOf(db.runtime)(alice.user);
      yield* settledCount(0)(store, "SELECT 1 FROM canonical_request_receipts");
      expect(
        yield* native(() => db.exec("SELECT position FROM canonical_receipt_parts"))
      ).toStrictEqual([]);

      expect((yield* call(agent, editsPath, single)).status).toBe(400);
      expect(
        yield* native(() => db.exec("SELECT id FROM recurring_plan_fulfillments ORDER BY id"))
      ).toStrictEqual([{ id: uuid(900) }, { id: uuid(901) }]);
    })
  );

  test.effect("reads a compact workspace without scanning the User's Transactions", () =>
    Effect.gen(function* () {
      const db = yield* makeSharedNativeTransactionJourney(nativeTransactionReadPlatform);
      yield* grantProcessingForJourney(db);
      const [alice] = db.subjects;
      yield* seedPlans(db, alice.user, 20);
      yield* native(() =>
        db.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<3999)
           INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,occurred_at_ms,created_at_ms)
           SELECT printf('20000000-0000-4000-8000-%012d',i),?,CASE WHEN i<200 THEN '80000' ELSE '7' END,'COP','outflow','Tienda',?,
             CASE WHEN i<200 THEN unixepoch('2025-01-15T15:00:00Z','+'||(i/20)||' months') ELSE unixepoch('2025-01-01')+i*7200 END*1000,0 FROM n`,
          alice.user,
          category
        )
      );
      yield* native(() =>
        db.exec(
          `INSERT INTO recurring_plan_fulfillments
           SELECT user_id,id,printf('30000000-0000-4000-8000-%012d',position%20),position,day,day,'80000','COP',1,0,id
           FROM (SELECT user_id,id,row_number() OVER (ORDER BY id)-1 AS position,date(occurred_at_ms/1000,'unixepoch') AS day
             FROM transactions WHERE amount='80000')`
        )
      );

      const store = yield* userStoreOf(db.runtime)(alice.user);

      const rowsRead = takeRowsRead(store);

      yield* rowsRead;

      const response = yield* native(() =>
        db.browser(0, "/recurring-plans?month=2025-10&view=compact")
      );

      const reads = yield* rowsRead;
      expect(yield* native(() => response.json())).toMatchObject({
        data: {
          invalidFulfillmentIds: [],
          occurrences: completed,
        },
      });
      expect(reads).toBeGreaterThanOrEqual(200);
      expect(reads).toBeLessThanOrEqual(4_000);
    })
  );
});
