import { commitLocalPlan } from "~/canonical-admission/canonical-admission";
import { BudgetThresholdEvaluation } from "~/budgets/budgets-contract";
import {
  deleteLocalTransaction,
  prepareLocalCorrection,
  prepareLocalPair,
} from "~/transactions/transactions";
import { TransactionPairInput, UpdateTransactionInput } from "~/transactions/model.pure";
import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import {
  isCanonicalRejection,
  validationRejection,
} from "~/canonical-admission/canonical-admission-contract";
import { UserId } from "~/identity/model.pure";
import { inProcessStore } from "~/user-store/in-process-store.test-fixture";
import { ApplyRecurringCanonicalInput, RecurringWorkspaceQuery } from "./declarations";
import { type RecurringEdit, type RecurringPlanInput } from "./model.pure";
import {
  editLocalRecurringPlan,
  prepareLocalRecurringEdit,
  workspace,
} from "~/recurring-plans/internal/sqlite-plans";
import { RecurringPlanningUnavailable } from "./recurring-plans-contract";

const user = UserId.make("10000000-0000-4000-8000-000000000001");

const stranger = UserId.make("10000000-0000-4000-8000-000000000002");

const category = "10000000-0000-4000-8000-000000000016";

const rent = "30000000-0000-4000-8000-000000000001";

const gym = "30000000-0000-4000-8000-000000000002";

const now = DateTime.makeUnsafe("2026-06-10T15:00:00Z").epochMilliseconds;

const uuid = (index: number): string =>
  `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const openStoreOf = Effect.fn(function* (owner: UserId) {
  const store = yield* inProcessStore;
  store.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,lifetime_registered) VALUES (?,'CO','es-CO','America/Bogota',0,1)",
    owner
  );
  store.exec("INSERT INTO categories VALUES (?,'Otros',1)", category);

  return { ...store, owner, services: yield* Layer.build(store.layer) };
});

const openStore = openStoreOf(user);

type Store = Effect.Success<typeof openStore>;

type Payment = Readonly<{ id: string; amount: string; counterparty: string; at: string }>;

const payment = (id: string, fields: Partial<Payment> = {}): Payment => ({
  id,
  amount: "80000",
  counterparty: "Gimnasio",
  at: "2026-06-08T03:00:00Z",
  ...fields,
});

const capture = (store: Store, payments: ReadonlyArray<Payment>): void => {
  store.exec(
    `INSERT INTO transactions(id,user_id,amount,currency,direction,counterparty,category_id,occurred_at_ms,created_at_ms)
     SELECT json_extract(value,'$.id'),?,json_extract(value,'$.amount'),'COP','outflow',
       json_extract(value,'$.counterparty'),?,unixepoch(json_extract(value,'$.at'))*1000,? FROM json_each(?)`,
    store.owner,
    category,
    now,
    JSON.stringify(payments)
  );
};

const correctAmount = (store: Store, id: string, amount = "80001"): void => {
  store.exec(
    "INSERT INTO transaction_corrections(id,user_id,transaction_id,previous_revision,changed_fields,before_facts,after_facts,corrected_at_ms) VALUES('correction',?,?,0,'[\"money\"]','{}','{}',1)",
    user,
    id
  );
  store.exec("UPDATE transactions SET amount=?,revision=1 WHERE id=?", amount, id);
  store.exec("UPDATE transaction_projection_leaf SET amount=?,revision=1 WHERE id=?", amount, id);
};

type Plan = typeof RecurringPlanInput.Encoded;

const plan = (fields: Partial<Plan>): Plan => ({
  name: "Gimnasio",
  kind: "expense",
  currency: "COP",
  amountMode: "fixed",
  money: { amount: "80000", currency: "COP" },
  frequency: "monthly",
  firstDate: "2026-01-05",
  timeZone: "America/Bogota",
  ...fields,
});

const revisedPlan = JSON.stringify(plan({ firstDate: "2018-01-15" }));

type Edit = typeof RecurringEdit.Encoded;

type Mark = Extract<Edit, { kind: "fulfill" }>;

const mark = (fields: Partial<Mark["fulfillment"]>): Mark => ({
  kind: "fulfill",
  fulfillment: {
    id: uuid(900),
    planId: gym,
    date: "2026-06-05",
    actualDate: "2026-06-07",
    money: { amount: "80000", currency: "COP" },
    settled: true,
    ...fields,
  },
});

const Body = Schema.Struct({ data: Schema.Json });

const edit = Effect.fn(function* (store: Store, expectedRevision: number | "latest", input: Edit) {
  const command = yield* Schema.decodeEffect(
    Schema.toCodecJson(ApplyRecurringCanonicalInput.fields.payload)
  )({ expectedRevision, edit: input });

  const { body } = yield* editLocalRecurringPlan(command, store.owner, now).pipe(
    Effect.provideContext(store.services)
  );

  return (yield* Schema.decodeUnknownEffect(Body)(body)).data;
});

const read = Effect.fn(function* (
  store: Store,
  query: Partial<typeof RecurringWorkspaceQuery.Encoded> = {}
) {
  const decoded = yield* Schema.decodeEffect(RecurringWorkspaceQuery)({
    month: "2026-06",
    ...query,
  });

  const { body } = yield* workspace(decoded, store.owner, now).pipe(
    Effect.provideContext(store.services)
  );

  return (yield* Schema.decodeUnknownEffect(Body)(body)).data;
});

const refused = validationRejection(
  "Revisa los datos y actualiza los recurrentes antes de guardar."
);

it.effect("reads back an exact paid plan with its status filter and earlier months", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    expect(yield* read(store)).toMatchObject({ document: { revision: 0, plans: [] } });

    const money = { amount: "9007199254740993.15", currency: "USD" } as const;
    const settings = plan({ name: "Arriendo", currency: "USD", money, firstDate: "2021-03-15" });
    yield* edit(store, 0, { kind: "create", id: rent, plan: settings });
    yield* edit(store, 1, { kind: "create", id: gym, plan: plan({ firstDate: "2026-06-20" }) });
    yield* edit(
      store,
      2,
      mark({ planId: rent, date: "2026-06-15", actualDate: "2026-06-09", money })
    );

    const completed = {
      planId: rent,
      date: "2026-06-15",
      status: "completed",
      completed: money,
      remaining: { amount: "0", currency: "USD" },
    };

    const upcoming = { planId: gym, date: "2026-06-20", status: "upcoming" };

    expect(yield* read(store)).toMatchObject({
      document: {
        revision: 3,
        plans: [
          { id: rent, revisions: [{ from: "2021-03-15", plan: settings }] },
          { id: gym, revisions: [{ from: "2026-06-20" }] },
        ],
        fulfillments: [{ planId: rent, actualDate: "2026-06-09", money }],
      },
      occurrences: [completed, upcoming],
      previous: [{ planId: rent, date: "2026-05-15", status: "unconfirmed" }],
      previousMonth: "2026-04",
    });
    expect(yield* read(store, { status: "completed" })).toMatchObject({ occurrences: [completed] });
    expect(yield* read(store, { status: "upcoming" })).toMatchObject({ occurrences: [upcoming] });
    expect(yield* read(store, { previousMonth: "2023-02" })).toHaveProperty(
      "previousMonth",
      "2023-01"
    );
    expect(yield* read(store, { previousMonth: "2021-04" })).toHaveProperty(
      "previousMonth",
      "2021-03"
    );
    expect(yield* read(store, { previousMonth: "2021-03" })).not.toHaveProperty("previousMonth");
  })
);

it.effect("follows linked Transactions through refusal, correction and corruption", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const other = yield* openStoreOf(stranger);
    capture(store, [
      payment(uuid(1)),
      payment(uuid(2), {
        amount: "900000",
        counterparty: "Arriendo",
        at: "2026-06-08T04:00:00Z",
      }),
    ]);
    capture(other, [payment(uuid(3))]);
    yield* edit(store, 0, { kind: "create", id: gym, plan: plan({}) });
    yield* edit(store, 1, {
      kind: "create",
      id: rent,
      plan: plan({ name: "Arriendo", money: { amount: "900000", currency: "COP" } }),
    });

    expect(yield* Effect.flip(edit(store, 2, mark({ transactionId: uuid(3) })))).toStrictEqual(
      refused
    );
    expect(yield* Effect.flip(edit(other, 0, mark({})))).toStrictEqual(refused);
    expect(store.exec("SELECT id FROM recurring_plan_fulfillments")).toStrictEqual([]);

    yield* edit(store, 2, mark({ transactionId: uuid(1) }));
    yield* edit(
      store,
      3,
      mark({
        id: uuid(901),
        planId: rent,
        money: { amount: "900000", currency: "COP" },
        transactionId: uuid(2),
      })
    );

    const linked = {
      id: uuid(2),
      counterparty: "Arriendo",
      money: { amount: "900000", currency: "COP" },
      occurredAt: "2026-06-08T04:00:00.000Z",
    };

    expect(yield* read(store)).toMatchObject({
      occurrences: [
        { planId: rent, status: "completed" },
        { planId: gym, status: "completed" },
      ],
      linkedTransactions: [linked, { id: uuid(1) }],
      invalidFulfillmentIds: [],
    });

    correctAmount(store, uuid(1));

    expect(yield* read(store)).toMatchObject({
      document: { revision: 4, fulfillments: [{ id: uuid(900) }, { id: uuid(901) }] },
      occurrences: [
        { planId: rent, status: "completed" },
        { planId: gym, status: "unconfirmed", fulfillments: [] },
      ],
      linkedTransactions: [linked, { id: uuid(1), money: { amount: "80001", currency: "COP" } }],
      invalidFulfillmentIds: [uuid(900)],
    });

    store.exec(
      "UPDATE transaction_projection_leaf SET category_revision='co-999' WHERE id=?",
      uuid(2)
    );
    expect(isCanonicalRejection(yield* Effect.flip(read(store)))).toBe(false);
  })
);

it.effect.each([
  { undecided: "early in the previous month", days: ["2026-05-05", "2026-05-06"], date: "05" },
  { undecided: "late in the previous month", days: ["2026-05-28", "2026-05-29"], date: "28" },
])("tells a decided month apart from one undecided $undecided", ({ days, date }) =>
  Effect.gen(function* () {
    const store = yield* openStore;

    capture(
      store,
      [...days, `2026-06-${date}`].map((day, index) =>
        payment(uuid(index + 1), { at: `${day}T15:00:00Z` })
      )
    );
    yield* edit(store, 0, {
      kind: "create",
      id: gym,
      plan: plan({ counterparty: "Gimnasio", firstDate: `2026-05-${date}` }),
    });

    expect(yield* read(store)).toMatchObject({
      occurrences: [{ date: `2026-06-${date}`, status: "completed" }],
      matchesComplete: false,
      monthMatchesComplete: true,
    });
  })
);

const crowded = Effect.fn(function* (samePrice: number) {
  const store = yield* openStore;
  yield* edit(store, 0, {
    kind: "create",
    id: gym,
    plan: plan({ counterparty: "Gimnasio" }),
  });
  capture(store, [
    payment(uuid(1)),
    ...Array.from({ length: 200 }, (_, index) =>
      payment(uuid(1_000 + index), { amount: "7", at: "2026-06-09T15:00:00Z" })
    ),
    ...Array.from({ length: samePrice }, (_, index) =>
      payment(uuid(2_000 + index), { counterparty: "Tienda", at: "2026-06-09T15:00:00Z" })
    ),
  ]);

  return store;
});

const another: Edit = { kind: "create", id: rent, plan: plan({ name: "Arriendo" }) };

it.effect("matches the only possible payment of a crowded month and retains it", () =>
  Effect.gen(function* () {
    const store = yield* crowded(127);
    expect(yield* read(store)).toMatchObject({
      occurrences: [{ planId: gym, date: "2026-06-05", status: "completed" }],
      matches: [
        { item: { planId: gym, date: "2026-06-05" }, fact: { id: uuid(1), date: "2026-06-07" } },
      ],
      matchesComplete: true,
      document: { revision: 1, fulfillments: [] },
    });

    expect(yield* edit(store, 1, another)).toMatchObject({
      revision: 2,
      fulfillments: [
        {
          id: uuid(1),
          planId: gym,
          date: "2026-06-05",
          actualDate: "2026-06-07",
          money: { amount: "80000", currency: "COP" },
          settled: true,
          automatic: true,
          transactionId: uuid(1),
        },
      ],
    });
    expect(
      store.exec(
        "SELECT id,local_date,actual_date,automatic,transaction_id FROM recurring_plan_fulfillments"
      )
    ).toStrictEqual([
      {
        id: uuid(1),
        local_date: "2026-06-05",
        actual_date: "2026-06-07",
        automatic: 1,
        transaction_id: uuid(1),
      },
    ]);
  })
);

it.effect("does not decide when more possible payments exist than one read holds", () =>
  Effect.gen(function* () {
    const store = yield* crowded(128);
    expect(yield* read(store)).toMatchObject({
      occurrences: [{ planId: gym, status: "unconfirmed" }],
      matches: [],
      matchesComplete: false,
    });
    expect(yield* Effect.flip(edit(store, 1, another))).toStrictEqual(
      new RecurringPlanningUnavailable({ cause: Option.none() })
    );
    expect(yield* read(store)).toMatchObject({ document: { revision: 1, plans: [{ id: gym }] } });
  })
);

it.effect("returns all revisions in the full view and the outer ones in the compact view", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    store.exec(
      `INSERT INTO user_documents VALUES(?,'recurring-plan','{"excludedTransactionIds":[],"suggestions":[]}',7)`,
      user
    );
    store.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<99)
       INSERT INTO recurring_plans SELECT ?,printf('30000000-0000-4000-8000-%012d',i),i,'[]',NULL FROM n`,
      user
    );
    store.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<99)
       INSERT INTO recurring_plan_revisions SELECT p.user_id,p.id,i,date('2018-01-01','+'||i||' months'),
         json_set(?,'$.money.amount',CAST(i+1 AS TEXT)) FROM recurring_plans p CROSS JOIN n`,
      revisedPlan
    );

    const froms = Array.from(
      { length: 100 },
      (_, index) =>
        `${2018 + Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}-01`
    );

    const eachPlan = <Value>(value: Value): ReadonlyArray<Value> =>
      Array.from({ length: 100 }, () => value);

    const projected = {
      occurrences: eachPlan({ date: "2026-06-15", plan: { money: { amount: "100" } } }),
      previous: eachPlan({ date: "2019-05-15", plan: { money: { amount: "17" } } }),
    };

    const comparison = { previousMonth: "2019-05" };
    expect(yield* read(store, comparison)).toMatchObject({
      ...projected,
      document: {
        revision: 7,
        plans: eachPlan({ revisions: froms.map((from) => ({ from })) }),
      },
    });
    expect(yield* read(store, { ...comparison, view: "compact" })).toMatchObject({
      ...projected,
      document: {
        revision: 7,
        plans: eachPlan({
          revisions: [
            { from: "2018-01-01", plan: { money: { amount: "1" } } },
            { from: "2026-04-01", plan: { money: { amount: "100" } } },
          ],
        }),
      },
    });
  })
);

it.effect(
  "keeps one February occurrence when a matched charge changes after a timezone switch",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* edit(store, 0, {
        kind: "create",
        id: gym,
        plan: plan({ firstDate: "2026-01-31", counterparty: "Gimnasio" }),
      });
      const transaction = uuid(1);
      capture(store, [payment(transaction, { at: "2026-03-01T03:00:00Z" })]);
      const february = read(store, { month: "2026-02" });
      const occurrence = { planId: gym, date: "2026-02-28" };
      expect(yield* february).toMatchObject({
        occurrences: [{ ...occurrence, status: "completed" }],
        matches: [{ item: occurrence, fact: { id: transaction } }],
      });
      yield* edit(store, 1, another);

      const links = (): ReadonlyArray<object> =>
        store.exec("SELECT transaction_id,local_date FROM recurring_plan_fulfillments");

      const retained = [{ transaction_id: transaction, local_date: occurrence.date }];
      expect(links()).toEqual(retained);
      store.exec("UPDATE users SET time_zone='Europe/Madrid'");

      const input = yield* Schema.decodeEffect(UpdateTransactionInput)({
        expectedRevision: 0,
        changes: { money: { amount: "79000", currency: "COP" } },
      });

      const record = Effect.provideService(BudgetThresholdEvaluation, () => Effect.void);
      yield* prepareLocalCorrection({ id: transaction, input }, user, now).pipe(
        Effect.flatMap(commitLocalPlan),
        record,
        Effect.provideContext(store.services)
      );
      const duplicate = uuid(2);
      capture(store, [payment(duplicate, { amount: "79000", at: "2026-03-01T03:00:00Z" })]);

      const pair = yield* Schema.decodeEffect(TransactionPairInput)({
        firstTransactionId: transaction,
        secondTransactionId: duplicate,
      });

      const reconcile = Effect.fnUntraced(function* (link: boolean) {
        return yield* prepareLocalPair({ link, input: pair }, user, now).pipe(
          Effect.flatMap(commitLocalPlan),
          record,
          Effect.provideContext(store.services)
        );
      });

      yield* reconcile(true);
      expect(yield* february).toMatchObject({ invalidFulfillmentIds: [transaction], matches: [] });
      expect(links()).toEqual(retained);
      yield* reconcile(false);
      yield* deleteLocalTransaction(transaction, user, now).pipe(
        record,
        Effect.provideContext(store.services)
      );
      expect(yield* february).toMatchObject({ invalidFulfillmentIds: [transaction], matches: [] });
      expect(yield* read(store, { month: "2026-03" })).toMatchObject({ matches: [] });
      expect(links()).toEqual(retained);
      expect(store.exec("SELECT id FROM transactions ORDER BY id")).toEqual([
        { id: transaction },
        { id: duplicate },
      ]);
    })
);

it.effect.each([{}, { transactionId: uuid(1), actualDate: "2026-06-05" }])(
  "pays once a payment that Fidy matched before its mark arrived (%o)",
  (chosen) =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* edit(store, 0, {
        kind: "create",
        id: gym,
        plan: plan({ counterparty: "Gimnasio", firstDate: "2026-06-05" }),
      });
      capture(store, [payment(uuid(1), { at: "2026-06-05T15:00:00Z" })]);

      expect(yield* edit(store, "latest", mark(chosen))).toMatchObject({
        revision: 1,
        fulfillments: [{ id: uuid(1), automatic: true }],
      });
      expect(yield* read(store)).toMatchObject({
        document: { revision: 1, fulfillments: [] },
        occurrences: [
          { status: "completed", completed: { amount: "80000" }, fulfillments: [{ id: uuid(1) }] },
        ],
      });
    })
);

it.effect("marks over the latest document a payment whose mark is no longer valid", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    capture(store, [payment(uuid(1))]);
    yield* edit(store, 0, { kind: "create", id: gym, plan: plan({ firstDate: "2026-06-05" }) });
    yield* edit(store, 1, mark({ transactionId: uuid(1) }));
    correctAmount(store, uuid(1));

    expect(yield* edit(store, "latest", mark({ id: uuid(901) }))).toMatchObject({ revision: 3 });
    expect(yield* read(store)).toMatchObject({
      occurrences: [{ status: "completed", fulfillments: [{ id: uuid(901) }] }],
      invalidFulfillmentIds: [],
    });
  })
);

const partOf = (amount: string, id: number): Mark =>
  mark({ id: uuid(id), money: { amount, currency: "COP" }, settled: false });

it.effect("keeps a recorded part when what is left of its payment changed", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* edit(store, 0, { kind: "create", id: gym, plan: plan({ amountMode: "estimated" }) });
    yield* edit(store, 1, partOf("50000", 900));
    yield* edit(store, 2, partOf("30000", 901));
    yield* edit(store, 3, { kind: "reverse", fulfillmentId: uuid(900) });

    const { kind, fulfillment } = partOf("30000", 902);

    yield* edit(store, "latest", {
      kind,
      fulfillment: { ...fulfillment, settled: true },
      replaces: uuid(901),
    });

    expect(yield* read(store)).toMatchObject({
      occurrences: [{ status: "completed", completed: { amount: "80000" } }],
    });
  })
);

it.effect("asks to approve the amount that will be saved over the latest document", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* edit(store, 0, { kind: "create", id: gym, plan: plan({}) });
    yield* edit(store, 1, partOf("30000", 900));

    const command = yield* Schema.decodeEffect(
      Schema.toCodecJson(ApplyRecurringCanonicalInput.fields.payload)
    )({
      expectedRevision: "latest",
      edit: mark({ id: uuid(901), money: { amount: "45000", currency: "COP" } }),
    });

    const { review } = yield* prepareLocalRecurringEdit(command, user, now).pipe(
      Effect.provideContext(store.services)
    );

    const { effect } = yield* Option.getOrThrow(review).pipe(Effect.provideContext(store.services));

    expect(effect).toContain("50.000");
    expect(effect).not.toContain("45.000");
  })
);

it.effect("changes the later payments whose marks are not valid when it is saved", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const weekly = plan({ frequency: "weekly", firstDate: "2026-06-05" });
    const dearer = { ...weekly, money: { amount: "95000", currency: "COP" } } as const;

    capture(store, [
      payment(uuid(1), { counterparty: "Otro", at: "2026-06-12T15:00:00Z" }),
      payment(uuid(2), { counterparty: "Otro", at: "2026-06-19T15:00:00Z" }),
    ]);
    yield* edit(store, 0, { kind: "create", id: gym, plan: weekly });
    yield* edit(
      store,
      1,
      mark({ date: "2026-06-12", actualDate: "2026-06-12", transactionId: uuid(1) })
    );
    yield* edit(
      store,
      2,
      mark({
        id: uuid(901),
        date: "2026-06-19",
        actualDate: "2026-06-19",
        transactionId: uuid(2),
      })
    );
    correctAmount(store, uuid(1));
    yield* edit(store, "latest", {
      kind: "edit",
      planId: gym,
      date: "2026-06-05",
      scope: "forward",
      plan: dearer,
    });

    expect(yield* read(store)).toMatchObject({
      document: { fulfillments: [{ id: uuid(901) }] },
      occurrences: [
        { date: "2026-06-05", plan: { money: { amount: "95000" } } },
        { date: "2026-06-12", plan: { money: { amount: "95000" } } },
        { date: "2026-06-19", status: "completed", plan: { money: { amount: "80000" } } },
        { date: "2026-06-26", plan: { money: { amount: "95000" } } },
      ],
    });
  })
);

it.effect("changes nothing when the latest document already has the result", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* edit(store, "latest", { kind: "create", id: gym, plan: plan({}) });
    yield* edit(
      store,
      "latest",
      mark({ money: { amount: "30000", currency: "COP" }, settled: false })
    );
    yield* edit(store, "latest", mark({ id: uuid(901) }));

    expect(yield* read(store)).toMatchObject({
      document: { revision: 3 },
      occurrences: [{ status: "completed", completed: { amount: "80000" } }],
    });

    const stop: Edit = { kind: "lifecycle", planId: gym, date: "2026-06-10", action: "stop" };
    yield* edit(store, "latest", stop);

    const unmark: Edit = { kind: "reverse", fulfillmentId: uuid(901) };
    yield* edit(store, "latest", unmark);

    const repeated: ReadonlyArray<Edit> = [
      { kind: "create", id: gym, plan: plan({}) },
      { ...stop, date: "2026-06-09" },
      unmark,
    ];

    const answers = yield* Effect.forEach(repeated, (each) => edit(store, "latest", each));

    expect(answers).toMatchObject(repeated.map(() => ({ revision: 5 })));
    expect(yield* Effect.flip(edit(store, 4, another))).toStrictEqual(refused);
  })
);

it.effect("does not pay another payment with the Transaction of a mark it drops", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const settings = plan({ counterparty: "Gimnasio", firstDate: "2026-06-05" });

    capture(store, [payment(uuid(1), { amount: "70000", at: "2026-06-05T15:00:00Z" })]);
    yield* edit(store, 0, { kind: "create", id: gym, plan: settings });
    yield* edit(
      store,
      1,
      mark({
        actualDate: "2026-06-05",
        money: { amount: "70000", currency: "COP" },
        transactionId: uuid(1),
      })
    );
    correctAmount(store, uuid(1), "80000");
    yield* edit(store, 2, { kind: "create", id: rent, plan: settings });
    yield* edit(store, "latest", mark({ id: uuid(901) }));

    expect(yield* read(store)).toMatchObject({
      occurrences: [
        { planId: rent, status: "unconfirmed" },
        { planId: gym, status: "completed" },
      ],
    });
  })
);

it.effect.each(["no longer valid", "already removed"])(
  "replaces over the latest document a mark that is %s",
  (state) =>
    Effect.gen(function* () {
      const store = yield* openStore;
      capture(store, [payment(uuid(1))]);
      yield* edit(store, 0, { kind: "create", id: gym, plan: plan({ firstDate: "2026-06-05" }) });
      yield* edit(store, 1, mark({ transactionId: uuid(1) }));
      correctAmount(store, uuid(1));

      if (state === "already removed") {
        yield* edit(store, 2, { kind: "reverse", fulfillmentId: uuid(900) });
      }

      yield* edit(store, "latest", {
        ...mark({
          id: uuid(901),
          money: { amount: "80001", currency: "COP" },
          transactionId: uuid(1),
        }),
        replaces: uuid(900),
      });

      expect(yield* read(store)).toMatchObject({
        occurrences: [{ status: "completed", fulfillments: [{ id: uuid(901) }] }],
        invalidFulfillmentIds: [],
      });
    })
);
