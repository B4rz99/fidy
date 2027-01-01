import { it } from "@effect/vitest";
import { Clock, Context, Effect, Layer, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { newId } from "~/secret-material/secret-material";
import { localMiniflare } from "~/test-support/local-runtime";
import {
  native,
  nativeOwnerBindings,
  nativeOwners,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import shipped from "~/categories/internal/taxonomy-release.json";
import { categoryIds } from "./model.pure";

const prueba = "10000000-0000-4000-8000-000000000017";

const launch = shipped.revisions.flatMap(({ categories }) => categories);

const release = {
  write: "co-2",
  revisions: [
    ...shipped.revisions,
    {
      id: "co-2",
      categories: [
        { id: prueba, label: "Prueba" },
        ...launch
          .map(({ id, label }) => ({ id, label: label === "Mercado" ? "Alimentos" : label }))
          .toReversed(),
      ],
    },
  ],
};

const packagedRelease: Bun.BunPlugin = {
  name: "packaged-release",
  setup: (build) => {
    build.onLoad({ filter: /taxonomy-release\.json$/u }, () => ({
      contents: JSON.stringify(release),
      loader: "json",
    }));
  },
};

const bundledWorker = native(() =>
  Bun.build({
    entrypoints: [
      new URL("../test-support/settled-worker.test-fixture.ts", import.meta.url).pathname,
    ],
    target: "browser",
    external: ["cloudflare:workers", "node:*"],
    plugins: [packagedRelease],
  }).then(({ outputs }) => new Response(outputs[0]).text())
);

const startRuntime = Effect.map(bundledWorker, (contents) =>
  localMiniflare({
    unsafeInspectDurableObjects: true,
    workers: [
      {
        config: {
          type: "worker",
          name: "core",
          compatibilityDate: "2026-09-08",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "index.mjs",
            modules: { "index.mjs": { type: "esm", contents } },
          },
          exports: nativeOwners,
          env: {
            ...nativeOwnerBindings,
            BROWSER_ORIGIN: { type: "text", value: "https://app.fidyapp.com" },
            CF_VERSION_METADATA: { type: "version-metadata" },
            SQLITE_STORE_CAPACITY_BYTES: { type: "text", value: "1000000000" },
          },
        },
      },
    ],
  })
);

class SecondRelease extends Context.Service<SecondRelease, Miniflare>()(
  "@fidy/server/categories/taxonomy.adapter.test/SecondRelease"
) {
  static readonly layer = Layer.effect(
    SecondRelease,
    Effect.acquireRelease(startRuntime, (runtime) => native(() => runtime.dispose()))
  );
}

const older = "20000000-0000-4000-8000-000000000001";

const corrected = "20000000-0000-4000-8000-000000000002";

const day = 86_400_000;

const Movement = Schema.Struct({ id: Schema.String, categoryId: Schema.String });

const Reply = Schema.Struct({
  data: Schema.Union([Movement, Schema.Array(Movement)]).pipe(Schema.optionalKey),
});

const userOfFirstRelease = Effect.gen(function* () {
  const runtime = yield* SecondRelease;
  const now = yield* Clock.currentTimeMillis;
  const [user, session] = [newId(), newId()];
  const bearer = "s".repeat(43);

  const storage = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: user })
  );

  const rows = (...query: Parameters<typeof storage.exec>): Effect.Effect<ReadonlyArray<unknown>> =>
    native(() => storage.exec(...query));

  const digest = yield* native(() =>
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(bearer))
  );

  yield* rows(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms) VALUES (?,'CO','es-CO','America/Bogota',?)",
    user,
    now
  );
  yield* rows(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',?)",
    user,
    now
  );
  yield* rows(
    `INSERT INTO web_sessions SELECT ?,?,id,?,created_at_ms,created_at_ms+600000,created_at_ms+3600000,created_at_ms+${90 * day},NULL FROM users`,
    session,
    newId(),
    digest
  );
  yield* rows(`INSERT INTO categories VALUES
    ('${categoryIds.mercado}','Mercado',0),('${categoryIds.otros}','Otros',1)`);
  yield* rows(`INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,category_revision,occurred_at_ms,created_at_ms,revision)
    SELECT column1,id,'100','COP','outflow','${categoryIds.mercado}','co-1',${day},${day},column2
    FROM users,(VALUES ('${older}',0),('${corrected}',1))`);
  yield* rows(`INSERT INTO transaction_corrections(id,user_id,transaction_id,previous_revision,changed_fields,before_facts,after_facts,corrected_at_ms,before_category_revision,after_category_revision)
    SELECT '${corrected}',id,'${corrected}',0,'["categoryId"]','{}','{}',${day},'co-1','co-1' FROM users`);
  yield* rows(`INSERT INTO keyword_rules
    SELECT id,id,'central','${categoryIds.mercado}','co-1',1,1 FROM users`);
  yield* rows(`INSERT INTO budgets(id,user_id,category_id,category_revision,currency,cap,created_at_ms,updated_at_ms,group_name)
    SELECT id,id,'${categoryIds.mercado}','co-1','COP','500',1,1,'Casa' FROM users`);

  const store = yield* userStoreOf(runtime)(user);

  const send = Effect.fnUntraced(function* (
    method: string,
    path: string,
    ...body: ReadonlyArray<Schema.Json>
  ) {
    const response = yield* native(() =>
      store.fetch(`https://api.fidyapp.com${path}`, {
        method,
        headers: {
          cookie: `__Host-fidy_session=${bearer}`,
          "Fidy-Session-Binding": session,
          "content-type": "application/json",
        },
        body: body.length === 0 ? null : JSON.stringify(body[0]),
      })
    );

    const { data } = yield* Schema.decodeUnknownEffect(Reply)(yield* native(() => response.json()));

    return { status: response.status, data };
  });

  const capture = Effect.fnUntraced(function* (facts: Readonly<Record<string, string>>) {
    const { status, data } = yield* send("POST", "/transactions", {
      money: { amount: "100", currency: "COP" },
      direction: "outflow",
      occurredAt: "1970-01-02T00:00:00.000Z",
      ...facts,
    });

    expect(status).toBe(201);

    return yield* Schema.decodeUnknownEffect(Movement)(data);
  });

  const history = Effect.map(send("GET", "/transactions"), ({ status, data }) => ({
    status,
    categories: Object.fromEntries(
      [data ?? []].flat().map(({ id, categoryId }) => [id, categoryId])
    ),
  }));

  return { user, rows, send, capture, history };
});

const retained = `SELECT 'rule' AS kind,category_id,category_revision FROM keyword_rules
  UNION ALL SELECT 'budget',category_id,category_revision FROM budgets
  UNION ALL SELECT id,category_id,category_revision FROM transactions WHERE id IN ('${older}','${corrected}')
  UNION ALL SELECT 'correction',before_category_revision,after_category_revision FROM transaction_corrections`;

it.layer(SecondRelease.layer, { excludeTestServices: true })((test) => {
  test.effect("writes the new revision and leaves what earlier releases stored as it was", () =>
    Effect.gen(function* () {
      const { user, rows, send, capture, history } = yield* userOfFirstRelease;
      const matched = yield* capture({ counterparty: "Mercado Central" });
      const fallback = yield* capture({ counterparty: "Uber" });
      const explicit = yield* capture({ counterparty: "Central", categoryId: prueba });

      expect(
        yield* rows(
          `SELECT id,category_id,category_revision FROM transactions WHERE id NOT IN ('${older}','${corrected}') ORDER BY rowid`
        )
      ).toEqual([
        { id: matched.id, category_id: categoryIds.mercado, category_revision: "co-2" },
        { id: fallback.id, category_id: categoryIds.otros, category_revision: "co-2" },
        { id: explicit.id, category_id: prueba, category_revision: "co-2" },
      ]);
      expect(yield* rows(`SELECT label FROM categories WHERE id='${prueba}'`)).toEqual([
        { label: "Prueba" },
      ]);
      expect(yield* rows(retained)).toEqual([
        { kind: "rule", category_id: categoryIds.mercado, category_revision: "co-1" },
        { kind: "budget", category_id: categoryIds.mercado, category_revision: "co-1" },
        { kind: older, category_id: categoryIds.mercado, category_revision: "co-1" },
        { kind: corrected, category_id: categoryIds.mercado, category_revision: "co-1" },
        { kind: "correction", category_id: "co-1", category_revision: "co-1" },
      ]);
      expect(yield* history).toEqual({
        status: 200,
        categories: {
          [older]: categoryIds.mercado,
          [corrected]: categoryIds.mercado,
          [matched.id]: categoryIds.mercado,
          [fallback.id]: categoryIds.otros,
          [explicit.id]: prueba,
        },
      });

      const rule = { keyword: "central", categoryId: prueba };
      expect((yield* send("PUT", `/category-keyword-rules/${user}`, rule)).status).toBe(200);
      expect(yield* rows("SELECT category_id,category_revision FROM keyword_rules")).toEqual([
        { category_id: prueba, category_revision: "co-2" },
      ]);
    })
  );

  test.effect("shows the Category that decides a pair of different revisions, or refuses", () =>
    Effect.gen(function* () {
      const { rows, send, capture, history } = yield* userOfFirstRelease;
      const newer = yield* capture({ categoryId: categoryIds.viajes });

      const shown = (categoryId: string): Effect.Success<typeof history> => ({
        status: 200,
        categories: { [older]: categoryId, [corrected]: categoryIds.mercado },
      });

      const [firstTransactionId, secondTransactionId] = [older, newer.id].toSorted();

      const linked = yield* send("POST", "/transactions/link", {
        firstTransactionId: firstTransactionId ?? older,
        secondTransactionId: secondTransactionId ?? newer.id,
      });

      expect(linked.status).toBe(200);
      expect(linked.data).toMatchObject({ id: older, categoryId: categoryIds.viajes });
      expect(yield* history).toEqual(shown(categoryIds.viajes));

      const correction = { expectedRevision: 0, changes: { categoryId: prueba } };
      expect((yield* send("PUT", `/transactions/${older}`, correction)).status).toBe(200);
      expect(
        yield* rows(
          `SELECT before_category_revision AS was,after_category_revision AS became FROM transaction_corrections WHERE transaction_id='${older}'`
        )
      ).toEqual([{ was: "co-1", became: "co-2" }]);
      expect(yield* history).toEqual(shown(prueba));

      const undefinedRevision = (table: string): ReturnType<typeof rows> =>
        rows(`UPDATE ${table} SET category_revision='co-3' WHERE id='${corrected}'`);

      yield* undefinedRevision("transaction_projection_leaf");
      expect((yield* history).status).toBe(503);

      yield* rows("UPDATE transaction_projection_state SET readiness='dirty'");
      yield* rows("DELETE FROM transaction_projection_leaf");
      expect(yield* history).toEqual(shown(prueba));

      yield* undefinedRevision("transactions");
      expect((yield* history).status).toBe(503);
    })
  );
});
