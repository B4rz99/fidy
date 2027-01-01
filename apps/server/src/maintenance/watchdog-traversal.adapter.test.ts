import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Config, Effect, Option, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { InProcessNamespace } from "~/test-support/in-process-objects.test-fixture";
import { localMiniflare } from "~/test-support/local-runtime";
import { native, workerManifest } from "~/test-support/user-store.test-fixture";
import { storeReadinessUrl } from "~/runtime/sqlite/sqlite-contract";
import { maintenanceName, watchdogUrl } from "./maintenance-contract";
import { Maintenance } from "./maintenance-runtime";
import { type OwnerReply, watchdogLedgerUrl, watchdogOwners } from "./watchdog.test-fixture";

const minuteMs = 60_000;

const probeMs = 1_000;

const measured = Effect.runSync(
  Config.String("FIDY_MEASURE_WATCHDOG").pipe(
    Config.option,
    Effect.map(Option.contains("1")),
    Effect.orDie
  )
);

const fixed = ["directory-v1", "pricing", "erasure-registry-v1"];

const user = (index: number): string =>
  `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const users = (first: number, last: number): ReadonlyArray<string> =>
  Array.from({ length: last - first + 1 }, (_, index) => user(first + index));

const register =
  "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<?) INSERT INTO lifetime_registry(user_id,registered_ms,recovery_seeded) SELECT printf('10000000-0000-4000-8000-%012d',x),1,? FROM n";

const deadlines =
  "INSERT INTO user_recovery SELECT user_id,'22530000-0000-4000-8000-000000000001',?,0 FROM lifetime_registry";

const counts =
  "SELECT cursor,halt,admitted,attempted,observed,failed,unknown,wraps FROM watchdog_progress";

type TickRequest = Readonly<{ method: "POST"; headers: Record<string, string> }>;

const tickRequest = (minute: number): TickRequest => ({
  method: "POST",
  headers: { "x-maintenance-scheduled-at": String(minute * minuteMs) },
});

const traversal = Effect.fn(function* (
  replies: Readonly<Record<string, OwnerReply>>,
  otherwise: OwnerReply = "healthy"
) {
  const owners = watchdogOwners((name) => replies[name] ?? otherwise);
  let starts = 0;

  const object = new InProcessNamespace(Maintenance, () => {
    starts += 1;

    return {
      CF_VERSION_METADATA: { id: "release" },
      SQLITE_STORE_CAPACITY_BYTES: "1000000000",
      DIRECTORY: owners.owner,
      PRICING: owners.owner,
      ERASURE: owners.owner,
      USER_STORE: owners.owner,
    };
  }).getByName(maintenanceName);

  yield* native(() => object.fetch(storeReadinessUrl));

  const tick = Effect.fnUntraced(function* (
    minute: number,
    stalls: number = 0,
    scheduled: number = minute
  ) {
    vi.setSystemTime(minute * minuteMs);
    owners.ledger.checked.length = 0;
    const answer = object.fetch(watchdogUrl, tickRequest(scheduled));

    if (stalls > 0) {
      yield* native(() => owners.stalled.atLeast(stalls));
      yield* native(() => vi.advanceTimersByTimeAsync(probeMs));
    }

    expect((yield* native(() => answer)).status).toBe(204);

    return [...owners.ledger.checked];
  });

  return {
    ...owners,
    object,
    tick,
    starts: (): number => starts,
    sql: (
      query: string,
      ...bindings: ReadonlyArray<string | number>
    ): ReadonlyArray<Record<string, SqlStorageValue>> =>
      object.storage.sql.exec(query, ...bindings).toArray(),
  };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: minuteMs });
});

afterEach(() => {
  vi.useRealTimers();
});

it.effect("checks the shared owners first and then only unseeded or overdue Users", () =>
  Effect.gen(function* () {
    const { tick, sql } = yield* traversal({}, "idle");
    sql(register, 7, 1);
    sql("UPDATE lifetime_registry SET recovery_seeded=0 WHERE user_id IN (?,?)", user(1), user(6));
    sql(
      "UPDATE lifetime_registry SET retired=1,erasure_reference='case' WHERE user_id IN (?,?)",
      user(5),
      user(6)
    );
    sql(deadlines, 12 * minuteMs);
    sql("DELETE FROM user_recovery WHERE user_id IN (?,?,?,?)", user(1), user(4), user(6), user(7));
    sql("UPDATE user_recovery SET due_ms=1 WHERE user_id IN (?,?)", user(3), user(5));

    expect(yield* tick(10)).toEqual([...fixed, user(1), user(3)]);
    expect(sql("SELECT user_id FROM user_recovery ORDER BY user_id")).toEqual([
      { user_id: user(2) },
      { user_id: user(5) },
    ]);
    expect(yield* tick(11)).toEqual(fixed.slice(1));
    expect(yield* tick(12)).toEqual([...fixed.slice(1), user(2)]);
  })
);

it.effect("continues from the retained cursor after a page of 256 Users and a restart", () =>
  Effect.gen(function* () {
    const { tick, sql, object, ledger } = yield* traversal({
      [user(1)]: "lost",
      [user(2)]: "failed",
    });

    sql(register, 258, 0);

    expect(yield* tick(10, 1)).toEqual([...fixed, ...users(1, 256)]);
    expect(ledger).toMatchObject({ peak: 5, aborted: 1 });
    expect(sql(counts)).toEqual([
      {
        cursor: user(256),
        halt: "capacity",
        admitted: 259,
        attempted: 259,
        observed: 257,
        failed: 1,
        unknown: 1,
        wraps: 0,
      },
    ]);

    object.evict();
    sql("INSERT INTO lifetime_registry(user_id) VALUES(?)", user(0));
    expect(yield* tick(11, 0, 10)).toEqual([]);
    expect(yield* tick(10, 0, 11)).toEqual([]);
    expect(yield* tick(11)).toEqual([...fixed, ...users(257, 258)]);
    expect(sql(counts)).toMatchObject([{ cursor: "", halt: "wrapped", wraps: 1 }]);
    expect((yield* tick(12, 2)).slice(0, 6)).toEqual([...fixed, ...users(0, 2)]);
  })
);

it.effect("covers 1,000 Users in five ticks while a stalled shared owner resets every tick", () =>
  Effect.gen(function* () {
    const replies = {
      "directory-v1": "held",
      [user(257)]: "healthy",
    } satisfies Record<string, OwnerReply>;

    const { tick, sql, starts } = yield* traversal(replies);
    sql(register, 1_000, 0);

    const ticks = yield* Effect.forEach(
      Array.from({ length: 10 }, (_, index) => index + 1),
      Effect.fnUntraced(function* (minute) {
        const checked = yield* tick(minute, minute);
        const [row] = sql("SELECT cursor,defer_fixed,halt FROM watchdog_progress");

        return { checked, row };
      })
    );

    expect(ticks.map(({ row }) => row)).toEqual(
      [2, 258, 514, 770, 0, 256, 512, 768, 0, 256].map((last) => ({
        cursor: last === 0 ? "" : user(last),
        defer_fixed: 1,
        halt: "cleanup",
      }))
    );
    expect(ticks.map(({ checked }) => checked.indexOf("directory-v1"))).toEqual([
      0, 256, 256, 256, 230, 256, 256, 256, 232, 256,
    ]);
    expect(starts()).toBe(10);

    replies[user(257)] = "held";
    expect(yield* tick(11, 11)).toEqual(users(257, 261));
  })
);

it.effect("attempts every one of 1,000 Users in each five ticks when the owners are healthy", () =>
  Effect.gen(function* () {
    const { tick, sql, ledger, starts } = yield* traversal({});
    sql(register, 1_000, 0);

    const ticks = yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7], (minute) => tick(minute));
    const attempted = ticks.map((checked) => checked.slice(fixed.length));

    expect(attempted.map((page) => page.length)).toEqual([256, 256, 256, 232, 256, 256, 256]);
    expect([0, 1, 2].map((from) => new Set(attempted.slice(from, from + 5).flat()).size)).toEqual([
      1_000, 1_000, 1_000,
    ]);
    expect(ledger.peak).toBe(5);
    expect(starts()).toBe(1);
  })
);

it.effect("stops admitting checks when a slow reply could outlast the tick", () =>
  Effect.gen(function* () {
    const { sql, object, ledger, stalled } = yield* traversal({}, "slow");
    sql(register, 300, 0);
    const answer = object.fetch(watchdogUrl, tickRequest(1));
    let ended = 0;

    const finished = answer.then(() => {
      ended = Number(vi.getMockedSystemTime());
    });

    yield* native(() => stalled.atLeast(1));
    const concurrent = yield* native(() => object.fetch(watchdogUrl, tickRequest(2)));
    expect(concurrent.status).toBe(204);
    yield* native(() => vi.advanceTimersByTimeAsync(minuteMs));
    yield* native(() => finished);
    expect(ended - minuteMs).toBe(54_450);
    expect(sql(counts)).toMatchObject([{ halt: "deadline", observed: 0, unknown: 257 }]);
    expect(ledger).toMatchObject({ peak: 5, aborted: 257 });
  })
);

const Observed = Schema.Struct({
  checked: Schema.Array(Schema.String),
  peak: Schema.Int,
  aborted: Schema.Int,
  rowsRead: Schema.Int,
});

const nativeTraversal = Effect.gen(function* () {
  vi.useRealTimers();
  const { modules } = yield* workerManifest("./maintenance/watchdog.test-fixture.ts");

  const manifest = {
    mainModule: "main.mjs",
    modules: {
      ...modules,
      "main.mjs": {
        type: "esm" as const,
        contents: 'export { WatchdogFixture } from "./index.mjs"; export default { fetch() {} };',
      },
    },
  };

  const runtime = yield* Effect.acquireRelease(
    Effect.sync((): Miniflare =>
      localMiniflare({
        unsafeInspectDurableObjects: true,
        workers: [
          {
            config: {
              type: "worker",
              name: "watchdog",
              compatibilityDate: "2026-09-08",
              compatibilityFlags: ["nodejs_compat"],
              manifest,
              exports: { WatchdogFixture: { type: "durable-object", storage: "sqlite" } },
              env: {
                MAINTENANCE: {
                  type: "durable-object",
                  worker: "watchdog",
                  exportName: "WatchdogFixture",
                },
                CF_VERSION_METADATA: { type: "version-metadata" },
                SQLITE_STORE_CAPACITY_BYTES: { type: "text", value: "1000000000" },
              },
            },
          },
        ],
      })
    ),
    (running) => native(() => running.dispose())
  );

  const objects = yield* native(() => runtime.getDurableObjectNamespace("MAINTENANCE", "watchdog"));

  const observe = (headers: Record<string, string>): Effect.Effect<typeof Observed.Type> =>
    native(() =>
      objects
        .getByName(maintenanceName)
        .fetch(watchdogLedgerUrl, { headers })
        .then((reply) => reply.json())
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Observed)), Effect.orDie);

  yield* observe({});

  const storage = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("watchdog", "WatchdogFixture", { name: maintenanceName })
  );

  const sql = (
    ...args: Parameters<typeof storage.exec>
  ): Effect.Effect<Awaited<ReturnType<typeof storage.exec>>> => native(() => storage.exec(...args));

  const tick = Effect.fnUntraced(function* (scenario: string, minute: number) {
    yield* sql("UPDATE watchdog_progress SET minute=-1");
    yield* observe({ "fixture-scenario": scenario });
    yield* Effect.tryPromise(() =>
      objects.getByName(maintenanceName).fetch(watchdogUrl, tickRequest(minute))
    ).pipe(Effect.exit);

    return yield* observe({});
  });

  return { sql, tick };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("reads few rows for idle Users and keeps its progress when workerd resets it", () =>
    Effect.gen(function* () {
      const { sql, tick } = yield* nativeTraversal;
      yield* sql(register, 2_000, 1);
      yield* sql(deadlines, 100 * minuteMs);

      const idle = yield* tick("healthy", 10);
      expect(idle.checked).toEqual(fixed);
      expect(idle.rowsRead).toBeGreaterThan(0);
      expect(idle.rowsRead).toBeLessThan(500);

      yield* sql("DELETE FROM user_recovery WHERE user_id<=?", user(3));
      yield* sql("UPDATE lifetime_registry SET recovery_seeded=0 WHERE user_id<=?", user(3));

      expect((yield* tick("held", 11)).checked).toEqual([...fixed, user(1), user(2)]);
      expect(yield* sql(counts)).toEqual([
        {
          cursor: user(2),
          halt: "cleanup",
          admitted: 5,
          attempted: 5,
          observed: 3,
          failed: 1,
          unknown: 1,
          wraps: 1,
        },
      ]);
      expect((yield* tick("healthy", 12)).checked).toEqual([...fixed, user(3)]);
    }).pipe(Effect.scoped)
  );

  test.effect.skipIf(!measured)(
    "halts a tick under sustained slow reply cleanup before its real deadline",
    () =>
      Effect.gen(function* () {
        const { sql, tick } = yield* nativeTraversal;
        yield* sql(register, 300, 0);
        const started = performance.now();
        const { peak, aborted, checked } = yield* tick("slow", 10);
        const elapsed = performance.now() - started;

        expect(elapsed).toBeGreaterThan(53_000);
        expect(elapsed).toBeLessThan(56_000);
        expect({ peak, aborted }).toEqual({ peak: 5, aborted: checked.length });
        expect(yield* sql(counts)).toMatchObject([
          { halt: "deadline", observed: 0, unknown: checked.length },
        ]);
      }).pipe(Effect.scoped)
  );
});
