import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { NodeFileSystem } from "@effect/platform-node";
import { Effect, FileSystem, Schema } from "effect";
import * as fc from "fast-check";

const [baseline, source] = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* Effect.all([
      fs.readFileString("apps/server/src/user-store/internal/store-baseline.generated.json"),
      fs.readFileString("apps/server/src/user-store/user-store.ts"),
    ]);
  }).pipe(Effect.provide(NodeFileSystem.layer))
);

const schema = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ statements: Schema.Array(Schema.String) }))
)(baseline);

const tables = schema.statements.filter((sql) =>
  /^CREATE (TABLE|INDEX) transaction_projection_(bucket|digit|leaf|state)/u.test(sql)
);

const triggers = schema.statements.filter((sql) =>
  sql.startsWith("CREATE TRIGGER transaction_projection_leaf_")
);

const original = [
  ...source.matchAll(/\x60(CREATE TRIGGER transaction_projection_leaf_[^\x60]*)\x60/gu),
].map((match) => Schema.decodeUnknownSync(Schema.String)(match[1]));

const migration = new URL(
  "../apps/server/src/user-store/internal/signed-buckets.ts",
  import.meta.url
);

const { signedProjectionBuckets } = Schema.decodeUnknownSync(
  Schema.Struct({ signedProjectionBuckets: Schema.Array(Schema.String) })
)(await import(migration.href));

type Fact = Readonly<{
  id: number;
  time: number;
  amount: string;
  currency: string;
  direction: string;
  category: string;
}>;

type Total = { count: number; maximum: bigint; sum: bigint };

const minute = 60;

const day = 86400;

const milliseconds = 1000;

const minuteMs = minute * milliseconds;

const dayMs = day * milliseconds;

const precision = 4;

const database = (ddl: readonly string[]): DatabaseSync => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });

  db.exec([...tables, ...ddl].join(";"));
  db.exec(
    "INSERT INTO transaction_projection_state(user_id,version,readiness) VALUES('user',1,'ready')"
  );

  return db;
};

const insert = (db: DatabaseSync, row: Fact): void => {
  db.prepare(
    "INSERT INTO transaction_projection_leaf(user_id,id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms,revision) VALUES('user',?,?,?,?,?,?,0,0)"
  ).run(String(row.id), row.amount, row.currency, row.direction, row.category, row.time);
};

const totals = (facts: Iterable<Fact>): Map<string, Total> => {
  const groups = new Map<string, Total>();

  for (const row of facts) {
    const [whole, fraction = ""] = row.amount.split(".");
    const amount = BigInt(String(whole) + fraction.padEnd(precision, "0"));

    for (const size of [minute, day]) {
      const index = Math.floor(row.time / (size * milliseconds));
      const key = [size, index, row.currency, row.direction, row.category].join("/");
      const prior = groups.get(key) ?? { sum: 0n, count: 0, maximum: 0n };

      groups.set(key, {
        sum: prior.sum + amount,
        count: prior.count + 1,
        maximum: amount > prior.maximum ? amount : prior.maximum,
      });
    }
  }

  return groups;
};

const key = "size_seconds||'/'||bucket||'/'||currency||'/'||direction||'/'||category_id AS name";

const read = (db: DatabaseSync): Map<string, Total> => {
  const groups = new Map<string, Total>();

  for (const row of db
    .prepare("SELECT " + key + ",count,max_minor FROM transaction_projection_bucket")
    .all()) {
    groups.set(String(row.name), {
      count: Number(row.count),
      maximum: BigInt(String(row.max_minor)),
      sum: 0n,
    });
  }

  for (const row of db
    .prepare("SELECT " + key + ",position,digit_sum FROM transaction_projection_digit")
    .all()) {
    const group = groups.get(String(row.name));

    assert.ok(group);
    group.sum += BigInt(String(row.digit_sum)) * 10n ** BigInt(String(row.position));
  }

  return groups;
};

const run = (commands: readonly (Fact & { remove: boolean })[]): void => {
  const db = database(triggers);
  const rebuilt = database(triggers);
  const retained = new Map<number, Fact>();

  try {
    for (const row of commands) {
      db.prepare("DELETE FROM transaction_projection_leaf WHERE id=?").run(String(row.id));
      retained.delete(row.id);

      if (!row.remove) {
        retained.set(row.id, row);
        insert(db, row);
      }

      rebuilt.exec(
        "DELETE FROM transaction_projection_leaf; DELETE FROM transaction_projection_bucket; DELETE FROM transaction_projection_digit"
      );

      for (const fact of retained.values()) insert(rebuilt, fact);

      const expected = totals(retained.values());
      assert.deepEqual(read(db), expected);
      assert.deepEqual(read(rebuilt), expected);
    }
  } finally {
    db.close();
    rebuilt.close();
  }
};

const upgrade = (): void => {
  const db = database(original);

  const rows = [-minuteMs - 1, -minuteMs, -1, 0, 1].map((time, id) => ({
    time,
    id,
    amount: "7",
    currency: "USD",
    direction: "outflow",
    category: "food",
  }));

  try {
    for (const row of rows) insert(db, row);
    assert.notDeepEqual(read(db), totals(rows));
    db.exec(signedProjectionBuckets.join(";"));
    assert.deepEqual(read(db), totals(rows));
  } finally {
    db.close();
  }
};

upgrade();

const large = {
  id: 1,
  time: -1,
  amount: "9007199254740993.99",
  currency: "USD",
  direction: "outflow",
  category: "food",
  remove: false,
};

run([
  large,
  { ...large, id: 2, amount: "0.01" },
  { ...large, id: 3 },
  { ...large, remove: true },
  { ...large, id: 3, time: 0 },
  { ...large, id: 2, remove: true },
]);

const command = fc
  .record({
    id: fc.integer({ min: 1, max: 5 }),
    time: fc.constantFrom(
      -dayMs - 1,
      -dayMs,
      -minuteMs - 1,
      -minuteMs,
      -1,
      0,
      1,
      minuteMs - 1,
      minuteMs,
      dayMs - 1,
      dayMs
    ),
    category: fc.constantFrom("food", "home"),
    direction: fc.constantFrom("inflow", "outflow"),
    remove: fc.boolean(),
    money: fc.constantFrom(
      ["USD", "9007199254740993.11"],
      ["USD", "0.01"],
      ["UYW", "0.0001"],
      ["KWD", "1.999"],
      ["JPY", "999"] as const
    ),
  })
  .map(({ money, ...rest }) => ({ ...rest, amount: money[1], currency: money[0] }));

await fc.assert(fc.property(fc.array(command, { minLength: 2, maxLength: 12 }), run), {
  seed: 2738,
  numRuns: 150,
});

const checkPermutation = (rows: readonly Fact[], order: readonly number[]): void => {
  const db = database(triggers);

  try {
    const facts = rows.map((row, index) => ({ ...row, id: index + 1 }));

    for (const index of order) {
      const fact = facts[index];

      assert.ok(fact);
      insert(db, fact);
    }

    const projected = read(db);
    assert.deepEqual(projected, totals(facts));

    for (const fact of facts) {
      const index = Math.floor(fact.time / dayMs);
      const prefix = [day, index, fact.currency, fact.direction].join("/") + "/";

      const selected = facts.filter(
        (item) =>
          item.currency === fact.currency &&
          item.direction === fact.direction &&
          Math.floor(item.time / dayMs) === index
      );

      const sum = selected.reduce((total, item) => {
        const [whole, fraction = ""] = item.amount.split(".");

        return total + BigInt(String(whole) + fraction.padEnd(precision, "0"));
      }, 0n);

      const categories = [...projected].filter(([name]) => name.startsWith(prefix));

      assert.equal(
        categories.reduce((total, [, group]) => total + group.sum, 0n),
        sum
      );
    }
  } finally {
    db.close();
  }
};

const permutations = fc.array(command, { minLength: 2, maxLength: 12 }).chain((rows) =>
  fc
    .shuffledSubarray(
      rows.map((_, index) => index),
      { minLength: rows.length }
    )
    .map((order) => ({ rows, order }))
);

await fc.assert(
  fc.property(permutations, ({ rows, order }) => checkPermutation(rows, order)),
  {
    seed: 2737,
    numRuns: 100,
  }
);
