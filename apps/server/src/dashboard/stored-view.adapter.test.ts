import * as fc from "fast-check";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Schema } from "effect";
import { afterAll, afterEach, beforeEach, expect, vi } from "vitest";
import {
  closeSharedNativeRuntimes,
  grantProcessingForJourney,
  makeSharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { inProcessUserPlatform } from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import type { CreateTransactionInput } from "~/transactions/model.pure";
import {
  type Call,
  type EncodedWidget,
  issuePAT,
  readView,
  session,
  showWidgets,
  shownResults,
  widgetId,
} from "./journey.test-fixture";

const otros = "10000000-0000-4000-8000-000000000016";

const impuestos = "10000000-0000-4000-8000-000000000012";

beforeEach(() => {
  vi.setSystemTime("2026-03-20T15:00:00Z");
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(closeSharedNativeRuntimes);

type Movement = typeof CreateTransactionInput.Encoded;

const cop = (amount: string): Movement["money"] => ({ amount, currency: "COP" });

const movement = (facts: Partial<Movement>): Movement => ({
  money: cop("10"),
  direction: "outflow",
  categoryId: otros,
  occurredAt: "2026-03-10T18:00:00.000Z",
  ...facts,
});

const metric = (aggregation: "sum" | "average" | "maximum"): EncodedWidget => ({
  id: widgetId(1),
  type: "custom-metric",
  label: "Total",
  aggregation,
  period: "this-month",
});

const total = metric("sum");

const budgetBar: EncodedWidget = {
  id: widgetId(2),
  type: "budget-bar",
  categoryId: otros,
  currency: "COP",
};

const dayChart: EncodedWidget = {
  id: widgetId(3),
  type: "spending-chart",
  groupBy: "day",
  period: "this-month",
};

type ListWidget = Extract<EncodedWidget, { type: "transaction-list" }>;

const list = (index: number, settings: Partial<ListWidget> = {}): ListWidget => ({
  id: widgetId(index),
  type: "transaction-list",
  limit: 5,
  ...settings,
});

type Group = Readonly<{ currency: "COP" | "USD"; outflow: Movement["money"] }>;

const spent = (amount: string, currency: Group["currency"] = "COP"): Group => ({
  currency,
  outflow: { amount, currency },
});

type Spending = Readonly<{ moneyGroups: ReadonlyArray<Group> }>;

const spending = (...moneyGroups: ReadonlyArray<Group>): Spending => ({ moneyGroups });

type DayBucket = Spending & Readonly<{ key: { kind: "day"; date: string } }>;

type DaySpending = Readonly<{ buckets: ReadonlyArray<DayBucket> }>;

const onDay = (date: string, amount: string): DaySpending => ({
  buckets: [{ key: { kind: "day", date }, ...spending(spent(amount)) }],
});

const Created = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) });

const capture = (call: Call, facts: Partial<Movement>): Effect.Effect<string> =>
  call({ method: "POST", path: "/transactions", body: movement(facts) }).pipe(
    Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Created)(body)),
    Effect.orDie,
    Effect.map(({ data }) => data.id)
  );

const correct = (
  call: Call,
  id: string,
  [expectedRevision, changes]: readonly [number, Partial<Movement>]
): ReturnType<Call> =>
  call({ method: "PUT", path: `/transactions/${id}`, body: { expectedRevision, changes } });

const opened = Effect.fn(function* (...widgets: Parameters<ReturnType<typeof showWidgets>>[1]) {
  const db = yield* makeSharedNativeTransactionJourney(inProcessUserPlatform);
  yield* grantProcessingForJourney(db);
  const [alice, bob] = db.subjects;
  yield* showWidgets(db)(alice, widgets);

  const call: Call = (input) =>
    native(() => db.refillRequestBurst(alice.user)).pipe(Effect.andThen(session(db)(alice)(input)));

  return { db, alice, bob: session(db)(bob), call, view: shownResults(call) };
});

const listedIds = (
  results: Effect.Success<ReturnType<typeof shownResults>>
): ReadonlyArray<ReadonlyArray<string>> =>
  results.map((result) =>
    "transactions" in result ? result.transactions.map(({ id }) => id) : []
  );

const boundary = "2026-03-01T05:00:00.000Z";

const beforeBoundary = "2026-03-01T04:59:59.999Z";

const amountOf = (minor: bigint): string =>
  `${minor / 100n}.${String(minor % 100n).padStart(2, "0")}`.replace(/\.?0+$/u, "");

const histories = [
  { base: 109n, edited: 9001n, offset: 0 },
  ...(await fc.sample(
    fc.record({
      offset: fc.integer({ min: 1, max: 999 }),
      base: fc.bigInt({ min: 900719925474099301n, max: 999999999999999999n }),
      edited: fc.bigInt({ min: 1000000000000000001n, max: 1999999999999999999n }),
    }),
    { seed: 2832, numRuns: 2 }
  )),
];

const financialHistory = Effect.fn(function* ({
  base,
  edited,
  offset,
}: (typeof histories)[number]) {
  const { db, alice, bob, call, view } = yield* opened(total, budgetBar);
  const sql = (statement: string): Effect.Effect<unknown> => native(() => db.exec(statement));

  const restart = native(() =>
    db.runtime.unsafeEvictDurableObject("core", "UserStore", { name: alice.user })
  );

  const original = movement({
    money: cop(amountOf(base)),
    occurredAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(boundary) + offset)),
  });

  const dollars = (minor: bigint): Movement["money"] => ({
    currency: "USD",
    amount: amountOf(minor),
  });

  const moved = {
    money: dollars(edited),
    occurredAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(beforeBoundary) - offset)),
    categoryId: impuestos,
  };

  yield* capture(bob, original);
  expect(
    (yield* call({
      method: "POST",
      path: "/budgets",
      body: { categoryId: otros, cap: cop("500"), month: "2026-03" },
    })).status
  ).toBe(201);
  const { retry } = yield* issuePAT(db, alice, ["write"]);
  const request = retry("history")({ method: "POST", path: "/transactions", body: original });
  const receipt = yield* request;
  const first = (yield* Schema.decodeUnknownEffect(Created)(receipt.body)).data.id;
  const second = yield* capture(call, original);
  yield* native(() =>
    db.exec(
      "INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms) VALUES('00000000-0000-4000-8000-000000002856',?,?,'statement-line','CO','es-CO','America/Bogota','statement-v1',?)",
      alice.user,
      second,
      0
    )
  );

  const readRows = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.Array(Schema.Json) }));

  const sources = Effect.fn(function* (id: string) {
    const reply = yield* call({ method: "GET", path: `/transactions/${id}/source-attestations` });
    expect(reply.status).toBe(200);

    return (yield* readRows(reply.body)).data;
  });

  const manual = yield* sources(first);
  const imported = yield* sources(second);
  expect(manual).toMatchObject([{ transactionId: first, kind: "manual" }]);
  expect(imported).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ transactionId: second, kind: "manual" }),
      expect.objectContaining({
        transactionId: second,
        kind: "statement-line",
        interpretationRevision: "statement-v1",
      }),
    ])
  );
  expect(imported).toHaveLength(2);
  const pair = { firstTransactionId: first, secondTransactionId: second };
  const other = movement({ money: dollars(113n), occurredAt: boundary });
  yield* capture(call, other);
  const fixed = movement({ money: cop("1.07"), categoryId: impuestos });
  yield* capture(call, fixed);
  yield* capture(call, { direction: "inflow", money: cop("3.15") });

  const check = Effect.fn(function* ({
    copies,
    previous,
    ready,
    eligible,
  }: Readonly<{ copies: number; previous: boolean; ready: boolean; eligible: number }>) {
    const budget = cop(amountOf(BigInt(eligible) * base));
    const current = [spent(amountOf(BigInt(copies) * base + 107n)), spent("1.13", "USD")];
    const earlier = previous ? [spent(amountOf(edited), "USD")] : [];

    const listing = yield* call({ method: "GET", path: "/transactions" });

    const rows = yield* readRows(listing.body);

    expect(rows.data).toHaveLength(3 + copies + Number(previous));

    const report = yield* call({
      method: "GET",
      path: "/budget-status?timeZone=America/Bogota&month=2026-03",
    });

    expect(report.body).toMatchObject({ data: { statuses: [{ spent: budget }] } });

    const displayed = ready ? { results: yield* view } : { status: (yield* call(readView)).status };
    expect(displayed).toMatchObject(
      ready ? { results: [spending(...current), { spent: budget }] } : { status: 503 }
    );

    const compare = Effect.fn(function* (period: string, groups: ReadonlyArray<Group>) {
      const totals = yield* call({ method: "GET", path: "/transactions/totals?period=" + period });
      expect(totals.body).toMatchObject({
        data: {
          currencies: groups.map(({ currency, outflow }) => ({
            currency,
            outflow: { sum: outflow },
            inflow: { sum: { currency, amount: currency === "COP" ? "3.15" : "0" } },
          })),
        },
      });
    });

    yield* compare("this-month", current);
    yield* compare("last-month", earlier);
  });

  yield* check({ copies: 2, eligible: 2, previous: false, ready: true });
  expect((yield* call({ method: "POST", path: "/transactions/link", body: pair })).status).toBe(
    200
  );
  yield* check({ copies: 1, eligible: 1, previous: false, ready: true });

  expect((yield* correct(call, second, [0, { categoryId: impuestos }])).status).toBe(200);
  yield* check({ copies: 1, eligible: 0, previous: false, ready: true });

  const clear = Effect.gen(function* () {
    yield* sql("UPDATE transaction_projection_state SET readiness='dirty'");
    yield* sql("DELETE FROM transaction_projection_leaf");
    yield* sql("DELETE FROM transaction_projection_bucket");
    yield* sql("DELETE FROM transaction_projection_digit");
    yield* sql("UPDATE transaction_projection_state SET readiness='rebuilding'");
  });

  const rebuild =
    "INSERT INTO transaction_projection_leaf(user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision) SELECT user_id,id,amount,currency,direction,category_id,category_revision,counterparty,notes,occurred_at_ms,created_at_ms,revision FROM transaction_effective_source";

  yield* clear;
  yield* sql(rebuild + " ORDER BY id LIMIT 1");
  yield* check({ copies: 1, eligible: 0, previous: false, ready: false });
  expect((yield* correct(call, second, [1, moved])).status).toBe(200);
  yield* check({ copies: 0, eligible: 0, previous: true, ready: false });
  yield* restart;
  expect(yield* request).toEqual(receipt);
  yield* check({ copies: 0, eligible: 0, previous: true, ready: false });

  const byMember = yield* Effect.forEach([first, second], sources);

  for (const linked of byMember) {
    expect(linked).toHaveLength(3);

    for (const source of [...manual, ...imported]) expect(linked).toContainEqual(source);
  }

  yield* clear;
  yield* sql(rebuild);
  yield* sql("UPDATE transaction_projection_state SET readiness='ready'");
  yield* check({ copies: 0, eligible: 0, previous: true, ready: true });
  expect((yield* call({ method: "POST", path: "/transactions/unlink", body: pair })).status).toBe(
    200
  );
  yield* check({ copies: 1, eligible: 1, previous: true, ready: true });
  expect(yield* sources(first)).toEqual(manual);
  expect(yield* sources(second)).toEqual(imported);
  expect((yield* call({ method: "DELETE", path: "/transactions/" + second })).status).toBe(200);
  expect(yield* request).toEqual(receipt);
  expect(yield* sources(second)).toEqual(imported);
  yield* check({ copies: 1, eligible: 1, previous: false, ready: true });
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect.each(histories)(
    "compares financial views across a restart for $base cents",
    financialHistory
  );
  test.effect(
    "finds a Transaction by its current notes whatever the case and accents of their letters",
    () =>
      Effect.gen(function* () {
        const searches = ["Ñ", "FÉ", "CAFÉ CON PIÑA", "cafe con pina"];

        const { call, view } = yield* opened(
          total,
          ...searches.map((search, index) => list(index + 4, { search }))
        );

        const id = yield* capture(call, { notes: "Café con piña" });
        yield* capture(call, { notes: "Arepa" });
        const found = searches.map(() => ({ transactions: [{ id }] }));
        expect((yield* view).slice(1)).toMatchObject(found);
        yield* correct(call, id, [0, { notes: "Cafe con pina" }]);
        expect((yield* view).slice(1)).toMatchObject(found);
        yield* correct(call, id, [1, { notes: "Almuerzo" }]);
        expect((yield* view).slice(1)).toMatchObject(searches.map(() => ({ transactions: [] })));
      })
  );

  test.effect("follows a Correction and a deletion in the Budget status and the total", () =>
    Effect.gen(function* () {
      const { call, view } = yield* opened(budgetBar, total);
      const body = { categoryId: otros, cap: cop("100"), month: "2026-03" };
      expect((yield* call({ method: "POST", path: "/budgets", body })).status).toBe(201);
      const id = yield* capture(call, { money: cop("30.25") });
      yield* capture(call, { money: cop("10") });
      const under = { availability: "available", cap: cop("100"), spent: cop("40.25") };
      expect(yield* view).toMatchObject([
        { ...under, status: { type: "under", remaining: cop("59.75") } },
        spending(spent("40.25")),
      ]);

      expect((yield* correct(call, id, [0, { money: cop("90.5") }])).status).toBe(200);
      expect(yield* view).toMatchObject([
        { spent: cop("100.5"), status: { type: "over", overBy: cop("0.5") } },
        spending(spent("100.5")),
      ]);

      expect((yield* call({ method: "DELETE", path: `/transactions/${id}` })).status).toBe(200);
      expect(yield* view).toMatchObject([
        { spent: cop("10"), status: { type: "under", remaining: cop("90") } },
        spending(spent("10")),
      ]);
    })
  );

  test.effect("shows no Budget before the month it starts in", () =>
    Effect.gen(function* () {
      const { call, view } = yield* opened(budgetBar);
      const body = { categoryId: otros, cap: cop("100"), month: "2026-04" };
      expect((yield* call({ method: "POST", path: "/budgets", body })).status).toBe(201);
      expect(yield* view).toMatchObject([{ availability: "missing-budget" }]);
    })
  );

  test.effect("moves a Transaction across the month boundary with the User's time zone", () =>
    Effect.gen(function* () {
      const { db, call, view } = yield* opened(total);
      yield* native(() =>
        db.exec(
          "UPDATE users SET trial_started_at_ms=created_at_ms,trial_ends_at_ms=created_at_ms+604800000"
        )
      );
      yield* capture(call, { occurredAt: "2026-03-01T03:00:00.000Z" });

      const travel = (timeZone: string): ReturnType<Call> =>
        call({ method: "PATCH", path: "/user/preferences", body: { locale: "es-CO", timeZone } });

      expect(yield* view).toMatchObject([spending()]);
      expect((yield* travel("Europe/Madrid")).status).toBe(200);
      expect(yield* view).toMatchObject([spending(spent("10"))]);
      expect((yield* travel("America/Bogota")).status).toBe(200);
      expect(yield* view).toMatchObject([spending()]);
    })
  );

  test.effect("counts a linked pair once with its corrected and best attested facts", () =>
    Effect.gen(function* () {
      const { db, alice, call, view } = yield* opened(total, dayChart);
      const money = cop("9007199254740993.15");
      const visible = yield* capture(call, { money, occurredAt: "2026-03-10T18:00:00.000Z" });
      vi.setSystemTime("2026-03-20T15:10:00Z");
      const hidden = yield* capture(call, { money, occurredAt: "2026-03-11T18:00:00.000Z" });
      expect(yield* view).toMatchObject([spending(spent("18014398509481986.3")), {}]);

      const pair = { firstTransactionId: visible, secondTransactionId: hidden };
      const link = { method: "POST", path: "/transactions/link", body: pair };
      expect((yield* call(link)).status).toBe(200);
      expect(yield* view).toMatchObject([
        spending(spent("9007199254740993.15")),
        onDay("2026-03-10", "9007199254740993.15"),
      ]);

      yield* native(() =>
        db.exec(
          "INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms) VALUES('statement',?,?,'statement-line','CO','es-CO','America/Bogota','statement-v1',?)",
          alice.user,
          hidden,
          0
        )
      );
      expect(yield* view).toMatchObject([{}, onDay("2026-03-11", "9007199254740993.15")]);

      vi.setSystemTime("2026-03-20T15:20:00Z");
      expect((yield* correct(call, visible, [0, { money: cop("7.5") }])).status).toBe(200);
      expect(yield* view).toMatchObject([spending(spent("7.5")), {}]);
      expect((yield* call({ ...link, path: "/transactions/unlink" })).status).toBe(200);
      expect(yield* view).toMatchObject([spending(spent("9007199254741000.65")), {}]);
    })
  );

  test.effect("groups Currencies apart and never shows another User's Transactions", () =>
    Effect.gen(function* () {
      const { bob, call, view } = yield* opened(total, list(4));
      yield* capture(bob, { money: cop("500") });
      const dollars = yield* capture(call, { money: { amount: "3", currency: "USD" } });
      const pesos = yield* capture(call, { occurredAt: "2026-03-11T18:00:00.000Z" });
      expect(yield* view).toMatchObject([
        spending(spent("10"), spent("3", "USD")),
        { transactions: [{ id: pesos }, { id: dollars }] },
      ]);
    })
  );

  test.effect("agrees with 120 facts from the first instant of the local month", () =>
    Effect.gen(function* () {
      const { db, alice, view } = yield* opened(
        { id: widgetId(2), type: "spending-chart", groupBy: "category", period: "this-month" },
        metric("average"),
        { ...metric("maximum"), id: widgetId(3) },
        list(4, { limit: 50 })
      );

      yield* native(() =>
        db.exec(
          `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<120)
          INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms)
          SELECT printf('40000000-0000-4000-8000-%012d',i),?,iif(i=0,'5000',printf('%d',i)),'COP','outflow',iif(i%2=0,?,?),
            iif(i=0,unixepoch('2026-03-01T05:00:00Z')*1000-1,unixepoch('2026-03-01T05:00:00Z')*1000+(i-1)*3600000),0 FROM n`,
          alice.user,
          otros,
          impuestos
        )
      );

      const latest = Array.from({ length: 50 }, (_, index) => ({
        money: cop(String(120 - index)),
      }));

      expect(yield* view).toMatchObject([
        {
          appliedPeriod: { from: "2026-03-01T05:00:00.000Z" },
          buckets: [
            { key: { category: { id: impuestos } }, moneyGroups: [spent("3600")] },
            { key: { category: { id: otros } }, moneyGroups: [spent("3660")] },
          ],
        },
        spending(spent("60.5")),
        spending(spent("120")),
        { transactions: latest },
      ]);
    })
  );

  test.effect("answers 24 lists in one view, each with its own limit, filter and search", () =>
    Effect.gen(function* () {
      const settings: ReadonlyArray<Partial<ListWidget>> = [
        { limit: 1 },
        { categories: [impuestos] },
        { search: "pan" },
        { search: "tano" },
      ];

      const { call, view } = yield* opened(
        list(0, settings[0]),
        ...Array.from({ length: 23 }, (_, index) => list(index + 1, settings[(index + 1) % 4]))
      );

      const bread = yield* capture(call, { occurredAt: "2026-03-11T18:00:00.000Z", notes: "Pan" });

      const tax = yield* capture(call, {
        occurredAt: "2026-03-10T18:00:00.000Z",
        categoryId: impuestos,
        notes: "Pantano",
      });

      const other = yield* capture(call, { occurredAt: "2026-03-12T18:00:00.000Z" });

      const repeated = (...lists: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<unknown> =>
        Array.from({ length: 24 }, (_, index) => lists[index % 4]);

      const listed = view.pipe(Effect.map(listedIds));
      expect(yield* listed).toEqual(repeated([other], [tax], [bread, tax], [tax]));

      const newest = yield* capture(call, {
        occurredAt: "2026-03-13T18:00:00.000Z",
        categoryId: impuestos,
        notes: "Pan",
      });

      expect(yield* listed).toEqual(repeated([newest], [newest, tax], [newest, bread, tax], [tax]));
    })
  );

  test.effect("refuses a view that it cannot audit or whose projection is not ready", () =>
    Effect.gen(function* () {
      const { db, call } = yield* opened(total);

      const audited = native(() =>
        db.exec("SELECT outcome FROM audit_entries WHERE operation='dashboard.getDashboardView'")
      );

      expect((yield* call({ ...readView, path: "/dashboard/view?" })).status).toBe(200);
      expect(yield* audited).toEqual([{ outcome: "success" }]);

      yield* native(() =>
        db.exec(
          "CREATE TRIGGER lose_audit BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(IGNORE); END"
        )
      );
      expect((yield* call(readView)).status).toBe(503);
      yield* native(() => db.exec("DROP TRIGGER lose_audit"));
      yield* native(() => db.exec("UPDATE transaction_projection_state SET readiness='dirty'"));
      expect((yield* call(readView)).status).toBe(503);
      expect(yield* audited).toEqual([{ outcome: "success" }]);
      yield* native(() => db.exec("UPDATE transaction_projection_state SET readiness='ready'"));
      expect((yield* call(readView)).status).toBe(200);
    })
  );

  test.effect("refuses a capture it cannot project and a total that contradicts its facts", () =>
    Effect.gen(function* () {
      const { db, call, view } = yield* opened(total, list(4));
      const kept = yield* capture(call, {});
      const shown = [spending(spent("10")), { transactions: [{ id: kept }] }];

      yield* native(() =>
        db.exec(
          "CREATE TRIGGER lose_projection BEFORE INSERT ON transaction_projection_leaf BEGIN SELECT RAISE(ABORT,'lost'); END"
        )
      );
      expect(
        (yield* call({ method: "POST", path: "/transactions", body: movement({}) })).status
      ).toBe(503);
      yield* native(() => db.exec("DROP TRIGGER lose_projection"));
      expect(yield* view).toMatchObject(shown);

      yield* native(() => db.exec("UPDATE transaction_projection_digit SET digit_sum=digit_sum+1"));
      expect((yield* call(readView)).status).toBe(503);
    })
  );
});
