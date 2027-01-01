import * as fc from "fast-check";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect, Equal, Option, Schema, Struct } from "effect";
import { operationCatalog } from "~/api";
import { afterAll, afterEach, beforeEach, expect } from "vitest";
import { HostedTurnProcessing, HostedTurnProposal } from "~/agent/declarations";
import { DisclosureSnapshot } from "~/consent/declarations";
import { whatsappSignupDisclosure } from "~/consent/operations";
import { newId } from "~/secret-material/secret-material";
import { admitPurge, caseDriver } from "~/test-support/erasure-purge.test-fixture";
import {
  type NativeSubject,
  category,
  closeSharedNativeRuntimes,
  makeNativeTransactionJourney,
  makeSharedNativeTransactionJourney,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import { type CreateTransactionInput, type Transaction } from "./model.pure";
import {
  type SettledOwner,
  native,
  nativeHostedPlatform,
  nativePurgePlatform,
  nativeTransactionReadPlatform,
  settledRows,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";

afterAll(closeSharedNativeRuntimes);

type Database = Effect.Success<ReturnType<typeof makeNativeTransactionJourney>>;

type Call = Readonly<{ path: string }> &
  Partial<Readonly<{ method: "POST" | "PUT" | "DELETE"; body: Schema.Json; retryKey: string }>>;

const post = (path: string, body: Schema.Json): Call => ({ path, method: "POST", body });

const Body = Schema.fromJsonString(Schema.Json);

const replaySeed = 2834;

const observed: Array<string> = [];

const historyTrace: Array<string> = [];

const actors = new Set<string>();

beforeEach(() => {
  observed.length = 0;
  actors.clear();
  historyTrace.length = 0;
});

afterEach(({ task }) => {
  Object.assign(task.meta, {
    calls: observed.slice(),
    historyTrace: historyTrace.slice(),
    actors: actors.size,
    checks: expect.getState().assertionCalls,
  });
});

it("assembles the Transaction isolation inventory", ({ task }) => {
  const inventory = operationCatalog.operations
    .filter(({ id }) => id.startsWith("transactions."))
    .map(({ id, method, route, policy, atomicBatchEligible, httpFields }) => ({
      id,
      method,
      route,
      policy,
      atomicBatchEligible,
      httpFields,
    }));

  expect(inventory.length).toBeGreaterThan(0);
  Object.assign(task.meta, { inventory, replaySeed });
});

const sendAs =
  (db: Database, actor: string, credentials: Readonly<Record<string, string>>) =>
  (call: Call): Effect.Effect<Reply> =>
    Effect.gen(function* () {
      const headers = new Headers({ ...credentials, "content-type": "application/json" });

      if (call.retryKey !== undefined) headers.set("fidy-retry-key", call.retryKey);

      const response = yield* native(() =>
        db.send(
          new Request("https://api.fidyapp.com" + call.path, {
            method: call.method ?? "GET",
            headers,
            body: call.body === undefined ? null : JSON.stringify(call.body),
          })
        )
      );

      const text = yield* native(() => response.text());
      actors.add(actor);
      const route = call.path.split("?")[0]?.replace(/\/[a-f0-9-]{36}(?=\/|$)/u, "/:id");
      observed.push([call.method ?? "GET", route, response.status].join(" "));

      const body = text === "" ? null : yield* Schema.decodeEffect(Body)(text);

      if (call.method === undefined) observeHistory({ db, actor, headers, path: call.path, body });

      return {
        status: response.status,
        remaining: Option.fromNullOr(response.headers.get("fidy-canonical-remaining")),
        body,
      };
    }).pipe(Effect.orDie);

type Reply = Readonly<{ status: number; remaining: Option.Option<string>; body: Schema.Json }>;

const auditSql =
  "SELECT record_type||' '||operation||' '||outcome AS call FROM audit_entries WHERE record_type<>'request_admission' ORDER BY rowid";

const accepted = "credential_call transactions.createTransaction accepted";

const audited = "session_call transactions.listTransactions success";

const list = { path: "/transactions" };

const unavailable = { status: 503, body: { error: { code: "unavailable" } } };

const userOf = Effect.fnUntraced(function* (db: Database, subject: NativeSubject) {
  const owner = yield* Effect.sync(() => db.owner(subject.user));

  const rows = Effect.fnUntraced(function* (
    sql: string,
    ...bindings: ReadonlyArray<string | number>
  ) {
    return yield* native(() => owner.exec(sql, ...bindings));
  });

  const pat = Effect.fnUntraced(function* (scope: "read" | "write") {
    const token = `fin_${newId().slice(0, 8)}_${"x".repeat(43)}`;
    const current = yield* Clock.currentTimeMillis;
    yield* seedNativePAT({ db, userId: subject.user, token, scopes: [scope], current });

    return sendAs(db, subject.user, { authorization: "Bearer " + token });
  });

  return {
    id: subject.user,
    rows,
    pat,
    audits: rows(auditSql).pipe(Effect.map((calls) => calls.map(({ call }) => call))),
    evict: native(() =>
      db.runtime.unsafeEvictDurableObject("core", "UserStore", { name: subject.user })
    ),
    browser: sendAs(db, subject.user, {
      origin: "https://app.fidyapp.com",
      cookie: "__Host-fidy_session=" + subject.bearer,
      "fidy-session-binding": subject.session,
    }),
  };
});

type User = Effect.Success<ReturnType<typeof userOf>>;

const usersOf = Effect.fnUntraced(function* (db: Database) {
  return {
    db,
    alice: yield* userOf(db, db.subjects[0]),
    bob: yield* userOf(db, db.subjects[1]),
  };
});

const hostedUsers = makeSharedNativeTransactionJourney(nativeHostedPlatform).pipe(
  Effect.flatMap(usersOf)
);

const ceiling = 16 * 1024 * 1024;

const boundedUsers = makeSharedNativeTransactionJourney(
  nativeTransactionReadPlatform,
  String(ceiling)
).pipe(Effect.flatMap(usersOf));

const transactionId = (index: number): string =>
  `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const hour = 3_600_000;

const day = 24 * hour;

const base = Date.parse("2026-03-10T15:00:00.000Z");

const occurred = (index: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(base - index * hour));

const created = DateTime.formatIso(DateTime.makeUnsafe(base + day));

type Retained = Readonly<{ index: number }> &
  Partial<Readonly<{ amount: string; counterparty: string; direction: "inflow" | "outflow" }>>;

const record = ({
  index,
  amount = "45000",
  counterparty = "Éxito",
  direction = "outflow",
}: Retained): typeof Transaction.Encoded => ({
  id: transactionId(index),
  money: { amount, currency: "COP" },
  direction,
  counterparty,
  categoryId: category,
  occurredAt: occurred(index),
  createdAt: created,
  revision: 0,
});

const historyQueries = new Map([
  ["counterparty=Caf%C3%A9+Central&direction=outflow", "list"],
  ["q=cafe", "shared"],
  ["q=cafe&currency=COP&amount=12500.50&limit=1", "first"],
  ["q=Solobob", "exclusive"],
]);

const historyResult = (body: Schema.Json): string => {
  const coffee = { index: 1, amount: "12500.5", counterparty: "Café Central" };
  const canteen = record({ index: 2, amount: "12500.5", counterparty: "Cafetería Sur" });
  const refund = record({ index: 3, counterparty: "Café Central", direction: "inflow" });

  const records = [
    ["empty", []],
    ["primary", [record(coffee)]],
    ["matches", [record(coffee), canteen, refund]],
    ["second", [canteen]],
    ["peer", [record({ ...coffee, index: 9 })]],
    ["marker", [record({ index: 8, counterparty: "Solobob" })]],
  ] as const;

  const match = records.find(([, data]) => Equal.equals(body, { data, next: [] }));

  if (match !== undefined) return match[0];

  if (
    Equal.equals(body, {
      data: [record(coffee)],
      next: [
        {
          tool: "transactions.searchTransactions",
          args: {
            query: {
              q: "cafe",
              limit: "1",
              currency: "COP",
              amount: "12500.5",
              cursor: `${occurred(1)}|${created}|${transactionId(1)}|4`,
            },
          },
          hint: "Continue browsing the next page of your FinancialRecord.",
        },
      ],
    })
  ) {
    return "continued";
  }

  return "unexpected";
};

const observeHistory = (
  request: Readonly<{
    db: Database;
    actor: string;
    headers: Headers;
    path: string;
    body: Schema.Json;
  }>
): void => {
  const { db, actor, headers, path, body } = request;
  const url = new URL(path, "https://fixture.invalid");

  if (url.pathname !== "/transactions" && url.pathname !== "/transactions/search") return;
  const role = db.subjects.findIndex((subject) => subject.user === actor);
  const channel = headers.has("authorization") ? "pat" : "browser";

  const continuation = new URLSearchParams({
    q: "cafe",
    limit: "1",
    currency: "COP",
    amount: "12500.5",
    cursor: `${occurred(1)}|${created}|${transactionId(1)}|4`,
  });

  const query = url.searchParams.toString();
  const kind = query === continuation.toString() ? "page" : (historyQueries.get(query) ?? "other");
  historyTrace.push([role, channel, url.pathname, kind, historyResult(body)].join(" "));
};

const retain = Effect.fnUntraced(function* (user: User, ...facts: ReadonlyArray<Retained>) {
  yield* user.rows(
    "INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,occurred_at_ms,created_at_ms) SELECT value->>'id',?,value->>'$.money.amount',value->>'$.money.currency',value->>'direction',value->>'counterparty',value->>'categoryId',unixepoch(value->>'occurredAt')*1000,unixepoch(value->>'createdAt')*1000 FROM json_each(?)",
    user.id,
    yield* Schema.encodeEffect(Body)(facts.map(record))
  );
});

const grantProcessing = Effect.fnUntraced(function* (user: User) {
  const disclosure = yield* Schema.encodeEffect(Schema.fromJsonString(DisclosureSnapshot))(
    whatsappSignupDisclosure()
  );

  yield* user.rows(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,disclosure_json) VALUES(?,?,'processing_grant',?,?)",
    newId(),
    user.id,
    yield* Clock.currentTimeMillis,
    disclosure
  );
});

const Outcomes = Schema.Array(Schema.Struct({ tag: Schema.String, body: Body }));

const hostedTurn = Effect.fnUntraced(function* (
  { db, user }: Readonly<{ db: Database; user: User }>,
  tools: ReadonlyArray<Readonly<{ name: string; arguments: Schema.Json }>>
) {
  const provider = (yield* native(() =>
    db.runtime.getDurableObjectNamespace("CONTROL", "hosted-provider")
  )).getByName("provider");

  yield* native(() =>
    provider.fetch("https://fixture.invalid/tools", {
      method: "POST",
      body: JSON.stringify(
        tools.map((tool) => ({ name: tool.name, arguments: JSON.stringify(tool.arguments) }))
      ),
    })
  );
  yield* native(() => provider.fetch("https://fixture.invalid/release"));

  const admitted = yield* user.browser(
    post("/web/hosted-turns", { text: "Consulta mis movimientos." })
  );

  expect(admitted.status).toBe(202);
  const { turnId } = yield* Schema.decodeUnknownEffect(HostedTurnProcessing)(admitted.body);

  yield* settledRows(
    yield* userStoreOf(db.runtime)(user.id),
    "SELECT 1 FROM hosted_turns WHERE id=? AND state NOT IN ('queued','running')",
    turnId
  );

  const progress = yield* user.browser(post("/web/hosted-turns/progress", { turnId }));

  const outcomes = yield* user.rows(
    "SELECT json_extract(entry_json,'$.outcome._tag') AS tag,coalesce(json_extract(entry_json,'$.outcome.output'),json_extract(entry_json,'$.outcome.failure')) AS body FROM hosted_transcript WHERE turn_id=? AND json_extract(entry_json,'$._tag')='CanonicalToolResultEntry' ORDER BY sequence",
    turnId
  );

  return { turnId, progress, outcomes: yield* Schema.decodeUnknownEffect(Outcomes)(outcomes) };
});

const deliver = Effect.fnUntraced(function* (
  user: User,
  { turnId, progress }: Readonly<{ turnId: string; progress: Reply }>
) {
  const { receipt } = yield* Schema.decodeUnknownEffect(HostedTurnProposal)(progress.body);

  const delivered = yield* user.browser(post("/web/hosted-turns/delivery", { turnId, receipt }));

  expect(delivered.status).toBe(200);
});

const Names = Schema.Array(Schema.Struct({ name: Schema.String }));

const stored = Effect.fnUntraced(function* (user: User) {
  const names = yield* user.rows(
    "SELECT name FROM sqlite_schema WHERE type='table' AND (name GLOB 'transaction*' OR name GLOB 'canonical_*' OR name IN ('source_attestations','commercial_allowance_consumptions','audit_entries','pats'))"
  );

  return yield* Schema.decodeUnknownEffect(Names)(names).pipe(
    Effect.flatMap(Effect.forEach(({ name }) => user.rows("SELECT * FROM " + name)))
  );
});

const patUse = "SELECT last_used_at_ms IS NOT NULL AS used FROM pats";

const effects =
  "SELECT (SELECT count(*) FROM transactions) AS transactions,(SELECT count(*) FROM source_attestations) AS sources,(SELECT count(*) FROM commercial_allowance_consumptions) AS charges,(SELECT count(*) FROM canonical_request_receipts) AS receipts";

const onceEach = [{ transactions: 1, sources: 1, charges: 1, receipts: 1 }];

const captureInput = (notes: string): typeof CreateTransactionInput.Encoded => ({
  money: { amount: "45000", currency: "COP" },
  direction: "outflow",
  categoryId: category,
  occurredAt: occurred(0),
  notes,
});

const capture = (notes: string): Call => post("/transactions", captureInput(notes));

const keyed = (notes: string, retryKey: string): Call => ({ ...capture(notes), retryKey });

const captureChild = (index: number, notes: string): Schema.Json => ({
  callId: `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  operation: "transactions.createTransaction",
  input: { payload: captureInput(notes) },
});

const batch = (...calls: ReadonlyArray<Schema.Json>): Call =>
  post("/operations/atomic-batch", { calls });

const together = Effect.fnUntraced(function* (...calls: ReadonlyArray<Effect.Effect<Reply>>) {
  const replies = yield* Effect.all(calls, { concurrency: "unbounded" });

  return { replies, statuses: replies.map(({ status }) => status) };
});

const ascending = (left: number, right: number): number => left - right;

const Listed = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ id: Schema.String, notes: Schema.optionalKey(Schema.String) })
  ),
});

const listed = Effect.fnUntraced(function* (user: User) {
  const { body } = yield* user.browser(list);

  return (yield* Schema.decodeUnknownEffect(Listed)(body)).data;
});

const listedNotes = Effect.fnUntraced(function* (user: User) {
  return (yield* listed(user))
    .map(({ notes }) => notes ?? "")
    .toSorted((left, right) => left.localeCompare(right));
});

const observe = Effect.fnUntraced(function* (store: SettledOwner, path: string) {
  const url = "https://fixture.invalid/" + path;

  return yield* native(() =>
    store
      .fetch(url, { method: "POST", body: "" })
      .then((reply) => reply.text())
      .then(Number)
  );
});

const writeState = Effect.fnUntraced(function* (user: User) {
  return {
    facts: yield* user.rows("SELECT * FROM transactions ORDER BY id"),
    effective: yield* user.rows("SELECT * FROM transaction_projection_leaf ORDER BY id"),
    revisions: yield* user.rows("SELECT fact_revision FROM transaction_projection_state"),
    links: yield* user.rows(
      "SELECT * FROM transaction_reconciliation_decisions ORDER BY first_transaction_id"
    ),
    corrections: yield* user.rows("SELECT * FROM transaction_corrections ORDER BY rowid"),
    sources: yield* user.rows("SELECT * FROM source_attestations ORDER BY id"),
    quota: yield* user.rows("SELECT * FROM commercial_allowance_consumptions ORDER BY rowid"),
    receipts: yield* user.rows("SELECT * FROM canonical_request_receipts ORDER BY rowid"),
  };
});

const writePair = (action: "link" | "unlink", second: number): Call =>
  post("/transactions/" + action, {
    firstTransactionId: transactionId(1),
    secondTransactionId: transactionId(second),
  });

const correctGroup = (second: number): Call =>
  post("/transactions/corrections", {
    transactions: [1, second].map((index) => ({ id: transactionId(index), expectedRevision: 0 })),
    changes: { notes: "juntas" },
  });

const changeOne = (index: number): Call => ({
  method: "PUT",
  path: "/transactions/" + transactionId(index),
  body: { expectedRevision: 0, changes: { notes: "individual" } },
});

const removeOne = (index: number): Call => ({
  method: "DELETE",
  path: "/transactions/" + transactionId(index),
});

const writeOwners = Effect.gen(function* () {
  const { alice, bob } = yield* hostedUsers;
  yield* retain(alice, { index: 1 }, { index: 2 }, { index: 3 });
  yield* retain(bob, { index: 9 });
  yield* Effect.forEach([alice, bob], (user) =>
    user.rows(
      "INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms) SELECT id,user_id,id,'manual','CO','es-CO','America/Bogota','capture-v1',created_at_ms FROM transactions"
    )
  );

  return { alice, bob };
});

const sharedKeys = await fc.sample(fc.integer({ min: 1000, max: 9999 }), {
  seed: replaySeed,
  numRuns: 2,
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect.each([
    ["update", changeOne],
    ["delete", removeOne],
    ["bulk", correctGroup],
    ["link", (index: number): Call => writePair("link", index)],
    ["unlink", (index: number): Call => writePair("unlink", index)],
  ] as const)("rejects foreign %s without changing either store", ([action, call]) =>
    Effect.gen(function* () {
      const { alice, bob } = yield* writeOwners;

      const setup =
        action === "unlink"
          ? yield* alice.browser(writePair("link", 2))
          : yield* alice.browser(list);

      expect(setup.status).toBe(200);
      const agent = yield* alice.pat("write");
      const before = yield* writeState(alice);
      const other = yield* writeState(bob);
      const absent = yield* alice.browser(call(10));
      const foreign = yield* alice.browser(call(9));
      expect(foreign.status).toBe(404);
      expect(foreign.body).toStrictEqual(absent.body);
      expect(absent.status).toBe(foreign.status);
      expect(yield* writeState(alice)).toStrictEqual(before);
      expect(before.quota).toStrictEqual([]);
      expect(yield* agent(call(9))).toMatchObject({ status: foreign.status, body: foreign.body });
      yield* alice.evict;
      yield* bob.evict;
      const after = yield* writeState(alice);
      expect(after.quota).toMatchObject([
        { user_id: alice.id, allowance: "canonical_call", units: 1 },
      ]);
      expect(after).toStrictEqual({ ...before, quota: after.quota });
      expect(yield* writeState(bob)).toStrictEqual(other);
    })
  );

  test.effect(
    "commits owned corrections, reconciliation and deletion only in the acting store",
    () =>
      Effect.gen(function* () {
        const { alice, bob } = yield* writeOwners;
        const other = yield* writeState(bob);
        const before = yield* writeState(alice);
        const reader = yield* alice.pat("read");
        expect((yield* reader(changeOne(3))).status).toBe(403);
        expect(yield* writeState(alice)).toStrictEqual(before);
        expect((yield* alice.browser(changeOne(3))).status).toBe(200);
        expect((yield* alice.browser(correctGroup(2))).status).toBe(200);
        const corrected = yield* writeState(alice);
        expect(corrected.corrections).toHaveLength(3);
        expect(corrected.facts).toMatchObject([
          { revision: 1, notes: "juntas" },
          { revision: 1, notes: "juntas" },
          { revision: 1, notes: "individual" },
        ]);
        expect((yield* alice.browser(writePair("link", 2))).status).toBe(200);
        expect((yield* writeState(alice)).effective).toHaveLength(2);
        expect((yield* alice.browser(writePair("unlink", 2))).status).toBe(200);
        expect((yield* writeState(alice)).effective).toHaveLength(3);
        expect((yield* alice.browser(removeOne(3))).status).toBe(200);
        yield* alice.evict;
        const after = yield* writeState(alice);
        expect(after.facts).toMatchObject([
          { deleted_at_ms: null },
          { deleted_at_ms: null },
          { id: transactionId(3) },
        ]);
        expect(
          yield* alice.rows("SELECT id FROM transactions WHERE deleted_at_ms IS NOT NULL")
        ).toStrictEqual([{ id: transactionId(3) }]);
        expect(after.effective).toHaveLength(2);
        expect(after.revisions).not.toStrictEqual(before.revisions);
        expect(after.sources).toStrictEqual(before.sources);
        expect(after.quota).toStrictEqual(before.quota);
        expect(after.receipts).toStrictEqual(before.receipts);
        expect(yield* writeState(bob)).toStrictEqual(other);
      })
  );

  test.effect("isolates query totals by currency after reconciliation and restart", () =>
    Effect.gen(function* () {
      const { alice, bob, db } = yield* hostedUsers;
      yield* grantProcessing(alice);
      const read = yield* alice.pat("read");
      const current = yield* Clock.currentTimeMillis;
      const cost = 12345;
      const extra = 205;
      const refund = 321;
      const decimal = (cents: number): string => (cents / 100).toFixed(2);

      const seed = Effect.fnUntraced(function* (
        user: User,
        index: number,
        {
          cents,
          currency,
          direction,
        }: Readonly<{ cents: number; currency: string; direction: string }>
      ) {
        yield* user.rows(
          "INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) VALUES(?,?,?,?,?,?,?,?)",
          transactionId(index),
          user.id,
          decimal(cents),
          currency,
          direction,
          category,
          current,
          current - index
        );
      });

      yield* seed(alice, 1, { cents: cost, currency: "COP", direction: "outflow" });
      yield* seed(alice, 2, { cents: cost, currency: "COP", direction: "outflow" });
      yield* seed(alice, 3, { cents: extra, currency: "COP", direction: "outflow" });
      yield* seed(alice, 4, { cents: refund, currency: "USD", direction: "inflow" });
      yield* seed(bob, 9, { cents: 77777, currency: "COP", direction: "outflow" });
      const pair = { firstTransactionId: transactionId(1), secondTransactionId: transactionId(2) };
      expect((yield* alice.browser(post("/transactions/link", pair))).status).toBe(200);
      const query = { period: "this-month" };
      const call = { path: "/transactions/totals?period=this-month" };
      const first = yield* alice.browser(call);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({
        data: {
          currencies: [
            {
              currency: "COP",
              outflow: { sum: { amount: String((cost + extra) / 100) } },
              inflow: { sum: { amount: "0" } },
            },
            {
              currency: "USD",
              outflow: { sum: { amount: "0" } },
              inflow: { sum: { amount: decimal(refund) } },
            },
          ],
        },
      });
      expect((yield* bob.browser(call)).body).toMatchObject({
        data: { currencies: [{ currency: "COP", outflow: { sum: { amount: "777.77" } } }] },
      });
      yield* alice.evict;
      expect((yield* read(call)).body).toStrictEqual(first.body);

      const turn = yield* hostedTurn({ db, user: alice }, [
        { name: "transactions__summarizeTransactions", arguments: { query } },
      ]);

      expect(turn.outcomes).toStrictEqual([{ tag: "Succeeded", body: first.body }]);
    })
  );
  test.effect("keeps retained sources scoped across channels, linking and eviction", () =>
    Effect.gen(function* () {
      const { db, alice, bob } = yield* hostedUsers;
      yield* grantProcessing(alice);
      yield* retain(alice, { index: 1 }, { index: 2 }, { index: 3 });
      yield* retain(bob, { index: 9 });
      const agent = yield* alice.pat("read");

      const source = (index: number): Call => ({
        path: "/transactions/" + transactionId(index) + "/source-attestations",
      });

      yield* alice.rows(
        "INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms,content_sha256,interpretation_json) SELECT id,user_id,id,'manual','CO','es-CO','America/Bogota','capture-v1',created_at_ms,'PRIVATE','{}' FROM transactions WHERE id<>?",
        transactionId(3)
      );
      yield* bob.rows(
        "INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms) SELECT id,user_id,id,'manual','CO','es-CO','America/Bogota','capture-v1',created_at_ms FROM transactions"
      );

      const item = (index: number): Schema.Json => ({
        id: transactionId(index),
        transactionId: transactionId(index),
        kind: "manual",
        serviceMarket: "CO",
        locale: "es-CO",
        timeZone: "America/Bogota",
        interpretationRevision: "capture-v1",
        createdAt: created,
      });

      expect((yield* alice.browser(source(1))).body).toStrictEqual({ data: [item(1)], next: [] });
      expect((yield* bob.browser(source(9))).body).toStrictEqual({ data: [item(9)], next: [] });
      expect((yield* alice.browser(source(3))).body).toStrictEqual({ data: [], next: [] });
      const pair = { firstTransactionId: transactionId(1), secondTransactionId: transactionId(2) };
      expect((yield* alice.browser(post("/transactions/link", pair))).status).toBe(200);
      yield* alice.evict;
      const linked = { data: [item(1), item(2)], next: [] };

      const missing = {
        error: { code: "not_found", message: "Transaction unavailable." },
        next: [],
      };

      yield* Effect.forEach(
        [alice.browser, agent],
        Effect.fnUntraced(function* (read) {
          expect((yield* read(source(1))).body).toStrictEqual(linked);
          expect((yield* read(source(2))).body).toStrictEqual(linked);
          expect(yield* read(source(9))).toMatchObject({ status: 404, body: missing });
          expect(yield* read(source(10))).toMatchObject({ status: 404, body: missing });
        })
      );

      const turn = yield* hostedTurn({ db, user: alice }, [
        {
          name: "transactions__listSourceAttestations",
          arguments: { params: { id: transactionId(1) } },
        },
      ]);

      expect(turn.outcomes).toStrictEqual([{ tag: "Succeeded", body: linked }]);
    })
  );

  test.effect.each([9, 10])("hides retained sources from a hosted non-owner for id %i", (index) =>
    Effect.gen(function* () {
      const { db, alice, bob } = yield* hostedUsers;
      yield* grantProcessing(alice);
      yield* retain(bob, { index: 9 });
      yield* bob.rows(
        "INSERT INTO source_attestations(id,user_id,transaction_id,kind,service_market,locale,time_zone,interpretation_revision,created_at_ms) SELECT id,user_id,id,'manual','CO','es-CO','America/Bogota','capture-v1',created_at_ms FROM transactions"
      );

      const turn = yield* hostedTurn({ db, user: alice }, [
        {
          name: "transactions__listSourceAttestations",
          arguments: { params: { id: transactionId(index) } },
        },
      ]);

      expect(turn.outcomes).toStrictEqual([
        {
          tag: "CanonicalOperationFailed",
          body: { error: { code: "not_found", message: "Transaction unavailable." }, next: [] },
        },
      ]);
    })
  );
  test.effect.each(sharedKeys)(
    "isolates two owners sharing retry key %i across restart",
    (suffix) =>
      Effect.gen(function* () {
        const { alice, bob } = yield* hostedUsers;
        const first = yield* alice.pat("write");
        const second = yield* bob.pat("write");
        const key = "shared-" + suffix;
        const mine = keyed("mercado-" + suffix, key);
        const theirs = keyed("viaje-" + suffix, key);
        const original = yield* together(first(mine), second(theirs));
        expect(original.statuses).toEqual([201, 201]);
        expect(original.replies[0]?.body).toMatchObject({ data: { notes: "mercado-" + suffix } });
        expect(original.replies[1]?.body).toMatchObject({ data: { notes: "viaje-" + suffix } });
        yield* alice.evict;
        yield* bob.evict;
        expect(yield* together(first(mine), second(theirs))).toStrictEqual(original);
        const refused = yield* together(first(theirs), second(mine));
        expect(refused.statuses).toEqual([400, 400]);

        const invalid = {
          error: {
            code: "validation_failed",
            message: "The retry key is already bound to different operation inputs.",
          },
        };

        expect(refused.replies.map(({ body }) => body)).toMatchObject([invalid, invalid]);
        expect(yield* listedNotes(alice)).toEqual(["mercado-" + suffix]);
        expect(yield* listedNotes(bob)).toEqual(["viaje-" + suffix]);
        expect(yield* alice.rows(effects)).toEqual(onceEach);
        expect(yield* bob.rows(effects)).toEqual(onceEach);
      })
  );

  test.effect("answers a PAT and the hosted agent with the same private history", () =>
    Effect.gen(function* () {
      const { db, alice, bob } = yield* hostedUsers;
      yield* grantProcessing(alice);

      const coffee = { index: 1, amount: "12500.5", counterparty: "Café Central" };
      const canteen = { index: 2, amount: "12500.5", counterparty: "Cafetería Sur" };
      const refund = { index: 3, counterparty: "Café Central", direction: "inflow" } as const;
      yield* retain(alice, coffee, canteen, refund, { index: 4, counterparty: "Mercado" });
      yield* retain(
        bob,
        { ...coffee, index: 9 },
        { index: 8, counterparty: "Solobob" },
        { index: 6 },
        { index: 7 }
      );
      const agent = yield* alice.pat("read");
      yield* bob.pat("read");

      const queries = [
        ["listTransactions", "", { counterparty: "Café Central", direction: "outflow" }],
        ["searchTransactions", "/search", { q: "cafe" }],
        [
          "searchTransactions",
          "/search",
          { q: "cafe", currency: "COP", amount: "12500.50", limit: "1" },
        ],
      ] as const;

      const replies = yield* Effect.forEach(queries, ([, path, query]) =>
        agent({ path: `/transactions${path}?${new URLSearchParams(query).toString()}` })
      );

      const continuation = {
        tool: "transactions.searchTransactions",
        args: {
          query: {
            q: "cafe",
            limit: "1",
            currency: "COP",
            amount: "12500.5",
            cursor: `${occurred(1)}|${created}|${transactionId(1)}|4`,
          },
        },
        hint: "Continue browsing the next page of your FinancialRecord.",
      };

      expect(replies.map(Struct.pick(["status", "body"]))).toStrictEqual([
        { status: 200, body: { data: [record(coffee)], next: [] } },
        { status: 200, body: { data: [coffee, canteen, refund].map(record), next: [] } },
        { status: 200, body: { data: [record(coffee)], next: [continuation] } },
      ]);
      expect(yield* alice.audits).toStrictEqual(
        queries.map(([name]) => `credential_call transactions.${name} accepted`)
      );
      expect(yield* alice.rows(patUse)).toStrictEqual([{ used: 1 }]);
      expect([yield* bob.audits, yield* bob.rows(patUse)]).toStrictEqual([[], [{ used: 0 }]]);

      const turn = yield* hostedTurn(
        { db, user: alice },
        queries.map(([name, , query]) => ({ name: "transactions__" + name, arguments: { query } }))
      );

      expect(turn.outcomes).toStrictEqual(replies.map(({ body }) => ({ tag: "Succeeded", body })));
      yield* alice.evict;

      const page = {
        path: "/transactions/search?" + new URLSearchParams(continuation.args.query).toString(),
      };

      expect((yield* alice.browser(page)).body).toStrictEqual({
        data: [record(canteen)],
        next: [],
      });
      expect((yield* bob.browser(page)).body).toStrictEqual({
        data: [record({ ...coffee, index: 9 })],
        next: [],
      });
      const exclusive = { path: "/transactions/search?q=Solobob" };
      expect((yield* agent(exclusive)).body).toStrictEqual({ data: [], next: [] });
      expect((yield* bob.browser(exclusive)).body).toStrictEqual({
        data: [record({ index: 8, counterparty: "Solobob" })],
        next: [],
      });
    })
  );

  test.effect("hides foreign and malformed Transaction ids from every channel", () =>
    Effect.gen(function* () {
      const { db, alice, bob } = yield* hostedUsers;
      yield* grantProcessing(alice);
      yield* retain(bob, { index: 9 });
      const agent = yield* alice.pat("read");

      const error = { code: "not_found", message: "Transaction unavailable." };
      const missing = { error, next: [] };

      const foreign = { path: "/transactions/" + transactionId(9) };
      const malformed = { path: "/transactions/malformed" };

      const replies = [
        yield* agent(foreign),
        yield* agent(malformed),
        yield* alice.browser(malformed),
      ];

      expect(replies.map(Struct.pick(["status", "body"]))).toStrictEqual(
        replies.map(() => ({ status: 404, body: missing }))
      );

      expect(yield* alice.audits).toStrictEqual([
        "credential_call transactions.getTransaction rejected",
        "credential_call transactions.getTransaction rejected",
        "session_call transactions.getTransaction not_found",
      ]);
      expect(yield* bob.audits).toStrictEqual([]);

      const turn = yield* hostedTurn({ db, user: alice }, [
        { name: "transactions__getTransaction", arguments: { params: { id: transactionId(9) } } },
      ]);

      expect(turn.outcomes).toStrictEqual([{ tag: "CanonicalOperationFailed", body: missing }]);
      yield* retain(alice, { index: 1 });
      const own = { path: "/transactions/" + transactionId(1) };
      expect(yield* alice.browser(own)).toMatchObject({
        status: 200,
        body: { data: { id: transactionId(1) } },
      });
      const absent = { path: "/transactions/" + transactionId(10) };
      expect(yield* agent(absent)).toMatchObject({ status: 404, body: missing });
      expect(yield* alice.browser(absent)).toMatchObject({ status: 404, body: missing });
      expect(yield* alice.browser(foreign)).toMatchObject({ status: 404, body: missing });
    })
  );

  test.effect("keeps PAT refusals away from the hosted agent and fails its unreadable Turn", () =>
    Effect.gen(function* () {
      const { db, alice } = yield* hostedUsers;
      yield* grantProcessing(alice);
      yield* retain(alice, { index: 1 });
      const agent = yield* alice.pat("read");
      const tool = { name: "transactions__listTransactions", arguments: { query: {} } };

      const read = { tag: "Succeeded", body: { data: [record({ index: 1 })], next: [] } };

      const refused = Effect.fnUntraced(function* (status: number) {
        expect((yield* agent(list)).status).toBe(status);
        expect([yield* alice.audits, yield* alice.rows(patUse)]).toStrictEqual([[], [{ used: 0 }]]);
      });

      yield* alice.rows(
        "CREATE TRIGGER lose_pat_audit BEFORE INSERT ON audit_entries WHEN NEW.pat_id IS NOT NULL AND NEW.record_type='credential_call' BEGIN SELECT RAISE(ABORT,'lost'); END"
      );
      yield* refused(503);
      const first = yield* hostedTurn({ db, user: alice }, [tool]);
      expect(first.outcomes).toStrictEqual([read]);
      yield* deliver(alice, first);
      yield* alice.rows("DROP TRIGGER lose_pat_audit");

      const retained = yield* alice.rows("SELECT * FROM transactions");
      const amount = "UPDATE transaction_projection_leaf SET amount=?";
      yield* alice.rows(amount, "unreadable");
      yield* refused(503);
      const failed = yield* hostedTurn({ db, user: alice }, [tool]);
      expect(failed.outcomes).toStrictEqual([]);
      expect(failed.progress).toMatchObject({ status: 503, body: { status: "interrupted" } });
      expect(
        yield* alice.rows(
          "SELECT state,answer,receipt_value AS value,receipt_digest AS digest FROM hosted_turns WHERE id=?",
          failed.turnId
        )
      ).toStrictEqual([{ state: "failed", answer: null, value: null, digest: null }]);
      expect(yield* alice.rows("SELECT * FROM transactions")).toStrictEqual(retained);
      yield* alice.rows(amount, "45000");

      yield* alice.rows("UPDATE pats SET revoked_at_ms=issued_at_ms");
      yield* refused(401);
      expect((yield* hostedTurn({ db, user: alice }, [tool])).outcomes).toStrictEqual([read]);
    })
  );

  test.effect("commits every concurrent capture and batch for its own User", () =>
    Effect.gen(function* () {
      const { alice, bob } = yield* hostedUsers;

      const { statuses } = yield* together(
        alice.browser(batch(captureChild(1, "a1"), captureChild(2, "a2"))),
        alice.browser(capture("a3")),
        bob.browser(capture("b1")),
        alice.browser(batch(captureChild(1, "a4"), captureChild(2, "a5"))),
        alice.browser(capture("a6"))
      );

      expect(statuses).toStrictEqual([200, 201, 201, 200, 201]);
      expect(yield* listedNotes(alice)).toStrictEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);
      expect(yield* listedNotes(bob)).toStrictEqual(["b1"]);
      expect(yield* alice.rows(effects)).toStrictEqual([
        { transactions: 6, sources: 6, charges: 0, receipts: 0 },
      ]);
    })
  );

  test.effect("commits one of the concurrent links and one of the concurrent corrections", () =>
    Effect.gen(function* () {
      const { alice } = yield* hostedUsers;
      yield* retain(alice, { index: 1 }, { index: 2 }, { index: 3 }, { index: 4 });

      const pairs = [
        [transactionId(1), transactionId(2)],
        [transactionId(2), transactionId(3)],
        [transactionId(1), transactionId(3)],
      ] as const;

      const links = yield* together(
        ...pairs.map(([firstTransactionId, secondTransactionId]) =>
          alice.browser(post("/transactions/link", { firstTransactionId, secondTransactionId }))
        )
      );

      expect(links.statuses.toSorted(ascending)).toStrictEqual([200, 400, 400]);
      const [visible, hidden] = pairs[links.statuses.indexOf(200)] ?? [];
      expect(
        yield* alice.rows(
          "SELECT first_transaction_id AS first,second_transaction_id AS second,state,visible_transaction_id AS visible FROM transaction_reconciliation_decisions"
        )
      ).toStrictEqual([{ first: visible, second: hidden, state: "linked", visible }]);
      expect((yield* listed(alice)).map(({ id }) => id)).toStrictEqual(
        [1, 2, 3, 4].flatMap((index) =>
          transactionId(index) === hidden ? [] : [transactionId(index)]
        )
      );

      const path = "/transactions/" + transactionId(4);
      const notes = ["primera", "segunda"];

      const corrections = yield* together(
        ...notes.map((note) => {
          const body = { expectedRevision: 0, changes: { notes: note } };

          return alice.browser({ path, method: "PUT", body });
        })
      );

      expect(corrections.statuses.toSorted(ascending)).toStrictEqual([200, 400]);
      const saved = notes[corrections.statuses.indexOf(200)];
      expect(
        yield* alice.rows(
          "SELECT transaction_id AS id,previous_revision AS revision,json_extract(after_facts,'$.notes') AS notes FROM transaction_corrections"
        )
      ).toStrictEqual([{ id: transactionId(4), revision: 0, notes: saved }]);
      expect((yield* alice.browser({ path })).body).toMatchObject({
        data: { revision: 1, notes: saved },
      });
    })
  );

  test.effect("binds a retry key to one of two concurrent calls", () =>
    Effect.gen(function* () {
      const { alice, bob } = yield* hostedUsers;
      const agent = yield* alice.pat("write");

      const calls = [keyed("uno", "shared-key"), keyed("dos", "shared-key")];

      const { replies, statuses } = yield* together(...calls.map(agent));
      expect(statuses.toSorted(ascending)).toStrictEqual([201, 400]);
      const winner = statuses.indexOf(201);
      const message = "The retry key is already bound to different operation inputs.";
      expect(replies[1 - winner]?.body).toMatchObject({
        error: { code: "validation_failed", message },
      });

      const later = yield* Effect.forEach(calls, agent);
      expect(later.map(Struct.pick(["status", "body"]))).toStrictEqual(
        replies.map(Struct.pick(["status", "body"]))
      );
      expect(yield* listedNotes(alice)).toStrictEqual([["uno", "dos"][winner]]);
      expect(yield* alice.rows(effects)).toStrictEqual(onceEach);

      const other = yield* bob.pat("write");
      const same = keyed("igual", "shared-key");
      const [left, right] = (yield* together(other(same), other(same))).replies;
      expect([left?.status, right?.status]).toStrictEqual([201, 201]);
      expect(left?.body).toMatchObject({ data: { notes: "igual" } });
      expect(right?.body).toStrictEqual(left?.body);
      expect(yield* bob.rows(effects)).toStrictEqual(onceEach);
    })
  );

  test.effect("rolls back a whole capture or batch when one of its writes is lost", () =>
    Effect.gen(function* () {
      const { alice } = yield* hostedUsers;
      yield* retain(alice, { index: 1 });
      const agent = yield* alice.pat("write");

      const correction = {
        callId: "30000000-0000-4000-8000-000000000002",
        operation: "transactions.updateTransaction",
        input: {
          params: { id: transactionId(1) },
          payload: { expectedRevision: 0, changes: { notes: "corregida" } },
        },
      };

      const cases = [
        [
          "audit_entries WHEN NEW.outcome='success' BEGIN SELECT RAISE(IGNORE)",
          alice.browser(capture("simple")),
          201,
        ],
        [
          "audit_entries WHEN NEW.outcome='success' AND NEW.operation='transactions.updateTransaction' BEGIN SELECT RAISE(IGNORE)",
          alice.browser(batch(captureChild(1, "lote"), correction)),
          200,
        ],
        [
          "source_attestations BEGIN SELECT RAISE(ABORT,'lost')",
          agent(keyed("agente", "lost-capture")),
          201,
        ],
      ] as const;

      yield* Effect.forEach(
        cases,
        Effect.fnUntraced(function* ([target, call, success]) {
          const before = yield* stored(alice);
          yield* alice.rows(`CREATE TRIGGER lose_write BEFORE INSERT ON ${target}; END`);
          const refused = yield* call;
          expect(refused).toMatchObject(unavailable);
          expect(yield* stored(alice)).toStrictEqual(before);
          yield* alice.rows("DROP TRIGGER lose_write");
          expect((yield* call).status).toBe(success);
        }),
        { discard: true }
      );
      expect(yield* listedNotes(alice)).toStrictEqual(["agente", "corregida", "lote", "simple"]);
      expect(yield* alice.rows(effects)).toStrictEqual([
        { transactions: 4, sources: 3, charges: 1, receipts: 1 },
      ]);
    })
  );

  test.effect("replays receipts and reads retained history after the store is reconstructed", () =>
    Effect.gen(function* () {
      const { alice } = yield* hostedUsers;
      const agent = yield* alice.pat("write");
      const call = keyed("duradera", "durable-key");
      const original = yield* agent(call);
      expect(original).toMatchObject({ status: 201, remaining: Option.some("49") });
      yield* alice.evict;
      expect(yield* agent(call)).toStrictEqual(original);
      expect(yield* alice.rows(effects)).toStrictEqual(onceEach);

      expect(yield* alice.audits).toStrictEqual([accepted, accepted]);

      yield* alice.rows("DELETE FROM canonical_request_buckets");
      const before = yield* stored(alice);
      yield* alice.rows(
        "CREATE TRIGGER lose_audit BEFORE INSERT ON audit_entries BEGIN SELECT RAISE(ABORT,'lost'); END"
      );
      const refused = yield* alice.browser(list);
      expect(refused).toMatchObject(unavailable);
      expect(yield* stored(alice)).toStrictEqual(before);
      yield* alice.rows("DROP TRIGGER lose_audit");
      yield* alice.evict;

      const { data } = yield* Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.Json }))(
        original.body
      );

      const read = yield* alice.browser(list);
      expect([read.status, read.body]).toStrictEqual([200, { data: [data], next: [] }]);
      expect(yield* alice.audits).toStrictEqual([accepted, accepted, audited]);
    })
  );

  test.effect("purges one User's receipts and records and leaves the other's intact", () =>
    Effect.gen(function* () {
      const { db, alice, bob } = yield* makeNativeTransactionJourney(
        undefined,
        nativePurgePlatform
      ).pipe(Effect.flatMap(usersOf));

      const call = keyed("propia", "same-key");
      const erased = yield* alice.pat("write");
      const kept = yield* bob.pat("write");
      expect((yield* erased(call)).status).toBe(201);
      const original = yield* kept(call);
      expect(original.status).toBe(201);
      const records = "SELECT * FROM transactions";
      const retained = yield* bob.rows(records);
      const driver = yield* caseDriver(db.runtime);
      expect((yield* admitPurge(db.runtime)).status).toBe(202);
      yield* driver
        .step()
        .pipe(Effect.repeat({ until: (phase) => phase === "ExternalPending", times: 12 }));
      yield* alice.evict;

      expect((yield* erased(call)).status).toBe(401);
      expect(
        yield* alice.rows(
          "SELECT name FROM sqlite_schema WHERE name IN ('users','pats','transactions','source_attestations','canonical_request_receipts','audit_entries')"
        )
      ).toStrictEqual([]);
      expect(yield* kept(call)).toStrictEqual(original);
      expect(yield* bob.rows(records)).toStrictEqual(retained);
      expect(yield* bob.rows(effects)).toStrictEqual(onceEach);
    })
  );

  test.effect("keeps replays and audited reads working while storage is nearly full", () =>
    Effect.gen(function* () {
      const { alice, bob } = yield* boundedUsers;
      const agent = yield* alice.pat("write");
      yield* alice.rows("CREATE TABLE padding (bytes BLOB)");

      const pad = Effect.fnUntraced(function* (fraction: number) {
        yield* alice.rows(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO padding SELECT zeroblob(65536) FROM n",
          Math.round((ceiling * fraction) / 65_536)
        );
      });

      yield* pad(0.6);
      const call = keyed("antes", "early-key");
      const original = yield* agent(call);
      expect(original.status).toBe(201);
      yield* pad(0.15);
      expect(yield* agent(call)).toStrictEqual(original);
      expect((yield* agent(keyed("tarde", "late-key"))).status).toBe(503);
      expect(yield* alice.rows(effects)).toStrictEqual(onceEach);

      yield* pad(0.2);
      const read = yield* alice.browser(list);
      expect(read).toMatchObject({ status: 200, body: { data: [{ notes: "antes" }] } });
      expect(yield* alice.audits).toStrictEqual([accepted, accepted, audited]);

      yield* alice.rows(
        "CREATE TRIGGER grow_with_audit AFTER INSERT ON audit_entries BEGIN INSERT INTO padding VALUES(zeroblob(262144)); END"
      );
      expect((yield* alice.browser(list)).status).toBe(503);
      expect(yield* alice.audits).toStrictEqual([accepted, accepted, audited]);
      expect((yield* bob.browser(list)).status).toBe(200);
      expect(yield* bob.audits).toStrictEqual([audited]);
    })
  );

  test.effect("bounds the rows read among 2,000 retained Transactions", () =>
    Effect.gen(function* () {
      const { db, alice } = yield* boundedUsers;
      yield* alice.rows(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000) INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,occurred_at_ms,created_at_ms) SELECT printf('20000000-0000-4000-8000-%012d',i),?,'45000','COP','outflow','Éxito',?,?-i*3600000,? FROM n",
        alice.id,
        category,
        base,
        base + day
      );
      const store = yield* userStoreOf(db.runtime)(alice.id);

      const readsUnder = Effect.fnUntraced(function* (limit: number, call: Call) {
        yield* observe(store, "rows-read");
        expect((yield* alice.browser(call)).status).toBeLessThan(300);
        const rowsRead = yield* observe(store, "rows-read");
        expect(rowsRead).toBeGreaterThan(0);
        expect(rowsRead).toBeLessThan(limit);
      });

      const pair = {
        firstTransactionId: transactionId(1501),
        secondTransactionId: transactionId(1502),
      };

      yield* readsUnder(250, capture("nueva"));
      yield* readsUnder(1000, post("/transactions/link", pair));
      yield* readsUnder(1000, post("/transactions/unlink", pair));

      yield* alice.rows(
        "INSERT INTO transaction_reconciliation_decisions SELECT f.user_id,f.id,s.id,'linked',f.id,? FROM transactions f JOIN transactions s ON s.rowid=f.rowid+1 WHERE f.rowid%2=1 AND f.rowid<1000",
        base + day
      );
      yield* alice.rows(
        "UPDATE transactions SET reconciliation_first_id=d.first_transaction_id,reconciliation_second_id=d.second_transaction_id FROM transaction_reconciliation_decisions d WHERE d.state='linked' AND transactions.id IN(d.first_transaction_id,d.second_transaction_id)"
      );
      yield* alice.rows(
        "DELETE FROM transaction_projection_leaf WHERE id IN(SELECT second_transaction_id FROM transaction_reconciliation_decisions WHERE state='linked')"
      );

      const member = { path: "/transactions/" + transactionId(2) };
      yield* readsUnder(250, member);

      const visible = record({ index: 1 });
      const hidden = record({ index: 2 });

      const inspection = {
        data: {
          ...visible,
          presentation: { kind: "suppressed-member", requestedId: transactionId(2) },
          reconciliation: { kind: "linked", firstTransaction: visible, secondTransaction: hidden },
          sources: [visible, hidden].map(({ id }) => ({ transactionId: id, kinds: [] })),
        },
        next: [],
      };

      yield* Effect.forEach(
        ["ready", "dirty", "clearing", "rebuilding"],
        Effect.fnUntraced(function* (readiness) {
          yield* alice.rows("UPDATE transaction_projection_state SET readiness=?", readiness);
          expect((yield* alice.browser(member)).body).toStrictEqual(inspection);
        }),
        { discard: true }
      );
    })
  );
});
