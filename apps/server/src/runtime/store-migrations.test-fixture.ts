import { Effect, Schema } from "effect";
import { DurableObject } from "cloudflare:workers";
import { createStoreRuntime, openSqliteStore } from "~/runtime/sqlite/sqlite";
import type { BaselinedStoreHistory, StoreHistory } from "~/runtime/sqlite/sqlite-contract";
import { applicationObjects } from "~/test-support/store-image.test-fixture";
import { userStoreHistory } from "~/user-store/user-store";

const { owner, steps } = userStoreHistory;

const kept = {
  version: 1,
  id: "kept",
  statements: [
    "CREATE TABLE pending_receipts(id TEXT PRIMARY KEY, due_ms INTEGER NOT NULL) STRICT",
    "INSERT INTO pending_receipts VALUES ('photo-1',10)",
  ],
};

const added = { version: 2, id: "added", statements: ["CREATE TABLE added(id INTEGER) STRICT"] };

const stepsBefore = (step: string): typeof steps =>
  steps.slice(
    0,
    steps.findIndex(({ id }) => id === step)
  );

const activations = {
  replayed: { history: { owner, steps }, release: "release-1" },
  current: { history: userStoreHistory, release: "release-1" },
  oldest: { history: { owner, steps: steps.slice(0, 1) }, release: "release-0" },
  unplanned: {
    history: { owner, steps: stepsBefore("budget-currency-by-month") },
    release: "release-0",
  },
  unaccounted: {
    history: { owner, steps: stepsBefore("account-privacy") },
    release: "release-0",
  },
  broken: {
    history: {
      owner,
      steps: [
        kept,
        {
          ...added,
          statements: [
            ...added.statements,
            "DELETE FROM pending_receipts",
            "INSERT INTO absent VALUES (1)",
          ],
        },
      ],
    },
    release: "release-1",
  },
  corrected: { history: { owner, steps: [kept, added] }, release: "release-2" },
} satisfies Record<
  string,
  Readonly<{ history: StoreHistory | BaselinedStoreHistory; release: string }>
>;

const Activation = Schema.Literals([
  "replayed",
  "current",
  "oldest",
  "unplanned",
  "unaccounted",
  "broken",
  "corrected",
]);

const next = new Map<string, typeof Activation.Type>();

const observePeak = (sql: SqlStorage): (() => number) => {
  const exec = sql.exec.bind(sql);
  let peak = sql.databaseSize;

  Object.assign(sql, {
    exec: (query: string, ...bindings: ReadonlyArray<unknown>) => {
      const cursor = exec(query, ...bindings);
      peak = Math.max(peak, sql.databaseSize);

      return cursor;
    },
  });

  return () => peak;
};

const Named = Schema.Array(Schema.Struct({ name: Schema.String }));

const StoredObjects = Schema.Array(
  Schema.Struct({ type: Schema.String, name: Schema.String, sql: Schema.String })
);

const StoredValues = Schema.Array(Schema.Struct({ row: Schema.String }));

type StoreContents = Readonly<{
  markers: ReadonlyArray<Record<string, SqlStorageValue>>;
  statements: ReadonlyArray<string>;
  attempts: ReadonlyArray<Record<string, SqlStorageValue>>;
}>;

const contents = (sql: SqlStorage): StoreContents => {
  const objects = Schema.decodeUnknownSync(StoredObjects)(
    sql.exec(applicationObjects).toArray()
  ).filter(({ name }) => name !== "store_migrations");

  const tables = objects.filter(({ type }) => type === "table");

  const insertions = tables.flatMap(({ name }) => {
    const columns = Schema.decodeUnknownSync(Named)(
      sql.exec("SELECT name FROM pragma_table_info(?)", name).toArray()
    ).map((column) => `"${column.name}"`);

    const quoted = columns.map((column) => `quote(${column})`).join("||','||");

    return Schema.decodeUnknownSync(StoredValues)(
      sql.exec(`SELECT ${quoted} AS row FROM "${name}"`).toArray()
    ).map(({ row }) => `INSERT INTO "${name}"(${columns.join(",")}) VALUES(${row})`);
  });

  return {
    markers: sql.exec("SELECT * FROM store_migrations ORDER BY version").toArray(),
    statements: [
      ...tables.map(({ sql: definition }) => definition),
      ...insertions,
      ...objects.filter(({ type }) => type !== "table").map(({ sql: definition }) => definition),
    ],
    attempts: sql
      .exec(
        "SELECT version,release,attempts,terminal FROM store_migration_attempts ORDER BY version,release"
      )
      .toArray(),
  };
};

const seedTransactions = (sql: SqlStorage): void => {
  sql.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES('10000000-0000-4000-8000-000000000051','CO','es-CO','America/Bogota',1000)"
  );
  sql.exec("INSERT INTO categories VALUES('category','Mercado',0)");
  sql.exec(
    `WITH RECURSIVE ordinals(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM ordinals WHERE value<100000)
     INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms)
     SELECT 'transaction-'||value,(SELECT id FROM users),'11900','COP','outflow','category',value,value FROM ordinals`
  );
};

const seedBudgets = (sql: SqlStorage): void => {
  sql.exec(
    `INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES('10000000-0000-4000-8000-000000000061','CO','es-CO','America/Bogota',1000);
     INSERT INTO media_capacity_receipts VALUES('10000000-0000-4000-8000-000000000071','10000000-0000-4000-8000-000000000061','portfolio','wamid.pending',lower(hex(zeroblob(32))),1000,9000,5000,'discarding',7,2,1);
     INSERT INTO categories VALUES('10000000-0000-4000-8000-000000000062','Vivienda',0),('10000000-0000-4000-8000-000000000001','Restaurantes',1);
     INSERT INTO budgets(id,user_id,category_id,category_revision,currency,cap,created_at_ms,updated_at_ms,group_name,starts_month)
     VALUES('10000000-0000-4000-8000-000000000063','10000000-0000-4000-8000-000000000061','10000000-0000-4000-8000-000000000062','co-1','COP','1650000',1,2,'Casa','2026-07'),('10000000-0000-4000-8000-000000000064','10000000-0000-4000-8000-000000000061','10000000-0000-4000-8000-000000000001','co-1','EUR','10.5',3,4,NULL,NULL),('10000000-0000-4000-8000-000000000065','10000000-0000-4000-8000-000000000061','10000000-0000-4000-8000-000000000001','co-1','COP','70',5,6,'Casa','2026-10');
     INSERT INTO budget_month_plan_records(kind,user_id,month) VALUES('plan','10000000-0000-4000-8000-000000000061','2026-09');
     INSERT INTO budget_month_plan_records(kind,user_id,month,budget_id,cap) VALUES('cap','10000000-0000-4000-8000-000000000061','2026-09','10000000-0000-4000-8000-000000000063','900');
     INSERT INTO budget_month_plan_records(kind,user_id,month,group_name,currency) VALUES('currency','10000000-0000-4000-8000-000000000061','2026-09','Casa','USD');`
  );
};

const seedConsent = (sql: SqlStorage): void => {
  sql.exec(
    `INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES('10000000-0000-4000-8000-000000000081','CO','es-CO','America/Bogota',1000);
     INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant','10000000-0000-4000-8000-000000000081','processing_grant',1000),('withdrawal','10000000-0000-4000-8000-000000000081','processing_withdrawal',2000);`
  );
};

const erasureStarts = (sql: SqlStorage): ReadonlyArray<Record<string, SqlStorageValue>> =>
  sql.exec("SELECT id,occurred_at_ms,erasure_from_ms FROM consent_history ORDER BY id").toArray();

export class MigrationProbe extends DurableObject<unknown> {
  private readonly peakBytes: () => number;
  constructor(state: DurableObjectState, env: unknown) {
    super(state, env);
    this.peakBytes = observePeak(state.storage.sql);
    const name = String(state.id.name);

    if (name === "control") return;

    const { history, release } = activations[next.get(name) ?? "current"];

    const runtime = createStoreRuntime({
      storage: state.storage,
      owner: history.owner,
      ceilingBytes: "1000000000",
    });

    state.waitUntil(
      state.blockConcurrencyWhile(() =>
        runtime.runPromise(openSqliteStore(history, release).pipe(Effect.asVoid))
      )
    );
  }
  override fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);

    if (pathname === "/activate") {
      next.set(
        String(searchParams.get("store")),
        Schema.decodeUnknownSync(Activation)(searchParams.get("as"))
      );

      return Promise.resolve(new Response(null, { status: 204 }));
    }

    if (pathname === "/seed") seedTransactions(this.ctx.storage.sql);

    if (pathname === "/seed-budgets") seedBudgets(this.ctx.storage.sql);

    if (pathname === "/seed-consent") seedConsent(this.ctx.storage.sql);

    if (pathname === "/erasure-starts") {
      return Promise.resolve(Response.json(erasureStarts(this.ctx.storage.sql)));
    }

    return Promise.resolve(
      Response.json(
        pathname === "/contents"
          ? contents(this.ctx.storage.sql)
          : {
              peakBytes: this.peakBytes(),
              transactions: this.ctx.storage.sql
                .exec("SELECT count(*) AS count FROM transactions")
                .one()["count"],
            }
      )
    );
  }
}
