import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { afterAll, expect } from "vitest";
import {
  type NativeSubject,
  category,
  closeSharedNativeRuntimes,
  seedNativePAT,
  sharedNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { canonicalRequestProtection } from "~/canonical-admission/canonical-admission-contract";

afterAll(closeSharedNativeRuntimes);

const retryLifetime = 86_400_000;

const batch = "operations.executeAtomicBatch";

const domicilios = "10000000-0000-4000-8000-000000000002";

const impuestos = "10000000-0000-4000-8000-000000000012";

const ruleId = "30000000-0000-4000-8000-000000000001";

type Child = Readonly<{ callId: string; operation: string; input: Schema.Json }>;

const calls = (
  ...children: ReadonlyArray<readonly [operation: string, input: Schema.Json]>
): ReadonlyArray<Child> =>
  children.map(([operation, input], index) => ({
    callId: `20000000-0000-4000-8000-00000000000${index}`,
    operation,
    input,
  }));

const budget = (amount: string): readonly [string, Schema.Json] => [
  "budgets.createBudget",
  { payload: { categoryId: category, cap: { amount, currency: "COP" }, month: "2026-09" } },
];

const dashboard = ["dashboard.initializeDashboard", {}] as const;

const purchase = [
  "transactions.createTransaction",
  {
    payload: {
      money: { amount: "25000", currency: "COP" },
      direction: "outflow",
      occurredAt: "2026-09-06T00:00:00Z",
      counterparty: "Cafe Central",
    },
  },
] as const;

const preferences = [
  "identity.updateUserPreferences",
  { payload: { locale: "es-CO", timeZone: "America/Lima" } },
] as const;

const insertRule = (
  categoryId: string
): string => `INSERT INTO keyword_rules(id,user_id,keyword,category_id,category_revision,created_at_ms,updated_at_ms)
  SELECT '${ruleId}',id,'cafe','${categoryId}','co-1',0,0 FROM users`;

const domainState = `SELECT (SELECT group_concat(cap) FROM budgets) AS budgets,
  (SELECT count(*) FROM user_documents) AS dashboards,(SELECT count(*) FROM keyword_rules) AS rules,
  (SELECT count(*) FROM transactions) AS transactions`;

const accounting = `SELECT (SELECT count(*) FROM commercial_allowance_consumptions) AS charges,
  (SELECT count(*) FROM canonical_request_receipts) AS receipts,
  (SELECT count(*) FROM audit_entries WHERE outcome='accepted') AS accepted`;

const untouched = { budgets: null, dashboards: 0, rules: 0, transactions: 0 };

const setup = Effect.gen(function* () {
  const db = yield* sharedNativeTransactionJourney;

  const exec = (
    { user }: NativeSubject,
    sql: string
  ): Effect.Effect<Awaited<ReturnType<typeof db.exec>>> => native(() => db.owner(user).exec(sql));

  const sendAs = (
    credential: Readonly<Record<string, string>>
  ): ((
    children: ReadonlyArray<Child>
  ) => Effect.Effect<Readonly<{ status: number; text: string }>>) =>
    Effect.fn(function* (children: ReadonlyArray<Child>) {
      const response = yield* native(() =>
        db.send(
          new Request("https://api.fidyapp.com/operations/atomic-batch", {
            method: "POST",
            headers: {
              ...credential,
              "content-type": "application/json",
              "Fidy-Retry-Key": "shared-key",
            },
            body: JSON.stringify({ calls: children }),
          })
        )
      );

      const text = yield* native(() => response.text());

      return { status: response.status, text };
    });

  const agent = Effect.fn(function* ({ user }: NativeSubject, shortId: string) {
    const token = `fin_${shortId}_${"p".repeat(43)}`;
    yield* seedNativePAT({
      db,
      userId: user,
      token,
      scopes: ["write", "dashboard"],
      current: yield* Clock.currentTimeMillis,
    });

    return sendAs({ authorization: `Bearer ${token}` });
  });

  const browser = ({ bearer, session }: NativeSubject): ReturnType<typeof sendAs> =>
    sendAs({
      origin: "https://app.fidyapp.com",
      cookie: `__Host-fidy_session=${bearer}`,
      "Fidy-Session-Binding": session,
    });

  return { db, exec, agent, browser };
});

const BatchReply = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      results: Schema.Tuple([
        Schema.Unknown,
        Schema.Struct({
          output: Schema.Struct({ data: Schema.Struct({ categoryId: Schema.String }) }),
        }),
      ]),
    }),
  })
);

const Refusal = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      failedCallIndex: Schema.Int,
      operation: Schema.String,
      code: Schema.String,
      message: Schema.String,
    }),
  })
);

const ineligible = "Each child must identify one eligible mutation and its inputs.";

const refusals = [
  {
    child: ["transactions.listTransactions", {}],
    code: "validation_failed",
    message: ineligible,
  },
  {
    child: [batch, { payload: { calls: calls(dashboard) } }],
    code: "validation_failed",
    message: ineligible,
  },
  {
    child: ["categories.deleteKeywordRule", { params: { id: ruleId } }],
    code: "not_found",
    message: `No keyword rule ${ruleId} belongs to you. List your keyword rules to find an id you can change.`,
  },
] as const;

const OnboardingReply = Schema.Struct({
  data: Schema.Struct({ step: Schema.String }),
  next: Schema.Array(Schema.Struct({ tool: Schema.String })),
});

const readOnboarding = Effect.fn(function* (
  db: Effect.Success<typeof setup>["db"],
  shortId: string,
  scopes: ReadonlyArray<string>
) {
  const token = `fin_${shortId}_${"p".repeat(43)}`;
  yield* seedNativePAT({
    db,
    userId: db.subjects[0].user,
    token,
    scopes,
    current: yield* Clock.currentTimeMillis,
  });

  const request = new Request("https://api.fidyapp.com/onboarding", {
    headers: { authorization: `Bearer ${token}` },
  });

  const response = yield* native(() => db.send(request));
  expect(response.status).toBe(200);

  return yield* Schema.decodeUnknownEffect(OnboardingReply)(yield* native(() => response.json()));
});

const replaysForOneDay = Effect.fn(function* (
  { db, exec, agent }: Effect.Success<typeof setup>,
  owner: NativeSubject
) {
  yield* exec(
    owner,
    "UPDATE users SET trial_started_at_ms=created_at_ms,trial_ends_at_ms=created_at_ms+604800000"
  );
  yield* exec(
    owner,
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) SELECT id,id,'processing_grant',1 FROM users"
  );
  const send = yield* agent(owner, "bbbbbbbb");
  const { intervalMs } = canonicalRequestProtection;
  const children = calls(purchase, preferences);
  const original = yield* send(children);
  expect(original.status).toBe(200);

  const sendAtAge = Effect.fn(function* (age: number) {
    yield* native(() => db.refillRequestBurst(owner.user));
    yield* exec(
      owner,
      `CREATE TRIGGER age_receipt AFTER INSERT ON canonical_request_buckets BEGIN
        UPDATE canonical_request_receipts SET accepted_at_ms=NEW.virtual_at_ms-${intervalMs + age}; END`
    );
    const response = yield* send(children);
    yield* exec(owner, "DROP TRIGGER age_receipt");

    const [state] = yield* exec(
      owner,
      `SELECT virtual_at_ms-${intervalMs}-accepted_at_ms AS age,(SELECT count(*) FROM transactions) AS transactions
        FROM canonical_request_receipts,canonical_request_buckets`
    );

    return { response, state };
  });

  expect(yield* sendAtAge(retryLifetime - 1)).toEqual({
    response: original,
    state: { age: retryLifetime - 1, transactions: 1 },
  });
  expect(yield* sendAtAge(retryLifetime)).toMatchObject({
    response: { status: 200 },
    state: { age: 0, transactions: 2 },
  });
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "a WebSession batch categorizes from earlier rules and refuses invalid children",
    () =>
      Effect.gen(function* () {
        const { db, exec, browser } = yield* setup;
        const [alice, bob] = db.subjects;
        const send = browser(alice);
        yield* exec(bob, insertRule(category));

        yield* Effect.forEach(
          refusals,
          Effect.fnUntraced(function* ({ child, code, message }) {
            const { status, text } = yield* send(calls(budget("100"), child));
            expect(status).toBe(400);
            expect(yield* Schema.decodeEffect(Refusal)(text)).toEqual({
              error: { failedCallIndex: 1, operation: child[0], code, message },
            });
          }),
          { concurrency: 3, discard: true }
        );

        expect(yield* exec(alice, domainState)).toEqual([untouched]);
        expect(yield* exec(bob, domainState)).toEqual([{ ...untouched, rules: 1 }]);
        expect(
          yield* exec(alice, "SELECT operation FROM audit_entries WHERE outcome='not_found'")
        ).toEqual([{ operation: "categories.deleteKeywordRule" }]);

        yield* exec(alice, insertRule(impuestos));

        const { status, text } = yield* send(
          calls(
            [
              "categories.createKeywordRule",
              { payload: { keyword: "cafe central", categoryId: domicilios } },
            ],
            purchase
          )
        );

        expect(status).toBe(200);
        const { data } = yield* Schema.decodeEffect(BatchReply)(text);
        expect(data.results[1].output.data.categoryId).toBe(impuestos);
        expect(yield* exec(alice, domainState)).toEqual([
          { ...untouched, rules: 2, transactions: 1 },
        ]);
        expect(yield* exec(alice, accounting)).toMatchObject([{ receipts: 0 }]);
      })
  );

  test.effect("a PAT batch commits once per User and retry key under its current authority", () =>
    Effect.gen(function* () {
      const harness = yield* setup;
      const { db, exec, agent } = harness;
      const [alice, bob] = db.subjects;
      const send = yield* agent(alice, "aaaaaaaa");
      const children = calls(budget("100"), dashboard);
      yield* exec(
        alice,
        `CREATE TRIGGER lose_audit BEFORE INSERT ON audit_entries WHEN NEW.operation='${dashboard[0]}' BEGIN SELECT RAISE(IGNORE); END`
      );
      expect((yield* send(children)).status).toBe(503);
      expect(yield* exec(alice, domainState)).toEqual([untouched]);
      expect(yield* exec(alice, accounting)).toEqual([{ charges: 0, receipts: 0, accepted: 0 }]);
      yield* exec(alice, "DROP TRIGGER lose_audit");

      const [first, second] = yield* Effect.all([send(children), send(children)], {
        concurrency: 2,
      });

      expect(first.status).toBe(200);
      expect(second).toEqual(first);
      const committed = [{ ...untouched, budgets: "100", dashboards: 1 }];
      expect(yield* exec(alice, domainState)).toEqual(committed);
      expect(yield* exec(alice, accounting)).toEqual([{ charges: 1, receipts: 1, accepted: 4 }]);
      expect(
        yield* exec(
          alice,
          "SELECT operation,count(*) AS n FROM audit_entries WHERE outcome='accepted' GROUP BY operation ORDER BY operation"
        )
      ).toEqual([
        { operation: "budgets.createBudget", n: 1 },
        { operation: dashboard[0], n: 1 },
        { operation: batch, n: 2 },
      ]);

      expect((yield* send(calls(budget("200"), dashboard))).status).toBe(400);
      yield* exec(alice, `UPDATE pats SET scopes_json='["write"]'`);
      const unscoped = yield* send(children);
      expect(unscoped.status).toBe(403);
      expect(unscoped.text).not.toContain("results");
      yield* exec(alice, "UPDATE pats SET revoked_at_ms=issued_at_ms");
      expect((yield* send(children)).status).toBe(401);
      yield* replaysForOneDay(harness, bob);
      expect(yield* exec(alice, domainState)).toEqual(committed);
    })
  );

  test.effect("suggests the first expense only to a PAT that can record it", () =>
    Effect.gen(function* () {
      const { db } = yield* setup;

      expect(yield* readOnboarding(db, "cccccccc", ["read", "write"])).toEqual({
        data: { step: "first-expense" },
        next: [{ tool: "transactions.createTransaction" }],
      });
      expect(yield* readOnboarding(db, "dddddddd", ["read"])).toEqual({
        data: { step: "first-expense" },
        next: [],
      });
    })
  );
});
