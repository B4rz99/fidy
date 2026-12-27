import assert from "node:assert/strict";
import { NodeFileSystem } from "@effect/platform-node";
import { DatabaseSync } from "node:sqlite";
import { Clock, Effect, FileSystem, ManagedRuntime, Schema } from "effect";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";

const [source, schema] = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* Effect.all([
      fs.readFileString("apps/server/src/connections/internal/synchronization.ts"),
      fs.readFileString("apps/server/src/user-store/internal/connection-schema.ts"),
    ]);
  }).pipe(Effect.provide(NodeFileSystem.layer))
);

const statements = [
  ...source.matchAll(
    /sql\x60(UPDATE connection_synchronizations SET state='(running|complete|pending)'[^\x60]*)\x60/g
  ),
];

assert.equal(statements.length, 3);

const lease = 60000;

type Action = string | number;

const targetState = (action: string): string => {
  if (action === "claim") return "running";

  return action.startsWith("reply") ? "complete" : "pending";
};

const applySql = (
  db: DatabaseSync,
  { target, token, now }: { target: string; token: string; now: number }
): void => {
  const bindings = {
    token,
    now,
    "work.jobId": "job",
    "job.value.connectionId": "connection",
    "now + readLeaseMs": now + lease,
  };

  const args: (string | number)[] = [];

  const statement = statements.find(([, , name]) => name === target)?.[1];
  assert.ok(statement);

  const sql = statement.replace(/\$\{([^}]+)\}/g, (_, key: string) => {
    const entry = Object.entries(bindings).find(([name]) => name === key);
    assert.ok(entry);
    args.push(entry[1]);

    return "?";
  });

  db.prepare(sql).run(...args);
};

const ddl = (pattern: RegExp): string => {
  const match = schema.match(pattern);
  assert.ok(match);

  return match[0];
};

const permitted = (
  { state, owner, expiry }: { state: string; owner: string; expiry: number },
  { claim, token, now }: { claim: boolean; token: string; now: number }
): boolean => {
  const live = state === "running" && now < expiry;

  return claim ? state !== "complete" && !live : live && owner === token;
};

const checkAdmission = (db: DatabaseSync, state: string): void => {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO connection_synchronizations VALUES('another','account','grant',NULL,0,3600000,0,'pending',NULL,NULL,NULL)"
  );

  db.exec("SAVEPOINT admission");
  assert.equal(insert.run().changes, state === "complete" ? 1 : 0);
  db.exec("ROLLBACK TO admission; RELEASE admission");
};

const scenario = (commands: readonly Action[]): Effect.Effect<void> =>
  Effect.gen(function* () {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });

    try {
      db.exec(ddl(/CREATE TABLE connection_synchronizations[^\x60]+/));
      db.exec(ddl(/CREATE UNIQUE INDEX connection_sync_pending[^"]+/));
      db.exec(
        "CREATE TABLE connection_accounts(id,connection_id); INSERT INTO connection_accounts VALUES('account','connection'); CREATE TABLE erasure_requests(state); INSERT INTO connection_synchronizations VALUES('job','account','grant',NULL,0,3600000,0,'pending',NULL,NULL,NULL)"
      );

      const read = db.prepare(
        "SELECT state,claim_token,claim_until_ms FROM connection_synchronizations"
      );

      checkAdmission(db, "pending");
      const start = yield* Clock.currentTimeMillis;
      let state = "pending";
      let owner = "";
      let expiry = 0;
      let attempt = 0;
      yield* Effect.forEach(
        commands,
        (action) =>
          Effect.gen(function* () {
            if (Schema.is(Schema.Finite)(action)) {
              yield* TestClock.adjust(action);

              return;
            }

            const now = (yield* Clock.currentTimeMillis) - start;
            const claim = action === "claim";

            if (claim) attempt++;
            const token = action.endsWith("old") ? "1" : String(attempt);
            const target = targetState(action);

            applySql(db, { target, token, now });

            if (permitted({ state, owner, expiry }, { claim, token, now })) {
              state = target;
              owner = token;
              expiry = now + lease;
            }

            checkAdmission(db, state);
            assert.deepEqual(
              { ...read.get() },
              state === "running"
                ? { state, claim_token: owner, claim_until_ms: expiry }
                : { state, claim_token: null, claim_until_ms: null }
            );
          }),
        { discard: true }
      );
    } finally {
      db.close();
    }
  });

const runtime = ManagedRuntime.make(TestClock.layer());

const run = (commands: readonly Action[]): Promise<void> => runtime.runPromise(scenario(commands));

const takeover = ["claim", lease, "claim"];

await runtime.runPromise(
  Effect.forEach(
    [lease - 1, lease, lease + 1],
    (delay) =>
      Effect.forEach(["reply", "error", "claim"], (action) => scenario(["claim", delay, action]), {
        discard: true,
      }),
    { discard: true }
  )
);

await run([...takeover, "reply-old", "error-old", "reply"]);

await run([...takeover, "reply", "reply-old", "error-old"]);

await fc.assert(
  fc.asyncProperty(
    fc.array(
      fc.constantFrom(
        lease - 1,
        lease,
        lease + 1,
        1,
        "claim",
        "reply",
        "error",
        "reply-old",
        "error-old"
      ),
      { maxLength: 16 }
    ),
    (actions) => run(["claim", ...actions])
  ),
  { numRuns: 300, seed: 2725 }
);

await runtime.dispose();
