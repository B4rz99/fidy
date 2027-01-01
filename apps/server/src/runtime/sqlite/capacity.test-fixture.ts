import { DurableObject } from "cloudflare:workers";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect } from "effect";
import { StoreCapacity } from "./sqlite-contract";
import { createStoreRuntime, openSqliteStore, withStoreCapacity } from "./sqlite";

const limitBytes = 262144;

const rowBytes = 4000;

const restrictAt = 0.8;

const writes = new Map<string, { mode: "growth" | "required"; size: number }>([
  ["/growth", { mode: "growth", size: rowBytes }],
  ["/large-growth", { mode: "growth", size: limitBytes }],
  ["/required", { mode: "required", size: rowBytes }],
  ["/large-required", { mode: "required", size: limitBytes }],
]);

const history = {
  owner: "user",
  steps: [
    {
      version: 1,
      id: "capacity-probe",
      statements: [
        "CREATE TABLE retained(id INTEGER PRIMARY KEY,kind TEXT,deadline INTEGER,payload BLOB) STRICT",
        "INSERT INTO retained(id,kind,deadline) VALUES(1,'obligation',123456)",
      ],
    },
  ],
} as const;

export class CapacityProbe extends DurableObject<unknown> {
  private readonly runtime;
  constructor(state: DurableObjectState, env: unknown) {
    super(state, env);
    this.runtime = createStoreRuntime({
      storage: state.storage,
      owner: "user",
      ceilingBytes: String(limitBytes),
    });
    state.waitUntil(
      state.blockConcurrencyWhile(() =>
        this.runtime.runPromise(openSqliteStore(history, "release-1"))
      )
    );
  }
  override fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const storage = this.ctx.storage.sql;

    while (path === "/fill" && storage.databaseSize < limitBytes * restrictAt) {
      storage.exec("INSERT INTO retained(kind,payload) VALUES('padding',zeroblob(?))", rowBytes);
    }

    return this.runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqliteClient;
        const write = writes.get(path);

        const work =
          write === undefined
            ? Effect.void
            : Effect.gen(function* () {
                yield* sql`INSERT INTO retained(kind) VALUES ('accountability')`;
                yield* sql`INSERT INTO retained(kind,payload) VALUES ('effect',zeroblob(${write.size}))`;
              }).pipe(withStoreCapacity(write.mode));

        const cleanup = sql`DELETE FROM retained WHERE kind='padding'`.pipe(
          withStoreCapacity("required")
        );

        const admitted = yield* Effect.isSuccess(path === "/cleanup" ? cleanup : work);
        const { band } = yield* (yield* StoreCapacity).observe;

        const [rows] = yield* sql`SELECT sum(kind='accountability') AS accountability,
          sum(kind='effect') AS effects,min(sum(kind='padding'),1) AS padded,
          max(deadline) AS deadline FROM retained`;

        return Response.json({ admitted, band, ...rows });
      })
    );
  }
}
