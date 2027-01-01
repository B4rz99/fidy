import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterAll, expect } from "vitest";
import {
  type NativeSubject,
  category,
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  makeSharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { inProcessUserPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  type Call,
  type Journey,
  batch,
  edit,
  initialize,
  issuePAT,
  readDocument,
  readView,
  session,
  storedDashboards,
  widgetId,
} from "./journey.test-fixture";

afterAll(closeSharedNativeRuntimes);

const journey = makeSharedNativeTransactionJourney(inProcessUserPlatform).pipe(
  Effect.tap(grantProcessingForJourney)
);

const rename = (title: string): Parameters<Call>[0] => edit({ op: "set-title", title });

const removeMissing = { op: "remove-widget", widgetId: widgetId(9) };

const initializeDashboard = "dashboard.initializeDashboard";

const applyEdit = "dashboard.applyDashboardEdit";

const uninitialized = { status: 404, body: { error: { code: "dashboard_uninitialized" } } };

const acceptedCalls = (
  { owner }: Journey,
  { user }: NativeSubject
): Effect.Effect<ReadonlyArray<unknown>> =>
  native(() =>
    owner(user).exec(
      "SELECT operation,pat_id IS NOT NULL AND pat_id=(SELECT id FROM pats) AS own,count(*) AS calls FROM audit_entries WHERE operation IN ('dashboard.initializeDashboard','operations.executeAtomicBatch') AND outcome IN ('accepted','success') GROUP BY 1,2 ORDER BY 1"
    )
  );

const withdrawConsent = Effect.fn(function* (
  { owner }: Journey,
  { user, session: sessionId }: NativeSubject
) {
  const insert =
    "INSERT INTO consent_history(id,user_id,record_type,grant_record_id,session_id,occurred_at_ms) VALUES";

  yield* native(() =>
    owner(user).exec(
      `${insert}('withdrawal',?,'processing_withdrawal',(SELECT id FROM consent_history WHERE record_type='processing_grant'),?,2)`,
      user,
      sessionId
    )
  );
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("retains one User's edited Dashboard through later initializations and reads", () =>
    Effect.gen(function* () {
      const db = yield* journey;
      const [alice, bob] = db.subjects;
      const call = session(db)(alice);
      expect(yield* call(readDocument)).toMatchObject(uninitialized);
      expect(yield* call(readView)).toMatchObject(uninitialized);

      const initialized = yield* call(initialize);
      expect(initialized).toMatchObject({ status: 200, body: { data: { title: "Tablero" } } });
      expect(yield* call(readDocument)).toEqual(initialized);
      expect(yield* session(db)(bob)(readDocument)).toMatchObject(uninitialized);

      const renamed = yield* call(rename("Casa"));
      expect(renamed).toMatchObject({ status: 200, body: { data: { title: "Casa" } } });
      expect(yield* call(initialize)).toEqual(renamed);
      expect(yield* call(batch([initializeDashboard]))).toMatchObject({
        status: 200,
        body: { data: { results: [{ output: renamed.body }] } },
      });
      yield* native(() => db.refillRequestBurst(alice.user));

      const paths = [
        "/dashboard/catalog",
        "/quota",
        "/subscription/offers",
        "/subscription/upgrade-url",
      ];

      const reads = yield* Effect.forEach(paths, (path) => call({ method: "GET", path }));
      expect(reads.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
      expect(yield* call(readDocument)).toEqual(renamed);
      expect(yield* native(() => db.exec(storedDashboards))).toEqual([{ revision: 2 }]);
    })
  );

  test.effect(
    "initializes on the first edit and keeps it apart from recurring plans and Users",
    () =>
      Effect.gen(function* () {
        const db = yield* journey;
        const [alice, bob] = db.subjects;
        const call = session(db)(alice);
        const plans = { method: "GET", path: "/recurring-plans?month=2024-02" };
        expect(yield* call(rename("Casa"))).toMatchObject({
          status: 200,
          body: { data: { title: "Casa", layout: { children: [{ weight: 1 }, { weight: 1 }] } } },
        });

        const saved = yield* call({
          method: "POST",
          path: "/recurring-plans/edits",
          body: {
            expectedRevision: 0,
            edit: {
              kind: "create",
              id: widgetId(1),
              plan: {
                name: "Arriendo",
                kind: "expense",
                currency: "COP",
                amountMode: "fixed",
                money: { amount: "10", currency: "COP" },
                firstDate: "2024-01-31",
                frequency: "monthly",
                timeZone: "America/Bogota",
              },
            },
          },
        });

        expect(saved.status).toBe(200);
        const planned = yield* call(plans);
        yield* session(db)(bob)(rename("Oficina"));
        const renamed = yield* call(rename("Hogar"));
        expect(renamed).toMatchObject({ body: { data: { title: "Hogar" } } });
        expect(yield* call(readDocument)).toEqual(renamed);
        expect(planned).toMatchObject({ body: { data: { document: { revision: 1 } } } });
        expect(yield* call(plans)).toEqual(planned);
        expect(yield* session(db)(bob)(readDocument)).toMatchObject({
          body: { data: { title: "Oficina" } },
        });
      })
  );

  test.effect(
    "refuses a batch whose second child cannot change the Dashboard and keeps none of it",
    () =>
      Effect.gen(function* () {
        const db = yield* journey;
        const [alice] = db.subjects;
        const call = session(db)(alice);

        const refusal = { failedCallIndex: 1, operation: applyEdit };

        const secondChange = batch(
          [initializeDashboard],
          [applyEdit, { op: "set-title", title: "Dos" }]
        );

        const missingWidget = batch([initializeDashboard], [applyEdit, removeMissing]);

        expect(yield* call(secondChange)).toMatchObject({
          status: 400,
          body: { error: { ...refusal, code: "validation_failed" } },
        });
        expect(yield* call(readDocument)).toMatchObject(uninitialized);
        expect(yield* call(missingWidget)).toMatchObject({
          status: 400,
          body: { error: { ...refusal, code: "not_found" } },
        });
        expect(yield* call(readDocument)).toMatchObject(uninitialized);
      })
  );

  test.effect(
    "refuses a session bound to another User without revealing or changing anything",
    () =>
      Effect.gen(function* () {
        const db = yield* journey;
        const [alice, bob] = db.subjects;
        const own = yield* session(db)(alice)(rename("Secreto"));
        const foreign = session(db)({ ...bob, session: alice.session });

        const replies = yield* Effect.forEach([readDocument, readView, rename("Robado")], foreign);

        expect(replies.map(({ status }) => status)).toEqual([401, 401, 401]);
        replies.forEach(({ body }) => {
          expect(body).not.toHaveProperty("data");
        });
        expect(yield* session(db)(alice)(readDocument)).toEqual(own);
        expect(yield* session(db)(bob)(readDocument)).toMatchObject(uninitialized);
      })
  );

  test.effect("admits each PAT only to the Dashboard operations of its capability", () =>
    Effect.gen(function* () {
      const db = yield* journey;
      const [alice] = db.subjects;
      const reader = yield* issuePAT(db, alice, ["read"]);
      const writer = yield* issuePAT(db, alice, ["write"]);
      const dashboard = yield* issuePAT(db, alice, ["dashboard"]);

      const payload = {
        money: { amount: "12", currency: "COP" },
        direction: "outflow",
        categoryId: category,
        occurredAt: "2024-02-29T18:00:00Z",
      };

      const capture = { method: "POST", path: "/transactions", body: payload };
      const scopeMissing = { status: 403, body: { error: { code: "scope_missing" } } };
      expect(yield* reader.call(readDocument)).toMatchObject(uninitialized);
      expect(yield* reader.call(initialize)).toMatchObject(scopeMissing);
      expect(yield* reader.call(rename("Casa"))).toMatchObject(scopeMissing);
      expect(yield* writer.call(initialize)).toMatchObject(scopeMissing);
      expect(yield* dashboard.call(capture)).toMatchObject(scopeMissing);
      expect(
        yield* dashboard.call(
          batch([initializeDashboard], ["transactions.createTransaction", payload])
        )
      ).toMatchObject({ body: { error: { code: "scope_missing" } } });
      expect(yield* reader.call(readDocument)).toMatchObject(uninitialized);
      expect(
        yield* native(() => db.exec("SELECT count(*) AS movements FROM transactions"))
      ).toEqual([{ movements: 0 }]);
      expect((yield* dashboard.call(initialize)).status).toBe(200);
      expect((yield* reader.call(readDocument)).status).toBe(200);
    })
  );

  test.effect("audits every accepted PAT initialization and refuses one it cannot audit", () =>
    Effect.gen(function* () {
      const db = yield* journey;
      const [alice] = db.subjects;
      const { call } = yield* issuePAT(db, alice, ["read", "dashboard"]);
      yield* native(() =>
        db.exec(
          "CREATE TRIGGER lose_audit BEFORE INSERT ON audit_entries WHEN NEW.operation='dashboard.initializeDashboard' AND NEW.record_type<>'request_admission' BEGIN SELECT RAISE(IGNORE); END"
        )
      );
      expect((yield* call(initialize)).status).toBe(503);
      expect((yield* call(batch([initializeDashboard]))).status).toBe(503);
      expect((yield* session(db)(alice)(initialize)).status).toBe(503);
      expect(yield* native(() => db.exec(storedDashboards))).toEqual([]);
      expect(yield* acceptedCalls(db, alice)).toEqual([]);

      yield* native(() => db.exec("DROP TRIGGER lose_audit"));
      expect((yield* call(initialize)).status).toBe(200);
      expect((yield* call(initialize)).status).toBe(200);
      expect((yield* call(batch([initializeDashboard]))).status).toBe(200);
      expect(yield* acceptedCalls(db, alice)).toEqual([
        { operation: initializeDashboard, own: 1, calls: 3 },
        { operation: "operations.executeAtomicBatch", own: 1, calls: 1 },
      ]);
    })
  );

  test.effect("initializes nothing for a User who withdrew Consent", () =>
    Effect.gen(function* () {
      const db = yield* journey;
      const [alice] = db.subjects;
      const { call } = yield* issuePAT(db, alice, ["dashboard"]);
      yield* withdrawConsent(db, alice);
      const withdrawn = { status: 403, body: { error: { code: "user_action_required" } } };
      expect((yield* session(db)(alice)(initialize)).status).toBe(401);
      expect((yield* session(db)(alice)(batch([initializeDashboard]))).status).toBe(401);
      expect(yield* call(initialize)).toMatchObject(withdrawn);
      expect(yield* call(batch([initializeDashboard]))).toMatchObject(withdrawn);
      expect(yield* native(() => db.exec(storedDashboards))).toEqual([]);
      expect(yield* acceptedCalls(db, alice)).toEqual([]);
    })
  );
});
