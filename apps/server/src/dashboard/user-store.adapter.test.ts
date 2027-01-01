import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { UtcTimestamp } from "~/kernel/time.pure";
import {
  type NativeSubject,
  category,
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  makeSharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativeCapacityPlatform,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import {
  type Call,
  type EncodedWidget,
  type Journey,
  batch,
  edit,
  initialize,
  issuePAT,
  readDocument,
  readView,
  session,
  showWidgets,
  shownResults,
  storedDashboards,
  widgetId,
} from "./journey.test-fixture";

afterAll(closeSharedNativeRuntimes);

const ceiling = 4 * 1024 * 1024;

const journey = makeSharedNativeTransactionJourney(nativeCapacityPlatform, String(ceiling)).pipe(
  Effect.tap(grantProcessingForJourney)
);

const initializeDashboard = "dashboard.initializeDashboard";

const addList = (index: number): Parameters<Call>[0] =>
  edit({
    op: "add-widget",
    widget: { id: widgetId(index), type: "transaction-list", limit: 5 },
    at: "bottom",
  });

const Created = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) });

const capture = (
  call: Call,
  facts: Readonly<{ amount: string; notes: string; occurredAt: string }>
): Effect.Effect<string> =>
  call({
    method: "POST",
    path: "/transactions",
    body: {
      money: { amount: facts.amount, currency: "USD" },
      direction: "outflow",
      categoryId: category,
      occurredAt: facts.occurredAt,
      notes: facts.notes,
    },
  }).pipe(
    Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Created)(body)),
    Effect.orDie,
    Effect.map(({ data }) => data.id)
  );

const Calculated = Schema.Struct({
  data: Schema.Struct({
    context: Schema.Struct({ calculatedAt: Schema.toCodecJson(UtcTimestamp) }),
  }),
});

const serverNow = (call: Call): Effect.Effect<DateTime.Utc> =>
  call(readView).pipe(
    Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Calculated)(body)),
    Effect.orDie,
    Effect.map(({ data }) => data.context.calculatedAt)
  );

const dailyOutflows = (
  results: Effect.Success<ReturnType<typeof shownResults>>
): ReadonlyArray<ReadonlyArray<string>> =>
  results.flatMap((result) =>
    "buckets" in result
      ? result.buckets.map(({ key, moneyGroups }) => [
          key.kind === "day" ? key.date : key.kind,
          ...moneyGroups.map(({ outflow }) => outflow.amount),
        ])
      : []
  );

const metric: EncodedWidget = {
  id: widgetId(1),
  type: "custom-metric",
  label: "Total",
  aggregation: "sum",
  period: "last-30-days",
};

const dayChart: EncodedWidget = {
  id: widgetId(2),
  type: "spending-chart",
  groupBy: "day",
  period: "last-30-days",
};

const search: EncodedWidget = {
  id: widgetId(3),
  type: "transaction-list",
  limit: 5,
  search: "PIÑA",
};

const fillStore = Effect.fn(function* (db: Journey, { user }: NativeSubject) {
  const owner = yield* userStoreOf(db.runtime)(user);

  const size = native(() =>
    owner.fetch("https://fixture.invalid/database-size").then((response) => response.json())
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Int)), Effect.orDie);

  const before = yield* size;
  expect(before).toBeLessThan(ceiling * 0.7);
  yield* native(() => db.exec("CREATE TABLE storage_pressure (padding BLOB)"));
  yield* native(() =>
    db.exec(
      "INSERT INTO storage_pressure VALUES(zeroblob(CAST(? AS INTEGER)))",
      ceiling * 0.85 - before
    )
  );
  const after = yield* size;
  expect(after).toBeGreaterThanOrEqual(ceiling * 0.8);
  expect(after).toBeLessThan(ceiling);
});

const retained = (db: Journey): Effect.Effect<ReadonlyArray<unknown>> =>
  native(() =>
    db.exec(
      "SELECT (SELECT count(*) FROM user_documents) AS dashboards,(SELECT count(*) FROM audit_entries WHERE outcome='accepted') AS accepted,(SELECT count(*) FROM commercial_allowance_consumptions) AS charges,(SELECT count(*) FROM canonical_request_receipts) AS receipts"
    )
  );

const bogota = DateTime.zoneMakeNamedUnsafe("America/Bogota");

const localDate = (instant: DateTime.Utc): string =>
  instant.pipe(DateTime.setZone(bogota), DateTime.formatIsoDate);

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "persists one document through concurrent initializations, edits and a refused batch",
    () =>
      Effect.gen(function* () {
        const db = yield* journey;
        const [alice, bob] = db.subjects;
        const call = session(db)(alice);
        const both = { concurrency: 2 } as const;
        const [first, second] = yield* Effect.all([call(initialize), call(initialize)], both);
        expect(first.status).toBe(200);
        expect(second).toEqual(first);

        const edits = yield* Effect.all([call(addList(1)), call(addList(2))], both);
        expect(edits.map(({ status }) => status)).toEqual([200, 200]);
        const stored = yield* call(readDocument);
        expect(stored).toHaveProperty("body.data.layout.children.length", 4);
        expect(yield* native(() => db.exec(storedDashboards))).toEqual([{ revision: 3 }]);

        const refused = yield* session(db)(bob)(
          batch(
            [initializeDashboard],
            ["dashboard.applyDashboardEdit", { op: "set-title", title: "Dos" }]
          )
        );

        expect(refused).toMatchObject({ status: 400, body: { error: { failedCallIndex: 1 } } });
        expect(yield* session(db)(bob)(readDocument)).toMatchObject({ status: 404 });
        expect(yield* call(readDocument)).toEqual(stored);
      })
  );

  test.effect(
    "finds notes whatever their case and shows exact Money before or after a Correction",
    () =>
      Effect.gen(function* () {
        const db = yield* journey;
        const [alice] = db.subjects;
        const call = session(db)(alice);
        yield* showWidgets(db)(alice, [metric, dayChart, search]);
        const now = yield* serverNow(call);
        const oldDay = DateTime.subtract(now, { days: 5 });
        const newDay = DateTime.subtract(now, { days: 3 });
        const amount = "9007199254740993.15";

        const id = yield* capture(call, {
          amount,
          notes: "Café con piña",
          occurredAt: DateTime.formatIso(oldDay),
        });

        yield* capture(call, {
          amount: "0.1",
          notes: "Arepa",
          occurredAt: DateTime.formatIso(oldDay),
        });

        const constant = [
          { moneyGroups: [{ outflow: { amount: "9007199254740993.25", currency: "USD" } }] },
          {},
          { transactions: [{ id, money: { amount, currency: "USD" } }] },
        ];

        const before = [[localDate(oldDay), "9007199254740993.25"]];

        const after = [
          [localDate(oldDay), "0.1"],
          [localDate(newDay), amount],
        ];

        const original = yield* shownResults(call);
        expect(original).toMatchObject(constant);
        expect(dailyOutflows(original)).toEqual(before);

        const correction = {
          method: "PUT",
          path: `/transactions/${id}`,
          body: { expectedRevision: 0, changes: { occurredAt: DateTime.formatIso(newDay) } },
        };

        const [corrected, during] = yield* Effect.all([call(correction), shownResults(call)], {
          concurrency: 2,
        });

        expect(corrected.status).toBe(200);
        expect(during).toMatchObject(constant);
        expect([before, after]).toContainEqual(dailyOutflows(during));
        expect(dailyOutflows(yield* shownResults(call))).toEqual(after);
      })
  );

  test.effect("rolls back the write of a PAT that is revoked while it commits", () =>
    Effect.gen(function* () {
      const db = yield* journey;
      const [alice] = db.subjects;
      const { call } = yield* issuePAT(db, alice, ["read", "dashboard"]);
      yield* native(() =>
        db.exec(
          "CREATE TRIGGER revoke_during_commit BEFORE UPDATE OF last_used_at_ms ON pats BEGIN UPDATE pats SET revoked_at_ms=issued_at_ms WHERE id=OLD.id; END"
        )
      );
      expect((yield* call(initialize)).status).toBe(503);
      expect((yield* call(batch([initializeDashboard]))).status).toBe(503);
      expect(yield* retained(db)).toEqual([
        { dashboards: 0, accepted: 0, charges: 0, receipts: 0 },
      ]);
      yield* native(() => db.exec("DROP TRIGGER revoke_during_commit"));
      expect((yield* call(initialize)).status).toBe(200);
    })
  );

  test.effect("replays accepted PAT writes near the storage limit and refuses new ones", () =>
    Effect.gen(function* () {
      const db = yield* journey;
      const [alice] = db.subjects;
      const { retry } = yield* issuePAT(db, alice, ["dashboard"]);
      const single = retry("single")(initialize);
      const batched = retry("batch")(batch([initializeDashboard]));
      const originals = [yield* single, yield* batched];
      expect(originals.map(({ status }) => status)).toEqual([200, 200]);
      yield* fillStore(db, alice);
      expect([yield* single, yield* batched]).toEqual(originals);
      expect((yield* retry("new")(addList(1))).status).toBe(503);
      expect((yield* retry("new-batch")(batch([initializeDashboard]))).status).toBe(503);
      expect(yield* retained(db)).toMatchObject([{ dashboards: 1, charges: 2, receipts: 2 }]);
      expect(yield* native(() => db.exec(storedDashboards))).toEqual([{ revision: 1 }]);
    })
  );
});
