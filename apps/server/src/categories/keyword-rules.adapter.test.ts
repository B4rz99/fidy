import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Option, Schema } from "effect";
import { afterAll, expect } from "vitest";
import {
  type NativeSubject,
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  seedNativePAT,
  sharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { categoryIds } from "./model.pure";

afterAll(closeSharedNativeRuntimes);

const rulesPath = "/category-keyword-rules";

const unknownId = "10000000-0000-4000-8000-000000000099";

const Reply = Schema.Struct({
  data: Schema.optionalKey(Schema.Json),
  error: Schema.Struct({ code: Schema.String, message: Schema.String }).pipe(Schema.optionalKey),
  next: Schema.Array(Schema.Struct({ tool: Schema.String })).pipe(Schema.optionalKey),
});

const Rule = Schema.Struct({
  id: Schema.String,
  keyword: Schema.String,
  categoryId: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

type Answer = Readonly<{ status: number }> & typeof Reply.Type;

type Call = Readonly<{ method: string; path: string; body: Option.Option<Schema.Json> }>;

type Carrier = Readonly<Record<string, string>>;

type Cookie = Readonly<{ cookie: string; "Fidy-Session-Binding": string }>;

const list: Call = { method: "GET", path: rulesPath, body: Option.none() };

const create = (keyword: string, categoryId: string): Call => ({
  method: "POST",
  path: rulesPath,
  body: Option.some({ keyword, categoryId }),
});

const replace = (id: string, keyword: string, categoryId: string): Call => ({
  method: "PUT",
  path: `${rulesPath}/${id}`,
  body: Option.some({ keyword, categoryId }),
});

const remove = (id: string): Call => ({
  method: "DELETE",
  path: `${rulesPath}/${id}`,
  body: Option.none(),
});

const cookie = ({ bearer, session }: NativeSubject): Cookie => ({
  cookie: `__Host-fidy_session=${bearer}`,
  "Fidy-Session-Binding": session,
});

const signedIn = (subject: NativeSubject): Cookie & Readonly<{ origin: string }> => ({
  ...cookie(subject),
  origin: "https://app.fidyapp.com",
});

const otherOrigins: ReadonlyArray<Carrier> = [{}, { origin: "https://foreign.invalid" }];

const fromOtherOrigins = (
  calls: ReadonlyArray<Call>
): ReadonlyArray<Readonly<{ origin: Carrier; call: Call }>> =>
  otherOrigins.flatMap((origin) => calls.map((call) => ({ origin, call })));

const journey = Effect.gen(function* () {
  const db = yield* sharedNativeTransactionJourney;
  yield* grantProcessingForJourney(db);
  const [alice, bob] = db.subjects;

  const rows = (sql: string): Effect.Effect<ReadonlyArray<unknown>> => native(() => db.exec(sql));

  yield* Effect.forEach(db.subjects, ({ user }) =>
    native(() =>
      db
        .owner(user)
        .exec(
          "CREATE TRIGGER refill AFTER INSERT ON canonical_request_buckets BEGIN DELETE FROM canonical_request_buckets; END"
        )
    )
  );

  const send = Effect.fnUntraced(function* (headers: Carrier, { method, path, body }: Call) {
    const response = yield* native(() =>
      db.send(
        new Request(`https://api.fidyapp.com${path}`, {
          method,
          headers: { ...headers, "content-type": "application/json" },
          body: Option.isNone(body) ? null : JSON.stringify(body.value),
        })
      )
    );

    const reply = yield* Schema.decodeUnknownEffect(Reply)(yield* native(() => response.json()));

    return { ...reply, status: response.status } satisfies Answer;
  });

  const as =
    (subject: NativeSubject) =>
    (call: Call): ReturnType<typeof send> =>
      send(signedIn(subject), call);

  const teach = Effect.fnUntraced(function* (keyword: string, categoryId: string) {
    const answer = yield* as(alice)(create(keyword, categoryId));
    expect(answer.status).toBe(201);

    return yield* Schema.decodeUnknownEffect(Rule)(answer.data);
  });

  const capture = Effect.fnUntraced(function* (
    subject: NativeSubject,
    counterparty: string,
    facts: Carrier = {}
  ) {
    const { status, data } = yield* as(subject)({
      method: "POST",
      path: "/transactions",
      body: Option.some({
        money: { amount: "100", currency: "COP" },
        direction: "outflow",
        occurredAt: "2025-01-05T12:00:00.000Z",
        counterparty,
        ...facts,
      }),
    });

    return status === 201
      ? (yield* Schema.decodeUnknownEffect(Schema.Struct({ categoryId: Schema.String }))(data))
          .categoryId
      : status;
  });

  return { db, alice, bob, rows, send, as, teach, capture };
});

const StoreInstant = Schema.Tuple([Schema.Struct({ now: Schema.String })]);

const storedRules = "SELECT * FROM keyword_rules ORDER BY id";

const earliest = "SELECT * FROM transactions ORDER BY rowid LIMIT 5";

const auditEntries = "SELECT operation,outcome,record_type FROM audit_entries ORDER BY rowid";

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("keeps the same normalized keyword private while both Users share Categories", () =>
    Effect.gen(function* () {
      const { db, alice, bob, as, teach, capture } = yield* journey;
      const categories: Call = { ...list, path: "/categories" };
      const shared = yield* as(alice)(categories);
      expect(shared.status).toBe(200);
      expect(shared.data).toHaveLength(16);
      expect(yield* as(bob)(categories)).toEqual(shared);

      const check = Effect.fnUntraced(function* (
        subject: NativeSubject,
        rules: ReadonlyArray<typeof Rule.Type>,
        expected: string
      ) {
        expect(yield* as(subject)(list)).toEqual({
          status: 200,
          data: rules,
          next: [],
        });
        expect(yield* capture(subject, "Pago CAFÉ Central")).toBe(expected);
      });

      const first = yield* teach("Café", categoryIds.mercado);
      const created = yield* as(bob)(create("CAFE", categoryIds.restaurantes));
      expect(created.status).toBe(201);
      const second = yield* Schema.decodeUnknownEffect(Rule)(created.data);
      expect(second).toMatchObject({ keyword: "cafe", categoryId: categoryIds.restaurantes });
      yield* check(alice, [first], categoryIds.mercado);
      yield* check(bob, [second], categoryIds.restaurantes);

      const edited = yield* as(bob)(replace(second.id, "café", categoryIds.compras));
      expect(edited.status).toBe(200);
      const updated = yield* Schema.decodeUnknownEffect(Rule)(edited.data);
      expect(updated).toMatchObject({
        id: second.id,
        keyword: "cafe",
        categoryId: categoryIds.compras,
      });
      yield* check(alice, [first], categoryIds.mercado);
      yield* check(bob, [updated], categoryIds.compras);

      expect((yield* as(alice)(remove(first.id))).status).toBe(200);
      yield* check(alice, [], categoryIds.otros);
      yield* check(bob, [updated], categoryIds.compras);
      expect((yield* as(bob)(remove(second.id))).status).toBe(200);
      yield* check(bob, [], categoryIds.otros);

      expect(yield* as(alice)(categories)).toEqual(shared);
      expect(yield* as(bob)(categories)).toEqual(shared);

      const history = (subject: NativeSubject): Effect.Effect<ReadonlyArray<unknown>> =>
        native(() =>
          db
            .owner(subject.user)
            .exec("SELECT category_id,category_revision FROM transactions ORDER BY rowid")
        );

      const { mercado, restaurantes, compras, otros } = categoryIds;

      const retained = (id: string): Schema.Json => ({
        category_id: id,
        category_revision: "co-1",
      });

      expect(yield* history(alice)).toEqual([mercado, mercado, otros].map(retained));
      expect(yield* history(bob)).toEqual([restaurantes, compras, compras, otros].map(retained));
    })
  );

  test.effect("applies a User's own rules to later captures and never rewrites earlier ones", () =>
    Effect.gen(function* () {
      const { alice, bob, rows, as, teach, capture } = yield* journey;

      const [started] = yield* Schema.decodeUnknownEffect(StoreInstant)(
        yield* rows("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') AS now")
      );

      const specific = yield* teach("RÁPPI Turbo", categoryIds.mercado);
      const general = yield* teach("rappi", categoryIds.domicilios);

      expect(specific).toEqual({
        id: specific.id,
        keyword: "rappi turbo",
        categoryId: categoryIds.mercado,
        createdAt: specific.createdAt,
        updatedAt: specific.createdAt,
      });
      expect(specific.createdAt >= started.now).toBe(true);
      expect((yield* as(alice)(remove(general.id))).status).toBe(200);
      expect(yield* as(alice)(list)).toEqual({ status: 200, data: [specific], next: [] });
      expect(yield* as(bob)(list)).toEqual({ status: 200, data: [], next: [] });

      const replaced = yield* teach("rappi", categoryIds.domicilios);
      expect(yield* capture(alice, "Rappi Turbo", { categoryId: categoryIds.viajes })).toBe(
        categoryIds.viajes
      );
      expect(yield* capture(alice, "Pago RÁPPI TURBO")).toBe(categoryIds.mercado);
      expect(yield* capture(alice, "Ráppi", { direction: "inflow" })).toBe(categoryIds.domicilios);
      expect(yield* capture(alice, "Uber")).toBe(categoryIds.otros);
      expect(yield* capture(alice, "Uber", { direction: "inflow" })).toBe(categoryIds.ingresos);
      expect(yield* capture(alice, "Uber", { categoryId: unknownId })).toBe(404);
      expect(yield* capture(bob, "Rappi Turbo")).toBe(categoryIds.otros);

      const earlier = yield* rows(earliest);
      expect(earlier).toHaveLength(5);
      yield* rows("UPDATE keyword_rules SET created_at_ms=1000,updated_at_ms=1000");

      const retained = yield* rows(storedRules);

      yield* Effect.forEach(
        [replace(replaced.id, "ambar", categoryIds.viajes), remove(replaced.id)],
        Effect.fnUntraced(function* (call) {
          expect((yield* as(bob)(call)).status).toBe(404);
        })
      );
      yield* Effect.forEach(
        [replace("not-a-rule", "ambar", categoryIds.viajes), remove("not-a-rule")],
        Effect.fnUntraced(function* (call) {
          expect((yield* as(alice)(call)).status).toBe(404);
        })
      );
      expect(yield* rows(storedRules)).toEqual(retained);

      const { status, data } = yield* as(alice)(replace(replaced.id, "ÁMBAR", categoryIds.viajes));
      const updated = yield* Schema.decodeUnknownEffect(Rule)(data);
      expect(status).toBe(200);
      expect(updated).toEqual({
        id: replaced.id,
        keyword: "ambar",
        categoryId: categoryIds.viajes,
        createdAt: "1970-01-01T00:00:01.000Z",
        updatedAt: updated.updatedAt,
      });
      expect(updated.updatedAt >= specific.createdAt).toBe(true);
      expect((yield* as(alice)(list)).data).toContainEqual(updated);
      expect(yield* capture(alice, "Café Ámbar")).toBe(categoryIds.viajes);
      expect(yield* capture(alice, "Rappi")).toBe(categoryIds.otros);

      expect(yield* as(alice)(remove(specific.id))).toEqual({
        status: 200,
        data: specific.id,
        next: [],
      });
      expect(yield* rows("SELECT id FROM keyword_rules")).toEqual([{ id: replaced.id }]);
      expect(yield* capture(alice, "Rappi Turbo")).toBe(categoryIds.otros);
      expect(yield* rows(earliest)).toEqual(earlier);
      expect(
        yield* rows(
          "SELECT category_revision FROM transactions UNION SELECT category_revision FROM keyword_rules"
        )
      ).toEqual([{ category_revision: "co-1" }]);

      yield* rows("UPDATE keyword_rules SET category_revision='co-2'");
      expect(yield* capture(alice, "Ámbar")).toBe(503);
    })
  );

  test.effect("refuses invalid, conflicting and unaudited rules without effect", () =>
    Effect.gen(function* () {
      const { alice, bob, db, rows, send, as, teach, capture } = yield* journey;
      const cafe = yield* teach("café", categoryIds.mercado);
      yield* teach("rappi", categoryIds.domicilios);
      const state = Effect.all([rows(storedRules), rows("SELECT id FROM categories ORDER BY id")]);
      const before = yield* state;

      const duplicate = yield* as(alice)(create("CAFÉ", categoryIds.viajes));
      expect(duplicate.status).toBe(400);
      expect(duplicate.error?.code).toBe("validation_failed");
      expect(duplicate.error?.message).toContain("already have an equivalent keyword rule");

      yield* Effect.forEach(
        [
          [replace(cafe.id, "RÁPPI", categoryIds.viajes), 400],
          [replace(cafe.id, "nuevo", unknownId), 404],
          [create("nuevo", unknownId), 404],
          [create("a".repeat(81), categoryIds.viajes), 400],
          [create("각".repeat(80), categoryIds.viajes), 400],
          [create("́ café", categoryIds.viajes), 400],
          [create("́", categoryIds.viajes), 400],
          [create("  ", categoryIds.viajes), 400],
        ] as const,
        Effect.fnUntraced(function* ([call, status]) {
          expect({ call, status: (yield* as(alice)(call)).status }).toEqual({ call, status });
        })
      );

      const nuevo = create("nuevo", categoryIds.viajes);

      expect((yield* as({ ...alice, bearer: "x".repeat(43) })(nuevo)).status).toBe(401);
      expect(yield* state).toEqual(before);
      expect(yield* capture(alice, "Café")).toBe(categoryIds.mercado);

      const audited = yield* rows(auditEntries);

      yield* Effect.forEach(
        fromOtherOrigins([
          list,
          nuevo,
          replace(cafe.id, "nuevo", categoryIds.viajes),
          remove(cafe.id),
        ]),
        Effect.fnUntraced(function* ({ origin, call }) {
          const { status } = yield* send({ ...cookie(alice), ...origin }, call);
          expect({ origin, call, status }).toEqual({ origin, call, status: 403 });
        })
      );
      expect(yield* rows(auditEntries)).toEqual(audited);

      yield* rows(
        "CREATE TRIGGER lose_audit BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END"
      );
      const lost = yield* as(alice)(nuevo);
      expect([lost.status, lost.error?.code]).toEqual([503, "unavailable"]);
      expect(yield* state).toEqual(before);
      yield* rows("DROP TRIGGER lose_audit");
      expect((yield* as(alice)(nuevo)).status).toBe(201);

      const race = yield* Effect.all(
        [
          as(bob)(create("ÉXITO", categoryIds.mercado)),
          as(bob)(create("exito", categoryIds.compras)),
        ],
        { concurrency: 2 }
      );

      const winner = race.find(({ status }) => status === 201);
      expect(race.filter(({ status }) => status === 400)).toHaveLength(1);
      expect((yield* as(bob)(list)).data).toEqual([winner?.data]);
      const { categoryId } = yield* Schema.decodeUnknownEffect(Rule)(winner?.data);
      expect(yield* capture(bob, "Éxito")).toBe(categoryId);

      const accepted = yield* rows(storedRules);
      yield* rows("UPDATE web_sessions SET revoked_at_ms=created_at_ms");
      expect((yield* as(alice)(create("revocada", categoryIds.viajes))).status).toBe(401);
      expect(yield* rows(storedRules)).toEqual(accepted);
      yield* native(() =>
        db
          .owner(bob.user)
          .exec(
            "UPDATE web_sessions SET created_at_ms=unixepoch()*1000-3600000,fresh_until_ms=unixepoch()*1000-3000000,idle_expires_at_ms=unixepoch()*1000-3000000,hard_expires_at_ms=unixepoch()*1000+7772400000"
          )
      );
      expect((yield* as(bob)(list)).status).toBe(401);
    })
  );

  test.effect("retains at most 100 rules, also when another rule arrives after the check", () =>
    Effect.gen(function* () {
      const { alice, rows, as, teach } = yield* journey;
      yield* rows(`INSERT INTO keyword_rules
        WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<99)
        SELECT printf('30000000-0000-4000-8000-%012d',n),users.id,'regla '||n,
          '${categoryIds.otros}','co-1',n,n FROM seq,users`);
      const last = yield* teach("ultima", categoryIds.otros);
      const count = rows("SELECT count(*) AS n FROM keyword_rules");

      const refused = yield* as(alice)(create("otra", categoryIds.otros));
      expect(refused.status).toBe(400);
      expect(refused.error?.message).toContain("at most 100");
      expect((yield* as(alice)(list)).data).toHaveLength(100);
      expect((yield* as(alice)(replace(last.id, "cambiada", categoryIds.otros))).status).toBe(200);
      expect((yield* as(alice)(remove(last.id))).status).toBe(200);
      yield* teach("otra", categoryIds.otros);
      expect(yield* count).toEqual([{ n: 100 }]);
      expect(yield* rows(`SELECT id FROM keyword_rules WHERE id='${last.id}'`)).toEqual([]);

      yield* rows("DELETE FROM keyword_rules WHERE keyword='otra'");
      const before = yield* rows(storedRules);
      const audited = yield* rows(auditEntries);
      yield* rows(`CREATE TRIGGER late_rule AFTER INSERT ON categories BEGIN
        INSERT INTO keyword_rules SELECT '${unknownId}',id,'tardia','${categoryIds.otros}','co-1',1,1 FROM users;
      END`);

      const late = yield* as(alice)(create("viajes", categoryIds.viajes));
      expect(late.status).toBe(400);
      expect(late.error?.message).toContain("at most 100");
      expect(yield* rows(storedRules)).toEqual(before);
      expect(yield* rows(`SELECT id FROM categories WHERE id='${categoryIds.viajes}'`)).toEqual([]);
      expect((yield* rows(auditEntries)).slice(audited.length)).toEqual([
        {
          operation: "categories.createKeywordRule",
          outcome: "validation_failed",
          record_type: "session_call",
        },
      ]);
    })
  );

  test.effect("lets a PAT do and discover only what its scopes allow", () =>
    Effect.gen(function* () {
      const { db, alice, rows, send, as } = yield* journey;
      const current = yield* Clock.currentTimeMillis;

      const provision = Effect.fnUntraced(function* (scope: "read" | "write") {
        const token = `fin_${scope.padEnd(8, "x")}_${"x".repeat(43)}`;
        yield* seedNativePAT({ db, userId: alice.user, token, scopes: [scope], current });

        return { authorization: `Bearer ${token}` };
      });

      const writer = yield* provision("write");
      const reader = yield* provision("read");

      const created = yield* send(writer, create("Rappi", categoryIds.domicilios));
      expect(created.status).toBe(201);
      const { id } = yield* Schema.decodeUnknownEffect(Rule)(created.data);
      expect(yield* rows(`${auditEntries} DESC LIMIT 1`)).toEqual([
        {
          operation: "categories.createKeywordRule",
          outcome: "accepted",
          record_type: "credential_call",
        },
      ]);
      expect(yield* send(reader, list)).toEqual({ status: 200, data: [created.data], next: [] });
      expect((yield* send(reader, create("uber", categoryIds.transporte))).status).toBe(403);
      expect((yield* send(reader, remove(id))).status).toBe(403);
      expect(yield* rows("SELECT id FROM keyword_rules")).toEqual([{ id }]);

      const unknown = remove(unknownId);
      const [byBrowser, byWriter] = yield* Effect.all([as(alice)(unknown), send(writer, unknown)]);
      expect([byBrowser.status, byWriter.status]).toEqual([404, 404]);
      expect(byBrowser.next?.map(({ tool }) => tool)).toEqual(["categories.listKeywordRules"]);
      expect(byWriter.next).toEqual([]);
    })
  );
});
