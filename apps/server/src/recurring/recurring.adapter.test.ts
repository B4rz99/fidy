import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import { categoryIds } from "~/categories/model.pure";
import {
  closeSharedNativeRuntimes,
  makeSharedNativeTransactionJourney,
  nativeBrowserWrite,
} from "~/test-support/financial-user-store.test-fixture";
import { native, nativePurgePlatform, userStoreOf } from "~/test-support/user-store.test-fixture";

afterAll(closeSharedNativeRuntimes);

const hour = 3_600_000;

const day = 24 * hour;

const json = (response: Response): Effect.Effect<unknown> => native(() => response.json());

type Store = Effect.Success<ReturnType<ReturnType<typeof userStoreOf>>>;

const scheduledAlarm = (
  store: Store,
  instant: number
): ReturnType<typeof native<Awaited<ReturnType<Store["fetch"]>>>> =>
  native(() =>
    store.fetch("https://fixture.invalid/user-alarm", {
      headers: { "fixture-clock": String(instant) },
    })
  );

const openJourney = Effect.fn(function* () {
  const db = yield* makeSharedNativeTransactionJourney(nativePurgePlatform);
  const [alice] = db.subjects;
  const store = yield* userStoreOf(db.runtime)(alice.user);

  yield* native(() =>
    db.exec(
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',0)",
      alice.user
    )
  );

  const capture = Effect.fn(function* (occurredAt: string) {
    const response = yield* nativeBrowserWrite(db)(alice, {
      path: "/transactions",
      method: "POST",
      body: {
        money: { amount: "42000", currency: "COP" },
        direction: "outflow",
        counterparty: "Netflix",
        categoryId: categoryIds.viajes,
        occurredAt,
      },
    });

    expect(response.status).toBe(201);
  });

  const number = (sql: string): Effect.Effect<number, Schema.SchemaError> =>
    native(() => db.exec(sql)).pipe(
      Effect.flatMap(([row]) => Schema.decodeUnknownEffect(Schema.Finite)(row?.value))
    );

  const list = (index: number, query = ""): Effect.Effect<Response> =>
    native(() => db.browser(index, "/recurring-series" + query));

  const scheduled = native(() =>
    store.fetch("https://fixture.invalid/storage").then((response) => response.json())
  );

  const runAlarm = (instant: number): ReturnType<typeof scheduledAlarm> =>
    scheduledAlarm(store, instant);

  return { db, alice, runAlarm, capture, number, list, scheduled };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("schedules evaluation after the first capture and repairs a later alarm", () =>
    Effect.gen(function* () {
      const { db, alice, capture, number, scheduled } = yield* openJourney();
      yield* capture("2025-01-05T15:00:00.000Z");
      yield* capture("2025-02-05T15:00:00.000Z");
      const first = yield* number("SELECT min(created_at_ms) AS value FROM transactions");
      expect(yield* scheduled).toMatchObject({ alarm: first + hour });

      const bucket = yield* number("SELECT virtual_at_ms AS value FROM canonical_request_buckets");

      const check = native(() => db.checkWork(alice.user));
      expect(yield* check).toStrictEqual({ status: 204, repaired: "1" });
      expect(yield* scheduled).toMatchObject({ alarm: bucket + 60_000 });
      expect(yield* check).toStrictEqual({ status: 204, repaired: "0" });
      expect(yield* scheduled).toMatchObject({ alarm: bucket + 60_000 });

      const accepted = first + 30_000 - day;
      yield* native(() =>
        db.exec(
          "INSERT INTO canonical_request_receipts VALUES(?,?,'budgets.createBudget',?,?,201,'{}')",
          alice.user,
          "a".repeat(64),
          "b".repeat(64),
          accepted
        )
      );
      expect(yield* check).toStrictEqual({ status: 204, repaired: "1" });
      expect(yield* scheduled).toMatchObject({ alarm: accepted + day });
    })
  );

  test.effect("publishes captured charges on the alarm and serves them to their User only", () =>
    Effect.gen(function* () {
      const { db, alice, runAlarm, capture, number, list } = yield* openJourney();

      yield* Effect.forEach(
        ["2025-01-05T15:00:00.000Z", "2025-02-05T15:00:00.000Z", "2025-03-05T15:00:00.000Z"],
        capture
      );
      const due = (yield* number("SELECT min(created_at_ms) AS value FROM transactions")) + hour;

      const alarm = yield* runAlarm(due);
      expect(alarm.status).toBe(204);

      const published = yield* list(0);
      expect(published.status).toBe(200);
      expect(yield* json(published)).toMatchObject({
        data: {
          series: [
            {
              counterparty: "Netflix",
              money: { amount: "42000", currency: "COP" },
              firstOccurredAt: "2025-01-05T15:00:00.000Z",
              lastOccurredAt: "2025-03-05T15:00:00.000Z",
              categoryId: categoryIds.viajes,
            },
          ],
          evaluation: {
            kind: "current",
            asOf: DateTime.formatIso(DateTime.makeUnsafe(due)),
          },
        },
      });

      yield* native(() =>
        db.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<32)
           INSERT INTO recurring_series(user_id,id,currency,counterparty_key,series_json,evidence_json,reference_json,valid)
           SELECT user_id,printf('40000000-0000-4000-8000-%012d',i),currency,'a'||i,
             json_set(series_json,'$.id',printf('40000000-0000-4000-8000-%012d',i),'$.counterparty','A'||i),
             evidence_json,reference_json,1 FROM recurring_series CROSS JOIN n`
        )
      );

      const Page = Schema.Struct({
        data: Schema.Struct({
          series: Schema.Array(Schema.Struct({ counterparty: Schema.String })),
          cursor: Schema.String,
        }),
      });

      const first = yield* list(0).pipe(
        Effect.flatMap(json),
        Effect.flatMap(Schema.decodeUnknownEffect(Page))
      );

      expect(first.data.series).toHaveLength(32);

      const last = yield* list(0, "?cursor=" + encodeURIComponent(first.data.cursor));
      const rest = yield* json(last);
      expect(rest).toMatchObject({ data: { series: [{ counterparty: "Netflix" }] } });
      expect(rest).not.toHaveProperty("data.cursor");
      expect((yield* list(0, "?cursor=unreadable")).status).toBe(400);

      const foreign = yield* list(1);
      expect(yield* json(foreign)).toMatchObject({
        data: { series: [], evaluation: { kind: "not-evaluated" } },
      });

      const [stored] = yield* native(() =>
        db.exec("SELECT id FROM transactions ORDER BY occurred_at_ms LIMIT 1")
      );

      const id = yield* Schema.decodeUnknownEffect(Schema.String)(stored?.id);

      const correction = yield* nativeBrowserWrite(db)(alice, {
        path: "/transactions/" + id,
        method: "PUT",
        body: { expectedRevision: 0, changes: { counterparty: "Otro comercio" } },
      });

      expect(correction.status).toBe(200);
      const updating = yield* list(0);
      expect(yield* json(updating)).toMatchObject({
        data: { evaluation: { kind: "updating" } },
      });
    })
  );
});
