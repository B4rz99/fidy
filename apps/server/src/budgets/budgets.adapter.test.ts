import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import {
  category,
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  nativeBrowserWrite,
  seedNativePAT,
  sharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import type { UpdateTransactionInput } from "~/transactions/model.pure";
import { Budget, type CreateBudgetInput } from "./model.pure";

afterAll(closeSharedNativeRuntimes);

type Journey = Effect.Success<typeof sharedNativeTransactionJourney>;

type Subject = Journey["subjects"][number];

const absentBudget = "30000000-0000-4000-8000-000000000099";

const EncodedBudget = Schema.toEncoded(Budget);

const budgetIn = Schema.decodeUnknownEffect(Schema.Struct({ data: EncodedBudget }));

const resultsIn = Schema.decodeUnknownEffect(
  Schema.Struct({
    data: Schema.Struct({
      results: Schema.Tuple([
        Schema.Struct({ output: Schema.Struct({ data: EncodedBudget }) }),
        Schema.Struct({ output: Schema.Struct({ data: EncodedBudget }) }),
      ]),
    }),
  })
);

type ChildOutput = Readonly<{ output: Readonly<{ data: ReturnType<typeof saved> | string }> }>;

const output = (data: ReturnType<typeof saved> | string): ChildOutput => ({
  output: { data },
});

const transactionIn = Schema.decodeUnknownEffect(
  Schema.Struct({ data: Schema.Struct({ id: Schema.String }) })
);

const reportIn = Schema.decodeUnknownEffect(
  Schema.Struct({
    data: Schema.Struct({
      statuses: Schema.Tuple([Schema.Struct({ spent: Schema.Struct({ amount: Schema.String }) })]),
    }),
  })
);

type BudgetInput = typeof CreateBudgetInput.Encoded;

const budgetInput = (
  amount: string,
  currency: BudgetInput["cap"]["currency"] = "COP"
): BudgetInput => ({
  categoryId: category,
  cap: { amount, currency },
  month: "2025-01",
  groupName: currency,
});

const saved = (...input: Parameters<typeof budgetInput>): Omit<BudgetInput, "month"> => {
  const { month: _month, ...budget } = budgetInput(...input);

  return budget;
};

const answer = Effect.fn(function* (sent: Effect.Effect<Response>) {
  const response = yield* sent;
  const body = yield* native(() => response.json());

  return { status: response.status, body };
});

type Answer = Effect.Success<ReturnType<typeof answer>>;

type Send = (method: string, path: string, body?: unknown) => Effect.Effect<Answer>;

const browserOf =
  (db: Journey, subject: Subject): Send =>
  (method, path, body) =>
    answer(nativeBrowserWrite(db)(subject, { path, method, body }));

type Rows = Awaited<ReturnType<Journey["exec"]>>;

const rowsOf =
  (db: Journey, { user }: Subject) =>
  (sql: string, ...params: ReadonlyArray<string | number>): Effect.Effect<Rows> =>
    native(() => db.owner(user).exec(sql, ...params));

const auditOf = (db: Journey, subject: Subject): Effect.Effect<Rows> =>
  rowsOf(db, subject)("SELECT operation,outcome FROM audit_entries ORDER BY rowid");

const refill = (db: Journey, { user }: Subject): Effect.Effect<void> =>
  native(() => db.refillRequestBurst(user));

const patOf = Effect.fn(function* (
  db: Journey,
  { user }: Subject,
  { shortId, scopes }: Readonly<{ shortId: string; scopes: ReadonlyArray<"read" | "write"> }>
) {
  const token = `fin_${shortId}_${"b".repeat(43)}`;
  const current = yield* Clock.currentTimeMillis;
  yield* seedNativePAT({ db, userId: user, token, scopes, current });

  return (key: string): Send =>
    (method, path, body) => {
      const headers = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "Fidy-Retry-Key": key,
      };

      const init = { method, headers, body: JSON.stringify(body) };

      return answer(native(() => db.send(new Request("https://api.fidyapp.com" + path, init))));
    };
});

type Spend = Readonly<{ currency: string; amount: string }>;

const sortedSpending = (statuses: ReadonlyArray<{ spent: Spend }>): ReadonlyArray<Spend> =>
  statuses
    .map(({ spent }) => spent)
    .sort((left, right) => left.currency.localeCompare(right.currency));

const statusPath = "/budget-status?timeZone=America/Bogota";

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("keeps a Budget with its User and audits every refused operation", () =>
    Effect.gen(function* () {
      const db = yield* sharedNativeTransactionJourney.pipe(Effect.tap(grantProcessingForJourney));
      const [alice, bob] = db.subjects;
      const owner = browserOf(db, alice);
      const stranger = browserOf(db, bob);
      const exact = budgetInput("9007199254740993.15", "USD");

      const created = yield* owner("POST", "/budgets", exact);
      expect(created).toMatchObject({
        status: 201,
        body: { data: saved("9007199254740993.15", "USD") },
      });
      const { data: budget } = yield* budgetIn(created.body);
      const path = "/budgets/" + budget.id;

      expect(yield* owner("GET", statusPath + "&month=2025-01")).toMatchObject({
        status: 200,
        body: { data: { initialized: true, statuses: [{ type: "under", budget }] } },
      });

      const foreign = yield* Effect.all([
        stranger("GET", path),
        stranger("PUT", path, budgetInput("1", "USD")),
        stranger("DELETE", path),
      ]);

      expect(foreign.map(({ status }) => status)).toStrictEqual([404, 404, 404]);
      expect(yield* auditOf(db, bob)).toStrictEqual([
        { operation: "budgets.getBudget", outcome: "not_found" },
        { operation: "budgets.updateBudget", outcome: "not_found" },
        { operation: "budgets.deleteBudget", outcome: "not_found" },
      ]);

      const refused = yield* Effect.all([
        owner("POST", "/budgets", budgetInput("0")),
        owner("PUT", path, budgetInput("5", "EUR")),
        owner("DELETE", "/budgets/" + absentBudget),
        owner("DELETE", "/budgets/budget"),
        owner("GET", statusPath + "&month=2025-13"),
      ]);

      expect(refused.map(({ status }) => status)).toStrictEqual([400, 400, 404, 404, 400]);
      expect(yield* owner("GET", path)).toMatchObject({ status: 200, body: { data: budget } });
      expect(yield* auditOf(db, alice)).toStrictEqual([
        { operation: "budgets.createBudget", outcome: "success" },
        { operation: "budgets.getBudgetStatus", outcome: "success" },
        { operation: "budgets.createBudget", outcome: "validation_failed" },
        { operation: "budgets.updateBudget", outcome: "validation_failed" },
        { operation: "budgets.deleteBudget", outcome: "not_found" },
        { operation: "budgets.deleteBudget", outcome: "not_found" },
        { operation: "budgets.getBudgetStatus", outcome: "validation_failed" },
        { operation: "budgets.getBudget", outcome: "success" },
      ]);
    })
  );

  test.effect("limits a PAT to the Budget operations of its scope", () =>
    Effect.gen(function* () {
      const db = yield* sharedNativeTransactionJourney.pipe(Effect.tap(grantProcessingForJourney));
      const [alice] = db.subjects;
      const reader = yield* patOf(db, alice, { shortId: "budgread", scopes: ["read"] });
      const writer = yield* patOf(db, alice, { shortId: "budgwrit", scopes: ["write"] });

      const created = yield* writer("create")("POST", "/budgets", budgetInput("40"));
      const { data: budget } = yield* budgetIn(created.body);
      const path = "/budgets/" + budget.id;

      const denied = yield* Effect.all([
        reader("denied")("POST", "/budgets", budgetInput("5", "USD")),
        reader("other")("DELETE", path),
        writer("other")("GET", path),
        writer("other")("GET", statusPath),
      ]);

      expect(denied.map(({ status }) => status)).toStrictEqual([403, 403, 403, 403]);
      expect(yield* reader("other")("GET", "/budgets")).toMatchObject({
        status: 200,
        body: { data: [budget] },
      });
    })
  );

  test.effect("stores one PAT Budget write per retry key, or nothing without its Audit entry", () =>
    Effect.gen(function* () {
      const db = yield* sharedNativeTransactionJourney.pipe(Effect.tap(grantProcessingForJourney));
      const [alice] = db.subjects;
      const rows = rowsOf(db, alice);
      const pat = yield* patOf(db, alice, { shortId: "budgetry", scopes: ["write"] });
      const input = budgetInput("40");
      const create = pat("create")("POST", "/budgets", input);

      const stored = rows(
        "SELECT (SELECT count(*) FROM budgets) AS budgets,(SELECT count(*) FROM budget_month_plan_records) AS plans,(SELECT count(*) FROM canonical_request_receipts) AS receipts,(SELECT count(*) FROM commercial_allowance_consumptions) AS charges,(SELECT count(*) FROM audit_entries WHERE record_type='credential_call') AS calls,(SELECT count(*) FROM audit_entries WHERE record_type<>'credential_call') AS admissions"
      );

      yield* rows(
        "CREATE TRIGGER refused_audit BEFORE INSERT ON audit_entries WHEN NEW.record_type='credential_call' BEGIN SELECT RAISE(ABORT,'refused_audit'); END"
      );
      expect((yield* create).status).toBe(503);
      expect(yield* stored).toStrictEqual([
        { budgets: 0, plans: 0, receipts: 0, charges: 0, calls: 0, admissions: 0 },
      ]);
      yield* rows("DROP TRIGGER refused_audit");

      const [created, repeated] = yield* Effect.all([create, create], { concurrency: 2 });
      expect(created).toMatchObject({ status: 201, body: { data: saved("40") } });
      expect(repeated).toStrictEqual(created);
      expect(yield* stored).toStrictEqual([
        { budgets: 1, plans: 2, receipts: 1, charges: 1, calls: 2, admissions: 1 },
      ]);

      const { data: budget } = yield* budgetIn(created.body);
      const path = "/budgets/" + budget.id;
      const update = pat("update")("PUT", path, budgetInput("70"));
      const updated = yield* update;
      expect(updated).toMatchObject({ status: 200, body: { data: saved("70") } });
      expect(yield* update).toStrictEqual(updated);
      expect(yield* create).toStrictEqual(created);
      expect((yield* pat("update")("DELETE", path)).status).toBe(400);

      const remove = pat("delete")("DELETE", path);
      const removed = yield* remove;
      expect(removed).toMatchObject({ status: 200, body: { data: budget.id } });
      expect(yield* remove).toStrictEqual(removed);

      yield* rows("UPDATE pats SET revoked_at_ms=created_at_ms+1");
      yield* refill(db, alice);
      expect((yield* create).status).toBe(401);
    })
  );

  test.effect("commits Budget changes of an atomic batch together or not at all", () =>
    Effect.gen(function* () {
      const db = yield* sharedNativeTransactionJourney.pipe(Effect.tap(grantProcessingForJourney));
      const [alice] = db.subjects;
      const rows = rowsOf(db, alice);
      const send = browserOf(db, alice);

      const batch = (...calls: ReadonlyArray<readonly [string, unknown]>): ReturnType<Send> =>
        send("POST", "/operations/atomic-batch", {
          calls: calls.map(([operation, input], index) => ({
            callId: `60000000-0000-4000-8000-00000000000${index}`,
            operation: "budgets." + operation,
            input,
          })),
        });

      const refusals = rows(
        "SELECT operation,outcome FROM audit_entries WHERE outcome<>'success' ORDER BY rowid"
      );

      const pair = yield* batch(
        ["createBudget", { payload: budgetInput("40") }],
        ["createBudget", { payload: budgetInput("7", "USD") }]
      );

      expect(pair).toMatchObject({
        status: 200,
        body: { data: { results: [saved("40"), saved("7", "USD")].map(output) } },
      });
      const [kept, dropped] = (yield* resultsIn(pair.body)).data.results;
      const params = { id: kept.output.data.id };

      const update = (amount: string): readonly [string, unknown] => [
        "updateBudget",
        { params, payload: budgetInput(amount) },
      ];

      const mixed = yield* batch(
        ["createBudget", { payload: budgetInput("9", "EUR") }],
        update("55"),
        ["deleteBudget", { params: { id: dropped.output.data.id } }]
      );

      expect(mixed).toMatchObject({
        status: 200,
        body: {
          data: {
            results: [saved("9", "EUR"), saved("55"), dropped.output.data.id].map(output),
          },
        },
      });

      expect(yield* batch(["deleteBudget", { params }], update("60"))).toMatchObject({
        status: 400,
        body: {
          error: { code: "not_found", failedCallIndex: 1, operation: "budgets.updateBudget" },
        },
      });

      const caps = rows(
        "SELECT b.currency,p.cap FROM budgets b JOIN budget_month_plan_records p ON p.kind='cap' AND p.budget_id=b.id ORDER BY b.currency"
      );

      const committed = [
        { currency: "COP", cap: "55" },
        { currency: "EUR", cap: "9" },
      ];

      expect(yield* caps).toStrictEqual(committed);
      expect(yield* refusals).toStrictEqual([
        { operation: "budgets.updateBudget", outcome: "not_found" },
        { operation: "operations.executeAtomicBatch", outcome: "validation_failed" },
      ]);

      yield* rows(
        "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<16) INSERT INTO categories SELECT printf('10000000-0000-4000-8000-%012d',i),'Otros',100+i FROM seq WHERE true ON CONFLICT DO NOTHING"
      );
      yield* rows(
        "INSERT INTO budgets(id,user_id,category_id,category_revision,currency,cap,created_at_ms,updated_at_ms,group_name) SELECT printf('40000000-0000-4000-8000-%012d',row_number() OVER ()),?,c.id,'co-1',k.value,'1',0,0,k.value FROM categories c,json_each(?) k LIMIT 125",
        alice.user,
        '["AED","AUD","BRL","CAD","CHF","CLP","CNY","DKK"]'
      );

      expect(
        yield* batch(
          ["createBudget", { payload: budgetInput("3", "USD") }],
          ["createBudget", { payload: budgetInput("4", "GBP") }]
        )
      ).toMatchObject({
        status: 400,
        body: {
          error: {
            code: "validation_failed",
            failedCallIndex: 1,
            operation: "budgets.createBudget",
          },
        },
      });
      expect(yield* caps).toStrictEqual(committed);
      expect(yield* refusals).toStrictEqual([
        { operation: "budgets.updateBudget", outcome: "not_found" },
        { operation: "operations.executeAtomicBatch", outcome: "validation_failed" },
        { operation: "budgets.createBudget", outcome: "validation_failed" },
        { operation: "operations.executeAtomicBatch", outcome: "validation_failed" },
      ]);

      const last = yield* Effect.all(
        [
          send("POST", "/budgets", budgetInput("3", "USD")),
          send("POST", "/budgets", budgetInput("4", "GBP")),
        ],
        { concurrency: 2 }
      );

      expect(
        last.map(({ status }) => status).toSorted((left, right) => left - right)
      ).toStrictEqual([201, 400]);
      expect(yield* rows("SELECT count(*) AS count FROM budgets")).toStrictEqual([{ count: 128 }]);

      const sameGroup = { ...budgetInput("8", "GBP"), groupName: "COP" };

      const regrouped = [
        "updateBudget",
        {
          params,
          payload: { month: "2025-01", group: { from: "COP", name: "COP", currency: "GBP" } },
        },
      ] as const;

      const unchanged = yield* caps;

      const conflict = {
        status: 400,
        body: { error: { message: "Two children address the same retained target." } },
      };

      expect(yield* batch(regrouped, ["createBudget", { payload: sameGroup }])).toMatchObject(
        conflict
      );
      expect(yield* batch(regrouped, update("70"))).toMatchObject(conflict);
      expect(yield* caps).toStrictEqual(unchanged);
    })
  );

  test.effect("follows corrected and linked Transactions while stored crossings stay", () =>
    Effect.gen(function* () {
      const db = yield* sharedNativeTransactionJourney;
      const [alice, bob] = db.subjects;
      const rows = rowsOf(db, alice);
      const send = browserOf(db, alice);

      yield* rows(
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',0)",
        alice.user
      );
      const created = yield* budgetIn((yield* send("POST", "/budgets", budgetInput("100"))).body);
      const occurredAt = created.data.createdAt;

      yield* rowsOf(db, bob)(
        "INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) VALUES (?,?,'120.5','COP','outflow',?,?,0)",
        absentBudget,
        bob.user,
        category,
        DateTime.toEpochMillis(DateTime.makeUnsafe(occurredAt))
      );
      yield* rows("UPDATE category_opportunities SET next_ms=4102444800000");

      const capture = Effect.fn(function* () {
        const { body } = yield* send("POST", "/transactions", {
          money: { amount: "120.5", currency: "COP" },
          direction: "outflow",
          categoryId: category,
          occurredAt,
        });

        return (yield* transactionIn(body)).data.id;
      });

      const crossings = rows(
        "SELECT threshold,grant_id,crossing_json->>'$.cap.amount' AS cap,crossing_json->>'$.spent.amount' AS spent FROM budget_threshold_crossings ORDER BY threshold"
      );

      const spent = send("GET", statusPath).pipe(
        Effect.flatMap(({ body }) => reportIn(body)),
        Effect.map(({ data }) => data.statuses[0].spent.amount)
      );

      const crossed = [
        { threshold: 80, grant_id: null, cap: "100", spent: "120.5" },
        { threshold: 100, grant_id: null, cap: "100", spent: "120.5" },
      ];

      const first = yield* capture();
      expect(yield* crossings).toStrictEqual(crossed);
      const second = yield* capture();

      const foreign = yield* send("POST", "/transactions/link", {
        firstTransactionId: first,
        secondTransactionId: absentBudget,
      });

      expect(foreign.status).toBe(404);
      expect(yield* spent).toBe("241");

      const pair = { firstTransactionId: first, secondTransactionId: second };
      expect((yield* send("POST", "/transactions/link", pair)).status).toBe(200);
      expect(yield* spent).toBe("120.5");
      yield* refill(db, alice);

      const revision = rows("SELECT fact_revision AS revision FROM transaction_projection_state");

      const correct = Effect.fn(function* (
        id: string,
        expectedRevision: number,
        changes: typeof UpdateTransactionInput.Encoded.changes
      ) {
        const before = yield* revision;
        const { status } = yield* send("PUT", "/transactions/" + id, { expectedRevision, changes });

        expect(yield* revision).not.toEqual(before);

        return { status, spent: yield* spent };
      });

      expect(yield* correct(first, 0, { money: { amount: "50", currency: "COP" } })).toStrictEqual({
        status: 200,
        spent: "50",
      });
      expect(yield* correct(second, 0, { money: { amount: "70", currency: "COP" } })).toStrictEqual(
        { status: 200, spent: "70" }
      );
      expect(yield* correct(first, 1, { notes: "Almuerzo" })).toStrictEqual({
        status: 200,
        spent: "70",
      });
      expect((yield* send("POST", "/transactions/unlink", pair)).status).toBe(200);
      expect(yield* spent).toBe("120");

      expect(yield* crossings).toStrictEqual(crossed);
      expect(yield* rows("SELECT next_ms,closed_ms FROM category_opportunities")).toStrictEqual([
        { next_ms: 4102444800000, closed_ms: null },
      ]);
      expect(yield* rows("SELECT * FROM category_alert_groups")).toStrictEqual([]);
      expect(yield* rowsOf(db, bob)("SELECT * FROM budget_threshold_crossings")).toStrictEqual([]);
    })
  );

  test.effect(
    "reads both budget months through a linked correction interrupting an owner rebuild",
    () =>
      Effect.gen(function* () {
        const db = yield* sharedNativeTransactionJourney;
        const [alice] = db.subjects;
        const rows = rowsOf(db, alice);
        const send = browserOf(db, alice);
        yield* rows(
          "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',0)",
          alice.user
        );
        const created = yield* budgetIn((yield* send("POST", "/budgets", budgetInput("100"))).body);
        const now = created.data.createdAt;

        const localDate = DateTime.makeUnsafe(now).pipe(
          DateTime.subtract({ hours: 5 }),
          DateTime.formatIsoDate
        );

        const month = localDate.slice(0, 7);

        const earlier = DateTime.subtract(DateTime.makeUnsafe(month + "-01T12:00:00Z"), {
          days: 1,
        });

        const previous = DateTime.formatIsoDate(earlier).slice(0, 7);
        expect((yield* send("POST", "/budgets", budgetInput("100", "USD"))).status).toBe(201);

        const capture = Effect.fn(function* (currency: string, occurredAt: string) {
          const response = yield* send("POST", "/transactions", {
            money: { amount: "120", currency },
            direction: "outflow",
            categoryId: category,
            occurredAt,
          });

          return (yield* transactionIn(response.body)).data.id;
        });

        const first = yield* capture("COP", now);
        const second = yield* capture("COP", now);
        yield* capture("USD", now);
        yield* capture("COP", DateTime.formatIso(earlier));
        const pair = { firstTransactionId: first, secondTransactionId: second };

        const statuses = Schema.decodeUnknownEffect(
          Schema.Struct({
            data: Schema.Struct({
              statuses: Schema.Array(
                Schema.Struct({
                  spent: Schema.Struct({ currency: Schema.String, amount: Schema.String }),
                })
              ),
            }),
          })
        );

        const compare = Effect.fn(function* (period: string) {
          yield* refill(db, alice);
          const report = yield* send("GET", statusPath + "&month=" + period);
          const { data } = yield* statuses(report.body);

          const sums = yield* rows(
            "SELECT c.value AS currency,CAST(coalesce(sum(CAST(t.amount AS INTEGER)),0) AS TEXT) AS amount FROM json_each('[\"COP\",\"USD\"]') c LEFT JOIN transaction_effective_source t ON t.currency=c.value AND strftime('%Y-%m',t.occurred_at_ms/1000,'unixepoch','-5 hours')=? AND t.direction='outflow' AND t.category_id=? GROUP BY c.value ORDER BY c.value",
            period,
            category
          );

          expect(sortedSpending(data.statuses)).toEqual(sums);
        });

        const both = compare(previous).pipe(Effect.andThen(compare(month)));
        yield* both;
        expect((yield* send("POST", "/transactions/link", pair)).status).toBe(200);
        yield* both;

        const clear = Effect.gen(function* () {
          yield* rows("UPDATE transaction_projection_state SET readiness='dirty'");
          yield* rows("DELETE FROM transaction_projection_leaf");
          yield* rows("DELETE FROM transaction_projection_bucket");
          yield* rows("DELETE FROM transaction_projection_digit");
          yield* rows("UPDATE transaction_projection_state SET readiness='rebuilding'");
        });

        const rebuild =
          "INSERT INTO transaction_projection_leaf(user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision) SELECT user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision FROM transaction_effective_source";

        yield* clear;
        yield* rows(rebuild + " ORDER BY id LIMIT 1");
        expect(
          (yield* send("PUT", "/transactions/" + second, {
            expectedRevision: 0,
            changes: {
              money: { currency: "USD", amount: "90" },
              occurredAt: DateTime.formatIso(earlier),
            },
          })).status
        ).toBe(200);
        expect(yield* rows("SELECT readiness FROM transaction_projection_state")).toEqual([
          { readiness: "dirty" },
        ]);
        yield* both;
        yield* clear;
        yield* rows(rebuild);
        yield* rows("UPDATE transaction_projection_state SET readiness='ready'");
        yield* both;
        expect((yield* send("POST", "/transactions/unlink", pair)).status).toBe(200);
        yield* both;
        expect((yield* send("DELETE", "/transactions/" + second)).status).toBe(200);
        yield* both;
        expect(
          yield* rows(
            "SELECT threshold,count(*) AS n,count(DISTINCT budget_id) AS budgets,count(DISTINCT month_start) AS months FROM budget_threshold_crossings GROUP BY threshold ORDER BY threshold"
          )
        ).toEqual([
          { threshold: 80, n: 2, budgets: 2, months: 1 },
          { threshold: 100, n: 2, budgets: 2, months: 1 },
        ]);
      })
  );
});
