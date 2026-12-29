import { it } from "@effect/vitest";
import { Clock, Effect, Exit, Layer, Logger, Predicate, Result } from "effect";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { TestClock } from "effect/testing";
import { describe, expect } from "vitest";
import { erasureStoreHistory } from "~/erasure-store/erasure-store";
import { maintenanceStoreHistory } from "~/maintenance/maintenance";
import {
  InProcessStorage,
  asDurableObjectStorage,
} from "~/test-support/in-process-storage.test-fixture";
import { userStoreHistory } from "~/user-store/user-store";
import { openSqliteStore, sqliteStoreLayer, withStoreCapacity } from "./sqlite";
import {
  type BaselinedStoreHistory,
  type StoreBaseline,
  StoreCapacity,
  type StoreCapacityEvidence,
  StoreCapacityUnavailable,
  type StoreHistory,
  type StoreMigration,
} from "./sqlite-contract";

type Storage = ReturnType<typeof asDurableObjectStorage>;

const first: StoreMigration = {
  version: 1,
  id: "first",
  statements: [
    "CREATE TABLE retained(id INTEGER PRIMARY KEY) STRICT",
    "INSERT INTO retained VALUES (41)",
  ],
};

const second: StoreMigration = {
  version: 2,
  id: "second",
  statements: [
    "ALTER TABLE retained ADD COLUMN label TEXT",
    { sql: "UPDATE retained SET label=?", bindings: ["preserved"] },
  ],
};

const third: StoreMigration = {
  version: 3,
  id: "third",
  statements: [
    "CREATE TABLE result(value INTEGER) STRICT",
    "INSERT INTO result SELECT id+1 FROM retained",
  ],
};

const user = (...steps: ReadonlyArray<StoreMigration>): StoreHistory => ({ owner: "user", steps });

const current = user(first, second, third);

const newStorage = (): Storage => asDurableObjectStorage(new InProcessStorage());

const rows = (storage: Storage, sql: string): ReadonlyArray<unknown> =>
  storage.database.query(sql).all();

const values = (storage: Storage, sql: string): ReadonlyArray<unknown> =>
  storage.database.query(sql).values().flat();

const versions = (storage: Storage): ReadonlyArray<unknown> =>
  values(storage, "SELECT version FROM store_migrations ORDER BY version");

const digestOf = (catalog: ReadonlyArray<unknown>): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(catalog)).digest("hex");

const attempts = (storage: Storage): ReadonlyArray<unknown> =>
  storage.database
    .query(
      "SELECT version,release,attempts,terminal FROM store_migration_attempts ORDER BY version,release"
    )
    .values();

const objects = (storage: Storage): ReadonlyArray<unknown> =>
  rows(
    storage,
    "SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'store_migration*' AND name NOT GLOB 'sqlite_*' ORDER BY type,name"
  );

type Contents = Readonly<
  Record<"objects" | "markers" | "retained" | "result", ReadonlyArray<unknown>>
>;

const contents = (storage: Storage): Contents => ({
  objects: objects(storage),
  markers: rows(storage, "SELECT * FROM store_migrations ORDER BY version"),
  retained: rows(storage, "SELECT * FROM retained"),
  result: rows(storage, "SELECT * FROM result"),
});

type Store = Layer.Success<ReturnType<typeof sqliteStoreLayer>>;

const inStore =
  (input: Parameters<typeof sqliteStoreLayer>[0]) =>
  <Value, Failure>(work: Effect.Effect<Value, Failure, Store>): Effect.Effect<Value, Failure> =>
    Layer.build(sqliteStoreLayer(input)).pipe(
      Effect.flatMap((store) => Effect.provideContext(work, store)),
      Effect.scoped
    );

const open = Effect.fnUntraced(function* (
  storage: Storage,
  history: StoreHistory | BaselinedStoreHistory,
  release: string = "release-1"
) {
  const logs: Array<unknown> = [];

  const logger = Logger.make(({ message }) => {
    logs.push(
      ...[message]
        .flat()
        .map((entry) => (Predicate.hasProperty(entry, "message") ? entry.message : entry))
    );
  });

  const outcome = yield* openSqliteStore(history, release).pipe(
    inStore({ storage, owner: history.owner, ceilingBytes: "1000000000" }),
    Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    Effect.result
  );

  return {
    answer: Result.match(outcome, { onSuccess: () => "opened", onFailure: ({ reason }) => reason }),
    logs,
  };
});

const failOn = (storage: Storage, pattern: RegExp, fail: () => Error): (() => void) => {
  const exec = storage.sql.exec.bind(storage.sql);

  Object.assign(storage.sql, {
    exec: (query: string, ...bindings: ReadonlyArray<SqlStorageValue>) => {
      if (pattern.test(query)) throw fail();

      return exec(query, ...bindings);
    },
  });

  return () => {
    Object.assign(storage.sql, { exec });
  };
};

const busy = (): Error =>
  Object.assign(new Error("synthetic busy storage"), { code: "SQLITE_BUSY" });

const baselineOf = Effect.fnUntraced(function* (
  history: StoreHistory,
  inserts: ReadonlyArray<string>
) {
  const storage = newStorage();
  yield* open(storage, history);

  const markers = storage.database
    .query<StoreBaseline["markers"][number], []>("SELECT * FROM store_migrations ORDER BY version")
    .all();

  const statements = storage.database
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'store_migration*' AND sql IS NOT NULL ORDER BY rowid"
    )
    .all()
    .map(({ sql }) => sql);

  return { markers, statements: [...statements, ...inserts] };
});

const currentRows = [
  "INSERT INTO retained VALUES (41,'preserved')",
  "INSERT INTO result VALUES (42)",
];

const migrationLog = (severity: "critical" | "warning"): string =>
  `fidy.operational component=sqlite operation=user state=migration-failed severity=${severity}`;

describe("store migrations", () => {
  it.effect("upgrades a skipped store through every missing step and keeps its rows", () =>
    Effect.gen(function* () {
      const storage = newStorage();
      yield* open(storage, user(first), "release-1");
      const upgraded = yield* open(storage, current, "release-3");

      expect(upgraded).toEqual({ answer: "opened", logs: [] });
      expect(rows(storage, "SELECT * FROM retained")).toEqual([{ id: 41, label: "preserved" }]);
      expect(values(storage, "SELECT value FROM result")).toEqual([42]);
      expect(rows(storage, "SELECT owner,version,id FROM store_migrations")).toEqual([
        { owner: "user", version: 1, id: "first" },
        { owner: "user", version: 2, id: "second" },
        { owner: "user", version: 3, id: "third" },
      ]);
      expect(attempts(storage)).toEqual([
        [1, "release-1", 1, 0],
        [2, "release-3", 1, 0],
        [3, "release-3", 1, 0],
      ]);
    })
  );

  it.effect("records the layout as the digest of the catalog in SQLite's own order", () =>
    Effect.gen(function* () {
      const storage = newStorage();
      storage.database.run("CREATE TABLE _cf_KV(key TEXT)");
      storage.database.run("CREATE TABLE _cf_METADATA(key TEXT)");
      storage.database.run("CREATE TABLE __miniflare_do_name (id INTEGER PRIMARY KEY, name TEXT)");

      const names = ["\u{1F600}", "～", "a", "B", "sqlitest"];

      const { answer } = yield* open(
        storage,
        user({
          version: 1,
          id: "ordered",
          statements: [
            ...names.map((name) => `CREATE TABLE "${name}"(id TEXT UNIQUE)`),
            'CREATE VIEW "C" AS SELECT 1',
            'CREATE INDEX "z" ON a(id)',
          ],
        })
      );

      const catalog = rows(
        storage,
        "SELECT type,name,sql FROM sqlite_schema WHERE name IN ('\u{1F600}','～','a','B','sqlitest','C','z') ORDER BY type,name"
      );

      expect(answer).toBe("opened");
      expect(catalog).toHaveLength(7);
      expect(values(storage, "SELECT layout FROM store_migrations")).toEqual([digestOf(catalog)]);
    })
  );

  it.effect.each([
    { baseline: "current", covered: current, inserts: currentRows, attempted: [1] },
    {
      baseline: "behind its history",
      covered: user(first),
      inserts: ["INSERT INTO retained VALUES (41)"],
      attempted: [1, 2, 3],
    },
    {
      baseline: "from an edited history",
      covered: user(first, { ...second, statements: ["CREATE TABLE stale(id INTEGER)"] }),
      inserts: [],
      attempted: [1, 2, 3],
    },
  ])(
    "ends like a replay when the baseline of a new store is $baseline",
    ({ covered, inserts, attempted }) =>
      Effect.gen(function* () {
        const replayed = newStorage();
        yield* open(replayed, current);
        const storage = newStorage();
        const baseline = yield* baselineOf(covered, inserts);
        const { answer } = yield* open(storage, { ...current, baseline });

        expect(answer).toBe("opened");
        expect(contents(storage)).toEqual(contents(replayed));
        expect(attempts(storage)).toEqual(attempted.map((version) => [version, "release-1", 1, 0]));
      })
  );

  it.effect("refuses a baseline that builds another layout and leaves the store empty", () =>
    Effect.gen(function* () {
      const storage = newStorage();
      const { markers, statements } = yield* baselineOf(current, currentRows);

      const { answer } = yield* open(storage, {
        ...current,
        baseline: { markers, statements: [...statements, "CREATE TABLE extra(id INTEGER)"] },
      });

      expect(answer).toBe("step_failed");
      expect(objects(storage)).toEqual([]);
      expect(versions(storage)).toEqual([]);
    })
  );

  it.effect("ends a release after one deterministic failure until a corrected release", () =>
    Effect.gen(function* () {
      const storage = newStorage();

      const broken = user(first, second, {
        ...third,
        statements: [...third.statements, "INSERT INTO absent VALUES(1)"],
      });

      const refused = yield* open(storage, broken);
      expect(refused).toEqual({ answer: "step_failed", logs: [migrationLog("critical")] });
      yield* TestClock.adjust("1 day");
      const restarted = yield* open(storage, broken);
      expect(restarted).toEqual({ answer: "attempt_refused", logs: [migrationLog("critical")] });
      expect(versions(storage)).toEqual([1, 2]);
      expect(values(storage, "SELECT label FROM retained")).toEqual(["preserved"]);
      expect(values(storage, "SELECT name FROM sqlite_schema WHERE name='result'")).toEqual([]);
      expect(attempts(storage).at(-1)).toEqual([3, "release-1", 1, 1]);

      expect((yield* open(storage, current, "release-2")).answer).toBe("opened");
      expect(values(storage, "SELECT value FROM result")).toEqual([42]);
    })
  );

  it.effect.each([
    { work: "step", baselined: false, version: 3, kept: [1, 2] },
    { work: "baseline", baselined: true, version: 1, kept: [] },
  ])(
    "tries a busy $work three times, one and then five minutes after each failure",
    ({ baselined, version, kept }) =>
      Effect.gen(function* () {
        const storage = newStorage();
        const clock = yield* Clock.Clock;
        let now = 0;

        const history = baselined
          ? { ...current, baseline: yield* baselineOf(current, currentRows) }
          : current;

        const heal = failOn(storage, /INSERT INTO result/u, () => {
          now += 5000;

          return busy();
        });

        const attempt = open(storage, history).pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeNanos: clock.currentTimeNanos,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) => clock.sleep(duration),
            currentTimeMillis: Effect.sync(() => now),
            currentTimeMillisUnsafe: () => now,
          })
        );

        const warned = [migrationLog("warning")];
        expect(yield* attempt).toEqual({ answer: "step_failed", logs: warned });
        now += 59_999;
        expect((yield* attempt).answer).toBe("attempt_refused");
        now += 1;
        expect((yield* attempt).answer).toBe("step_failed");
        now += 299_999;
        expect((yield* attempt).answer).toBe("attempt_refused");
        now += 1;
        expect((yield* attempt).answer).toBe("step_failed");
        now += 86_400_000;
        expect(yield* attempt).toEqual({ answer: "attempt_refused", logs: warned });
        expect(attempts(storage).at(-1)).toEqual([version, "release-1", 3, 0]);
        expect(versions(storage)).toEqual(kept);

        heal();
        expect((yield* open(storage, history, "release-2")).answer).toBe("opened");
        expect(values(storage, "SELECT value FROM result")).toEqual([42]);
      })
  );

  it.effect("runs no step whose attempt it could not record", () =>
    Effect.gen(function* () {
      const storage = newStorage();
      failOn(storage, /INSERT INTO store_migration_attempts/u, busy);

      expect((yield* open(storage, current)).answer).toBe("metadata_unavailable");
      expect(objects(storage)).toEqual([]);
      expect(versions(storage)).toEqual([]);
    })
  );

  it.effect.each([
    { store: "a new", applied: [] },
    { store: "a migrated", applied: [first] },
  ])("refuses $store store that holds a table no migration made", ({ applied }) =>
    Effect.gen(function* () {
      const storage = newStorage();

      if (applied.length > 0) yield* open(storage, user(...applied));

      storage.database.run("CREATE TABLE stranger(value INTEGER)");
      storage.database.run("INSERT INTO stranger VALUES (7)");
      const before = rows(storage, "SELECT name,sql FROM sqlite_schema");

      expect(yield* open(storage, current)).toEqual({
        answer: "layout_mismatch",
        logs: [migrationLog("critical")],
      });
      expect(values(storage, "SELECT value FROM stranger")).toEqual([7]);
      expect(rows(storage, "SELECT name,sql FROM sqlite_schema")).toEqual(before);
    })
  );

  it.effect.each([
    { release: "misses an applied version", answer: "invalid_history", steps: [first, third] },
    {
      release: "replaces an applied version",
      answer: "history_mismatch",
      steps: [first, { ...third, version: 2 }],
    },
    {
      release: "changes an applied step",
      answer: "history_mismatch",
      steps: [first, { ...second, statements: ["CREATE TABLE changed(id INTEGER)"] }, third],
    },
    {
      release: "knows fewer versions than the store",
      answer: "history_mismatch",
      steps: [first, second],
    },
  ])(
    "refuses a release that $release and leaves the store to its own release",
    ({ answer, steps }) =>
      Effect.gen(function* () {
        const storage = newStorage();
        yield* open(storage, current);
        const before = contents(storage);

        expect(yield* open(storage, user(...steps), "release-2")).toEqual({
          answer,
          logs: [migrationLog("critical")],
        });
        expect(contents(storage)).toEqual(before);
        expect((yield* open(storage, current)).answer).toBe("opened");
      })
  );

  it.effect.each([
    { owner: "maintenance", history: maintenanceStoreHistory, table: "lifetime_registry" },
    { owner: "erasure", history: erasureStoreHistory, table: "erasure_cases" },
  ])("initializes the $owner store under its own name", ({ owner, history, table }) =>
    Effect.gen(function* () {
      const storage = newStorage();

      expect((yield* open(storage, history)).answer).toBe("opened");
      expect(rows(storage, "SELECT owner,version,id FROM store_migrations")).toEqual(
        history.steps.map(({ version, id }) => ({ owner, version, id }))
      );
      expect(values(storage, `SELECT count(*) FROM ${table}`)).toEqual([0]);
    })
  );
});

const userId = "10000000-0000-4000-8000-000000000051";

const sessionId = "10000000-0000-4000-8000-000000000061";

const insertUser = `INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES('${userId}','CO','es-CO','America/Bogota',1000)`;

const userAt = (version: number): StoreHistory => ({
  owner: "user",
  steps: userStoreHistory.steps.filter((step) => step.version <= version),
});

type Evidence = Readonly<
  Record<"attestations" | "audit" | "receipt" | "sample", ReadonlyArray<unknown>>
>;

const evidence = (storage: Storage): Evidence => ({
  attestations: rows(
    storage,
    "SELECT id,transaction_id,kind,time_zone,interpretation_revision,created_at_ms FROM source_attestations"
  ),
  audit: rows(
    storage,
    "SELECT id,record_type,session_id,operation,outcome,occurred_at_ms FROM audit_entries"
  ),
  receipt: rows(storage, "SELECT * FROM canonical_receipt_parts"),
  sample: rows(storage, "SELECT * FROM ingest_sample_decisions"),
});

describe("User store history", () => {
  it.effect("carries a populated store across the Connection migration", () =>
    Effect.gen(function* () {
      const storage = newStorage();
      yield* open(storage, userAt(19));

      const digest = "a".repeat(64);
      storage.database.run(insertUser);

      for (const statement of [
        `INSERT INTO web_sessions VALUES('${sessionId}','pairing','${userId}',zeroblob(32),1000,601000,2000,7776001000,NULL)`,
        "INSERT INTO categories VALUES('category','Mercado',0)",
        `INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) VALUES('transaction','${userId}','11900','COP','outflow','category',1000,1000)`,
        `INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms) VALUES('attestation','${userId}','transaction','manual','CO','es-CO','America/Bogota','manual-1',1000)`,
        `INSERT INTO audit_entries(id,user_id,record_type,session_id,operation,outcome,occurred_at_ms) VALUES('audit','${userId}','session_call','${sessionId}','transactions.createTransaction','success',1000)`,
        `INSERT INTO canonical_request_receipts VALUES('${userId}','${digest}','operations.executeAtomicBatch','${digest}',1000,200,'1')`,
        `INSERT INTO canonical_receipt_parts VALUES('${userId}','${digest}',0,'{"part":true}')`,
        `INSERT INTO ingest_sample_decisions VALUES('candidate','${userId}',1,'digest','issuer','operator',1000,NULL,NULL,'rejected',NULL)`,
      ]) {
        storage.database.run(statement);
      }

      const before = evidence(storage);
      expect((yield* open(storage, userStoreHistory, "release-2")).answer).toBe("opened");
      expect(evidence(storage)).toEqual(before);
      expect(Object.values(before).map((kept) => kept.length)).toEqual([1, 1, 1, 1]);
      expect(rows(storage, "PRAGMA foreign_key_check")).toEqual([]);
      expect(
        rows(storage, "SELECT version,id FROM store_migrations WHERE version IN (19,20)")
      ).toEqual([
        { version: 19, id: "human-sample-review" },
        { version: 20, id: "user-connections" },
      ]);
      expect(versions(storage)).toHaveLength(userStoreHistory.steps.length);
    })
  );

  it.effect("widens consent history to WhatsApp grants without losing its guards", () =>
    Effect.gen(function* () {
      const storage = newStorage();
      yield* open(storage, userAt(42));

      const grant = (id: string, type: string): void => {
        storage.database.run(
          `INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('${id}','${userId}','${type}',1000)`
        );
      };

      const addresses = (): ReadonlyArray<unknown> =>
        values(storage, "SELECT user_id FROM forwarding_addresses");

      storage.database.run(insertUser);
      storage.database.run(
        `INSERT INTO consent_history(rowid,id,user_id,record_type,occurred_at_ms) VALUES(7,'grant','${userId}','processing_grant',1000)`
      );
      expect(() => grant("early", "whatsapp_grant")).toThrow("CHECK constraint failed");

      expect((yield* open(storage, userStoreHistory, "release-2")).answer).toBe("opened");
      grant("whatsapp", "whatsapp_grant");
      expect(rows(storage, "SELECT rowid,id,record_type FROM consent_history")).toEqual([
        { rowid: 7, id: "grant", record_type: "processing_grant" },
        { rowid: 8, id: "whatsapp", record_type: "whatsapp_grant" },
      ]);
      expect(
        values(
          storage,
          "SELECT name FROM sqlite_schema WHERE tbl_name='consent_history' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name"
        )
      ).toEqual([
        "consent_history_no_delete",
        "credential_consent_immutable",
        "granted_manual_pat",
        "granted_paired_pat",
        "issue_forwarding_address",
        "oauth_consent_per_decision",
        "revoked_pat_grant",
      ]);

      storage.database.run("DELETE FROM forwarding_addresses");
      grant("renewed", "processing_grant");
      expect(addresses()).toEqual([userId]);
      grant("again", "processing_grant");
      expect(addresses()).toEqual([userId]);
      expect(() => storage.database.run("DELETE FROM consent_history WHERE id='grant'")).toThrow(
        "consent_history_retention_required"
      );
    })
  );
});

type SizedStorage = Readonly<{ storage: Storage; resize: (bytes: number) => void }>;

const sized = (bytes: number): SizedStorage => {
  const storage = newStorage();
  let size = bytes;
  storage.database.run("CREATE TABLE writes(id INTEGER)");
  Object.defineProperty(storage.sql, "databaseSize", { get: () => size });

  return {
    storage,
    resize: (next): void => {
      size = next;
    },
  };
};

describe("store capacity", () => {
  it.effect.each(["user", "directory", "pricing", "maintenance", "erasure"] as const)(
    "names the %s store and its band on both sides of each limit",
    (owner) =>
      Effect.gen(function* () {
        const observe = (
          bytes: number,
          ceilingBytes: number
        ): Effect.Effect<StoreCapacityEvidence, StoreCapacityUnavailable> =>
          StoreCapacity.pipe(
            Effect.flatMap((capacity) => capacity.observe),
            inStore({
              storage: sized(bytes).storage,
              owner,
              ceilingBytes: String(ceilingBytes),
            })
          );

        const cases = [
          { bytes: 183_500, ceilingBytes: 262_144, band: "normal" },
          { bytes: 183_501, ceilingBytes: 262_144, band: "warning" },
          { bytes: 209_715, ceilingBytes: 262_144, band: "warning" },
          { bytes: 209_716, ceilingBytes: 262_144, band: "restricted" },
          { bytes: 699, ceilingBytes: 1000, band: "normal" },
          { bytes: 700, ceilingBytes: 1000, band: "warning" },
          { bytes: 799, ceilingBytes: 1000, band: "warning" },
          { bytes: 800, ceilingBytes: 1000, band: "restricted" },
        ];

        expect(
          yield* Effect.forEach(cases, ({ bytes, ceilingBytes }) => observe(bytes, ceilingBytes))
        ).toEqual(cases.map((expected) => ({ owner, ...expected })));
      })
  );

  it.effect.each([
    { mode: "growth", before: 100, after: 799, admitted: true },
    { mode: "growth", before: 799, after: 799, admitted: true },
    { mode: "growth", before: 799, after: 800, admitted: false },
    { mode: "growth", before: 800, after: 700, admitted: false },
    { mode: "required", before: 799, after: 1000, admitted: true },
    { mode: "required", before: 900, after: 1001, admitted: false },
    { mode: "required", before: 1100, after: 1100, admitted: true },
    { mode: "required", before: 1100, after: 1101, admitted: false },
  ] as const)(
    "answers $admitted to a $mode write from $before to $after of 1000 bytes",
    ({ mode, before, after, admitted }) =>
      Effect.gen(function* () {
        const { storage, resize } = sized(before);

        const exit = yield* Effect.gen(function* () {
          const sql = yield* SqliteClient;
          yield* sql`INSERT INTO writes VALUES (1)`;
          resize(after);
        }).pipe(
          withStoreCapacity(mode),
          inStore({ storage, owner: "user", ceilingBytes: "1000" }),
          Effect.exit
        );

        expect(exit).toStrictEqual(
          admitted ? Exit.void : Exit.fail(new StoreCapacityUnavailable())
        );
        expect(values(storage, "SELECT id FROM writes")).toEqual(admitted ? [1] : []);
      })
  );
});
