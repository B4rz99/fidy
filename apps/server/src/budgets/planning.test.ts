import { expect, it } from "@effect/vitest";
import type { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import type { StoreAlarm } from "~/runtime/sqlite/sqlite-contract";
import { BigDecimal, DateTime, Effect, Exit, Layer, Option, Schema, type Scope } from "effect";
import {
  notFoundRejection,
  validationRejection,
  validationRejectionWithFields,
} from "~/canonical-admission/canonical-admission-contract";
import { commitLocalPlan } from "~/canonical-admission/canonical-admission";
import { CategoryId } from "~/categories/model.pure";
import { UserId } from "~/identity/model.pure";
import { IanaTimeZone } from "~/kernel/context.pure";
import { Currency, type Money } from "~/kernel/money.pure";
import { inProcessStore } from "~/user-store/in-process-store.test-fixture";
import { retainLocalBudgetThresholds } from "./budgets";
import { type BudgetQueryOperation, BudgetThresholdEvaluation } from "./budgets-contract";
import { budgetParameters } from "~/budgets/internal/budget-queries";
import { budgetFromRow, budgetsFromRows } from "~/budgets/internal/budget-row";
import {
  changeLocalBudget,
  createLocalBudget,
  deleteLocalBudget,
  prepareBudgetChange,
} from "~/budgets/internal/sqlite-planning";
import { queryLocalBudget } from "~/budgets/internal/sqlite-workspace";
import { encodeBudgetWorkspace } from "~/budgets/internal/workspace-encoding";
import {
  type AppliedBudgetMonth,
  Budget,
  BudgetId,
  type BudgetStatus,
  BudgetWorkspace,
  CreateBudgetInput,
  UpdateBudgetInput,
} from "./model.pure";

const alice = UserId.make("10000000-0000-4000-8000-0000000000a1");

const bob = UserId.make("10000000-0000-4000-8000-0000000000b2");

const category = (index: number): CategoryId =>
  CategoryId.make(`10000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

const dining = category(1);

const groceries = category(3);

const transport = category(4);

const categoryNames = new Map<string, string>([
  [dining, "dining"],
  [groceries, "groceries"],
  [transport, "transport"],
]);

const instant = (iso: string): number => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const july = instant("2026-07-15T12:00:00Z");

const refusedInput = validationRejection("Budget input unavailable.");

const usesCurrency = (currency: Currency): ReturnType<typeof validationRejectionWithFields> =>
  validationRejectionWithFields({
    message: "The Budget Group uses another Currency in that month.",
    fields: [
      { path: "groupName", message: `Choose another groupName: this one uses ${currency}.` },
    ],
  });

const repeatsCategory = validationRejectionWithFields({
  message: "The Category already has a Budget in that Currency.",
  fields: [{ path: "categoryId", message: "Choose a Category without a Budget in that Currency." }],
});

const repeatsAfterChanging = (
  path: string,
  message: string
): ReturnType<typeof validationRejectionWithFields> =>
  validationRejectionWithFields({
    message: "The Category already has a Budget in that Currency.",
    fields: [{ path, message }],
  });

const repeatsFrom = (month: string): ReturnType<typeof validationRejectionWithFields> =>
  validationRejectionWithFields({
    message: "The Category already has a Budget in that Currency.",
    fields: [{ path: "month", message: `Its other Budget uses that Currency from ${month}.` }],
  });

const missing = notFoundRejection("Budget or Category unavailable.");

const MoneyView = Schema.Struct({ amount: Schema.String, currency: Currency });

const BudgetView = Schema.Struct({
  id: BudgetId,
  categoryId: Schema.String,
  cap: MoneyView,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  groupName: Schema.String,
});

type BudgetView = typeof BudgetView.Type;

const ReportView = Schema.Struct({
  initialized: Schema.Boolean,
  statuses: Schema.Array(
    Schema.Struct({ budget: BudgetView, type: Schema.String, spent: MoneyView })
  ),
  unbudgetedExpenses: Schema.Array(Schema.Struct({ categoryId: Schema.String, spent: MoneyView })),
  cashFlow: Schema.Struct({
    income: Schema.Array(MoneyView),
    expenses: Schema.Array(MoneyView),
  }),
});

const answerOf = <Data, Encoded>(
  data: Schema.Codec<Data, Encoded>
): ((body: unknown) => Effect.Effect<Data>) => {
  const decode = Schema.decodeUnknownEffect(Schema.Struct({ data }));

  return (body) =>
    decode(body).pipe(
      Effect.map((answer) => answer.data),
      Effect.orDie
    );
};

const budgetOf = answerOf(BudgetView);

const budgetsOf = answerOf(Schema.Array(BudgetView));

const reportOf = answerOf(ReportView);

const decodeCreation = Schema.decodeEffect(Schema.toCodecJson(CreateBudgetInput));

const decodeChange = Schema.decodeEffect(Schema.toCodecJson(UpdateBudgetInput));

type MoneyInput = typeof Budget.Encoded.cap;

const cop = (amount: string): MoneyInput => ({ amount, currency: "COP" });

const usd = (amount: string): MoneyInput => ({ amount, currency: "USD" });

type Actor = Partial<Readonly<{ user: UserId; now: number }>>;

const create = Effect.fn(function* (
  fields: Partial<typeof CreateBudgetInput.Encoded>,
  { user = alice, now = july }: Actor = {}
) {
  const input = yield* Effect.orDie(
    decodeCreation({ categoryId: dining, cap: cop("100"), month: "2026-07", ...fields })
  );

  const result = yield* createLocalBudget(input, user, now);

  return { status: result.status, budget: yield* budgetOf(result.body) };
});

const revise = Effect.fn(function* (
  { id }: BudgetView,
  fields: Partial<typeof UpdateBudgetInput.Encoded>,
  { user = alice, now = july }: Actor = {}
) {
  const input = yield* Effect.orDie(decodeChange({ month: "2026-07", ...fields }));
  const result = yield* changeLocalBudget({ id, input }, user, now);

  return { status: result.status, budget: yield* budgetOf(result.body) };
});

const parameters = (
  operation: BudgetQueryOperation,
  path: string
): ReturnType<typeof budgetParameters> =>
  budgetParameters({ operation, url: new URL(path, "https://user.invalid") });

const query = Effect.fn(function* (
  operation: BudgetQueryOperation,
  path: string,
  { user = alice, now = july }: Actor = {}
) {
  const accepted = yield* parameters(operation, path).pipe(Effect.fromOption, Effect.orDie);

  return (yield* queryLocalBudget(accepted, user, now)).body;
});

const read = Effect.fn(function* (id: BudgetId, actor?: Actor) {
  return yield* budgetOf(yield* query("budgets.getBudget", `/budgets/${id}`, actor));
});

const list = Effect.fn(function* () {
  return yield* budgetsOf(yield* query("budgets.listBudgets", "/budgets"));
});

const report = Effect.fn(function* (search: Readonly<Record<string, string>> = {}, actor?: Actor) {
  const parameters = new URLSearchParams({ timeZone: "America/Bogota", ...search });

  return yield* reportOf(
    yield* query("budgets.getBudgetStatus", `/budget-status?${parameters.toString()}`, actor)
  );
});

const refusals = <A, E, R>(
  attempts: ReadonlyArray<Effect.Effect<A, E, R>>
): Effect.Effect<ReadonlyArray<E>, A, R> =>
  Effect.forEach(attempts, (attempt) => Effect.flip(attempt));

const summary = ({ categoryId, cap, groupName }: BudgetView): string =>
  `${categoryNames.get(categoryId)} ${cap.amount} ${cap.currency} ${groupName}`;

const plan = Effect.fn(function* (month: string, actor?: Actor) {
  const { initialized, statuses } = yield* report({ month }, actor);

  return { initialized, caps: statuses.map(({ budget }) => summary(budget)) };
});

const caps = Effect.fn(function* (month: string, actor?: Actor) {
  return (yield* plan(month, actor)).caps;
});

type Store = Effect.Success<typeof inProcessStore>;

const enroll = (store: Store, user: UserId): void => {
  store.exec(
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,lifetime_registered) VALUES (?,'CO','es-CO','America/Bogota',0,1)",
    user
  );
  store.exec(
    "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES(?,?,'processing_grant',0)",
    "grant-" + user,
    user
  );
};

const enrollNeighbor = (store: Store): void => {
  store.exec("DROP INDEX single_user");
  enroll(store, bob);
};

const onStore =
  <A, E>(
    scenario: (store: Store) => Effect.Effect<A, E, SqliteClient | StoreAlarm>
  ): (() => Effect.Effect<A, E, Scope.Scope>) =>
  () =>
    Effect.gen(function* () {
      const store = yield* inProcessStore;
      enroll(store, alice);

      const services = yield* Layer.build(store.layer);
      store.exec(
        "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<16) INSERT INTO categories SELECT printf('10000000-0000-4000-8000-%012d',i),'Otros',i FROM seq"
      );

      return yield* scenario(store).pipe(
        Effect.provideService(BudgetThresholdEvaluation, (user, current) =>
          retainLocalBudgetThresholds(user, current, store.alarm.storage)
        ),
        Effect.provideContext(services)
      );
    });

type Movement = Pick<MoneyInput, "amount"> &
  Partial<
    Readonly<{
      at: string;
      currency: Currency;
      direction: "inflow" | "outflow";
      categoryId: string;
      user: UserId;
    }>
  >;

const recorder = (store: Store): ((movement: Movement) => void) => {
  let recorded = 0;

  return ({
    amount,
    at = "2026-07-10T12:00:00Z",
    currency = "COP",
    direction = "outflow",
    categoryId = dining,
    user = alice,
  }) => {
    recorded += 1;
    store.exec(
      "INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) VALUES (?,?,?,?,?,?,?,0)",
      `20000000-0000-4000-8000-${String(recorded).padStart(12, "0")}`,
      user,
      amount,
      currency,
      direction,
      categoryId,
      instant(at)
    );
  };
};

const budgetId = "30000000-0000-4000-8000-000000000001";

const storedRow = {
  id: budgetId,
  category_id: dining,
  currency: "USD",
  cap: "9007199254740993.15",
  created_at_ms: instant("2026-07-01T05:00:00.001Z"),
  updated_at_ms: instant("2026-07-02T06:07:08.009Z"),
  group_name: "Casa",
};

type StoredRow = Readonly<Record<keyof typeof storedRow, Schema.Json>>;

const row = (fields: Partial<StoredRow> = {}): StoredRow => ({ ...storedRow, ...fields });

const encodeBudgets = Schema.encodeEffect(Budget.pipe(Schema.Array, Schema.toCodecJson));

const storedBudget = {
  id: budgetId,
  categoryId: dining,
  cap: { amount: "9007199254740993.15", currency: "USD" },
  createdAt: "2026-07-01T05:00:00.001Z",
  updatedAt: "2026-07-02T06:07:08.009Z",
  groupName: "Casa",
};

it.effect("decodes stored Budgets with exact caps and timestamps, alone and together", () =>
  Effect.gen(function* () {
    const rows = [
      row(),
      row({ cap: "0.01" }),
      row({ created_at_ms: -62_135_596_800_000, updated_at_ms: 253_402_300_799_999 }),
    ];

    const expected = [
      storedBudget,
      { ...storedBudget, cap: { amount: "0.01", currency: "USD" } },
      {
        ...storedBudget,
        createdAt: "0001-01-01T00:00:00.000Z",
        updatedAt: "9999-12-31T23:59:59.999Z",
      },
    ];

    const single = yield* Effect.forEach(rows, (stored) => budgetFromRow(stored));
    const together = yield* budgetsFromRows(rows);

    expect(yield* encodeBudgets(single)).toStrictEqual(expected);
    expect(yield* encodeBudgets(together)).toStrictEqual(expected);
  })
);

it.effect.each([
  { created_at_ms: -62_135_596_800_001 },
  { updated_at_ms: 253_402_300_800_000 },
  { updated_at_ms: Number.POSITIVE_INFINITY },
  { created_at_ms: "2026-07-01T05:00:00Z" },
  { cap: "0" },
  { cap: "-1" },
  { cap: "1e3" },
  { cap: "1.001" },
  { cap: "01" },
  { currency: "ZZZ" },
  { group_name: " " },
  { group_name: "" },
  { group_name: null },
  { id: "budget" },
  { category_id: null },
])("refuses a stored Budget with %j, also among valid rows", (fields) =>
  Effect.gen(function* () {
    const single = yield* Effect.exit(budgetFromRow(row(fields)));
    const together = yield* Effect.exit(budgetsFromRows([row(), row(fields), row()]));

    expect([Exit.isFailure(single), Exit.isFailure(together)]).toStrictEqual([true, true]);
  })
);

const months = {
  Bogota: ["America/Bogota", "2026-07-01T05:00:00Z", "2026-08-01T05:00:00Z"],
  NewYork: ["America/New_York", "2026-03-01T05:00:00Z", "2026-04-01T04:00:00Z"],
  Kathmandu: ["Asia/Kathmandu", "2026-06-30T18:15:00Z", "2026-07-31T18:15:00Z"],
} as const;

const periodOf = ([zone, from, to]: readonly [string, string, string]): AppliedBudgetMonth => ({
  timeZone: IanaTimeZone.make(zone),
  from: DateTime.makeUnsafe(from),
  to: DateTime.makeUnsafe(to),
});

const money = (amount: string, currency: Currency = "COP"): Money => ({
  amount: BigDecimal.fromStringUnsafe(amount),
  currency,
});

const budget: Budget = {
  id: BudgetId.make(budgetId),
  categoryId: dining,
  cap: money("100.5"),
  createdAt: DateTime.makeUnsafe("2026-07-01T05:00:00Z"),
  updatedAt: DateTime.makeUnsafe("2026-07-02T05:00:00Z"),
  groupName: "Casa",
};

const statusesIn = (period: AppliedBudgetMonth): ReadonlyArray<BudgetStatus> => [
  { budget, period, type: "under", spent: money("40.25"), remaining: money("60.25") },
  { budget, period, type: "reached", spent: money("100.5") },
  { budget, period, type: "over", spent: money("101"), overBy: money("0.5") },
];

const workspaceOf = (
  period: AppliedBudgetMonth,
  statuses: ReadonlyArray<BudgetStatus>
): typeof BudgetWorkspace.Type => ({
  period,
  statuses,
  budgets: [budget],
  unbudgetedExpenses: [{ categoryId: groceries, spent: money("7.5", "USD") }],
  cashFlow: { income: [money("9")], expenses: [money("241.75"), money("7.5", "USD")] },
  initialized: true,
});

const encodeComplete = Schema.encodeEffect(Schema.toCodecJson(BudgetWorkspace));

it.effect("encodes a Budget workspace exactly as its complete schema does", () =>
  Effect.gen(function* () {
    const bogota = periodOf(months.Bogota);

    const workspaces = [
      ...Object.values(months).map((month) => {
        const period = periodOf(month);

        return workspaceOf(period, statusesIn(period));
      }),
      workspaceOf(periodOf(months.Bogota), statusesIn(bogota)),
      workspaceOf(periodOf(months.Kathmandu), statusesIn(bogota)),
    ];

    const encoded = yield* Effect.forEach(workspaces, (workspace) =>
      encodeBudgetWorkspace(workspace)
    );

    expect(encoded).toStrictEqual(
      yield* Effect.forEach(workspaces, (workspace) => encodeComplete(workspace))
    );
    expect(encoded).toHaveLength(5);
  })
);

it.effect("refuses to encode a Budget workspace that its complete schema refuses", () =>
  Effect.gen(function* () {
    const period = periodOf(months.Bogota);
    const reached = { budget, period, type: "reached", spent: money("100.5") } as const;

    const under = (spent: string, remaining: string): BudgetStatus => ({
      ...reached,
      type: "under",
      spent: money(spent),
      remaining: money(remaining),
    });

    const over = (spent: string, overBy: string): BudgetStatus => ({
      ...reached,
      type: "over",
      spent: money(spent),
      overBy: money(overBy),
    });

    const shifted = { ...period, to: DateTime.makeUnsafe("2026-08-01T05:00:00.001Z") };
    const zeroCap = { ...budget, cap: money("0") };
    const blank = { ...budget, groupName: " " };
    const ancient = { ...budget, createdAt: DateTime.makeUnsafe(-62_135_596_800_001) };

    const refused = {
      remaining: workspaceOf(period, [under("40.25", "60.24")]),
      reached: workspaceOf(period, [{ ...reached, spent: money("100.49") }]),
      overage: workspaceOf(period, [over("101", "0.51")]),
      precision: workspaceOf(period, [over("100.501", "0.001")]),
      currency: workspaceOf(period, [{ ...reached, spent: money("100.5", "USD") }]),
      period: workspaceOf(shifted, statusesIn(shifted)),
      zeroCap: workspaceOf(period, [{ ...reached, budget: zeroCap, spent: money("0") }]),
      blankGroup: workspaceOf(period, [{ ...reached, budget: blank }]),
      timestamp: workspaceOf(period, [{ ...reached, budget: ancient }]),
      listedZeroCap: { ...workspaceOf(period, []), budgets: [zeroCap] },
    };

    const accepted = yield* Effect.filter(Object.entries(refused), ([, workspace]) =>
      encodeBudgetWorkspace(workspace).pipe(Effect.isSuccess)
    );

    expect(accepted.map(([label]) => label)).toStrictEqual([]);
  })
);

it.effect(
  "creates, reads, revises and deletes a Budget without touching its neighbor",
  onStore((store) =>
    Effect.gen(function* () {
      const created = yield* create({ cap: cop("100.50"), groupName: "Casa" });
      const neighbor = yield* create({ cap: usd("7"), groupName: "Viaje" });
      const { id } = created.budget;

      expect(created).toStrictEqual({
        status: 201,
        budget: {
          id,
          categoryId: dining,
          cap: cop("100.5"),
          createdAt: "2026-07-15T12:00:00.000Z",
          updatedAt: "2026-07-15T12:00:00.000Z",
          groupName: "Casa",
        },
      });

      expect(
        yield* refusals([
          create({ cap: cop("9") }),
          create({ cap: cop("9"), month: "2026-08" }),
          revise(created.budget, { cap: { amount: "100", currency: "EUR" } }),
          revise(neighbor.budget, { cap: cop("7") }),
        ])
      ).toStrictEqual([repeatsCategory, repeatsCategory, refusedInput, refusedInput]);

      const august = instant("2026-08-01T05:00:00Z");

      const revised = yield* revise(
        created.budget,
        { categoryId: groceries, cap: cop("80"), month: "2026-08" },
        { now: august }
      );

      expect(revised).toStrictEqual({
        status: 200,
        budget: {
          ...created.budget,
          categoryId: groceries,
          cap: cop("80"),
          updatedAt: "2026-08-01T05:00:00.000Z",
        },
      });
      expect(yield* read(id, { now: august })).toStrictEqual(revised.budget);
      expect((yield* read(id, { now: august - 1 })).cap).toStrictEqual(cop("100.5"));

      const deleted = yield* deleteLocalBudget(id, alice, july);
      expect(deleted).toMatchObject({ status: 200, body: { data: id } });

      expect(yield* Effect.flip(read(id))).toStrictEqual(missing);
      expect(yield* Effect.flip(deleteLocalBudget(id, alice, july))).toStrictEqual(missing);
      expect(yield* Effect.flip(revise(created.budget, { cap: cop("1") }))).toStrictEqual(missing);

      expect(
        store.exec(
          "SELECT DISTINCT budget_id FROM budget_month_plan_records WHERE kind='cap' ORDER BY budget_id"
        )
      ).toStrictEqual([{ budget_id: neighbor.budget.id }]);
      expect(yield* list()).toStrictEqual([neighbor.budget]);
      expect((yield* create({ categoryId: groceries, cap: cop("5") })).status).toBe(201);
    })
  )
);

it.effect(
  "creates the Budget of a chosen id once, and never over a later change",
  onStore(() =>
    Effect.gen(function* () {
      const { budget } = yield* create({ id: budgetId });
      expect(budget.id).toBe(budgetId);

      yield* revise(budget, { cap: cop("40"), groupName: "Casa" });
      const repeated = yield* create({ id: budgetId, categoryId: transport, cap: usd("3") });

      expect(repeated.status).toBe(201);
      expect(yield* caps("2026-07")).toStrictEqual(["dining 40 COP Casa"]);

      yield* deleteLocalBudget(budget.id, alice, july);
      yield* create({});
      expect(yield* Effect.flip(revise(budget, { cap: cop("9") }))).toStrictEqual(missing);
      expect(yield* caps("2026-07")).toStrictEqual(["dining 100 COP Alimentación"]);
    })
  )
);

it.effect(
  "freezes only written Budget months and previews the closest earlier plan",
  onStore((store) =>
    Effect.gen(function* () {
      const food = (caps: ReadonlyArray<string>): ReadonlyArray<string> =>
        caps.map((cap) => `${cap} COP Alimentación`);

      const { budget: base } = yield* create({
        categoryId: groceries,
        cap: cop("50"),
        month: "2026-06",
      });

      const { budget: monthly } = yield* create({});
      recorder(store)({ amount: "30" });

      const repeated = { categoryId: groceries, cap: cop("9") };
      expect(
        yield* refusals([create(repeated), create({ ...repeated, month: "2026-08" })])
      ).toStrictEqual([repeatsCategory, repeatsCategory]);

      const july = food(["dining 100", "groceries 50"]);
      expect(yield* plan("2026-07")).toStrictEqual({ initialized: true, caps: july });
      expect(yield* plan("2026-08")).toStrictEqual({ initialized: false, caps: july });

      yield* revise(base, { cap: cop("70"), month: "2026-06" });
      expect(yield* caps("2026-07")).toStrictEqual(july);
      expect(yield* caps("2026-06")).toStrictEqual(food(["groceries 70"]));

      yield* revise(monthly, { cap: cop("150"), month: "2026-10" });
      yield* revise(monthly, { cap: cop("120"), month: "2026-08" });
      yield* revise(monthly, { cap: cop("90") });

      const planned = yield* Effect.forEach(
        ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2027-01"],
        (month) => report({ month, categoryId: dining })
      );

      expect(
        planned.map(({ initialized, statuses }) => [
          initialized,
          ...statuses.map((status) => status.budget.cap.amount),
        ])
      ).toStrictEqual([
        [true],
        [true, "90"],
        [true, "120"],
        [false, "120"],
        [true, "150"],
        [false, "150"],
      ]);

      yield* revise(monthly, { cap: cop("60"), month: "2026-05" });
      expect(yield* caps("2026-06")).toStrictEqual(food(["dining 60", "groceries 70"]));
      expect(yield* caps("2026-05")).toStrictEqual(food(["dining 60"]));
      expect(yield* caps("2026-04")).toStrictEqual([]);
    })
  )
);

it.effect(
  "changes a Group Currency from its month on and keeps it through a rename",
  onStore((store) =>
    Effect.gen(function* () {
      const { budget: first } = yield* create({ groupName: "Casa" });

      yield* create({ groupName: "Casa", categoryId: groceries, cap: cop("40") });
      yield* create({ groupName: "Ocio", categoryId: transport, cap: cop("8") });
      enrollNeighbor(store);
      yield* create({ groupName: "Casa" }, { user: bob });

      const before = ["dining 100 COP Casa", "groceries 40 COP Casa", "transport 8 COP Ocio"];
      expect(yield* plan("2026-09")).toStrictEqual({ initialized: false, caps: before });

      const changed = yield* revise(first, {
        month: "2026-09",
        group: { from: "Casa", name: "Casa", currency: "USD" },
      });

      expect(changed.budget.cap).toStrictEqual(usd("100"));

      const after = ["transport 8 COP Ocio", "dining 100 USD Casa", "groceries 40 USD Casa"];
      expect(yield* caps("2026-08")).toStrictEqual(before);
      expect(yield* caps("2026-09")).toStrictEqual(after);
      expect(yield* caps("2027-01")).toStrictEqual(after);
      expect(yield* caps("2026-09", { user: bob })).toStrictEqual(["dining 100 COP Casa"]);

      const month = "2026-10";

      expect(
        yield* refusals([
          revise(first, { month, cap: cop("3") }),
          revise(first, { month, group: { from: "Casa", name: "Ocio" } }),
          revise(first, { month, group: { from: "Viaje", name: "Hogar" } }),
        ])
      ).toStrictEqual([refusedInput, refusedInput, refusedInput]);

      const member = { groupName: "Casa", categoryId: category(5) };

      expect(
        yield* refusals([
          create({ ...member, cap: cop("3"), month: "2026-09" }),
          create({ ...member, cap: usd("3"), month: "2026-08" }),
          revise(first, { month, groupName: "Ocio" }),
        ])
      ).toStrictEqual([usesCurrency("USD"), usesCurrency("COP"), usesCurrency("COP")]);

      const rename = { month, group: { from: "Casa", name: "Hogar" } };
      yield* revise(first, rename);
      expect(yield* Effect.flip(revise(first, rename))).toStrictEqual(refusedInput);

      const renamed = (planned: ReadonlyArray<string>): ReadonlyArray<string> =>
        planned.map((cap) => cap.replace("Casa", "Hogar"));

      expect(yield* caps("2026-08")).toStrictEqual(renamed(before));
      expect(yield* caps("2026-09")).toStrictEqual(renamed(after));
      expect(yield* caps("2026-07", { user: bob })).toStrictEqual(["dining 100 COP Casa"]);
    })
  )
);

it.effect(
  "renames every Budget of a group, named by default or later, and none of another group",
  onStore(() =>
    Effect.gen(function* () {
      const { budget: food } = yield* create({});
      const { budget: home } = yield* create({ groupName: "Casa", categoryId: transport });

      yield* revise(home, {
        month: "2026-09",
        group: { from: "Casa", name: "Casa", currency: "USD" },
      });
      yield* create({
        groupName: "Alimentación",
        categoryId: transport,
        cap: cop("7"),
        month: "2026-09",
      });
      yield* revise(food, { month: "2026-08", group: { from: "Alimentación", name: "Comida" } });

      expect(yield* caps("2026-07")).toStrictEqual([
        "dining 100 COP Comida",
        "transport 100 COP Casa",
      ]);
      expect(yield* caps("2026-09")).toStrictEqual([
        "dining 100 COP Comida",
        "transport 7 COP Comida",
        "transport 100 USD Casa",
      ]);
    })
  )
);

it.effect(
  "keeps a moved Budget's past Currency and gives it its new group's from then on",
  onStore(() =>
    Effect.gen(function* () {
      const { budget: moved } = yield* create({ groupName: "Casa" });

      yield* revise(moved, {
        month: "2026-09",
        group: { from: "Casa", name: "Casa", currency: "USD" },
      });
      yield* revise(moved, { month: "2026-10", groupName: "Nido" });

      expect(yield* caps("2026-08")).toStrictEqual(["dining 100 COP Nido"]);
      expect(yield* caps("2026-09")).toStrictEqual(["dining 100 USD Nido"]);

      const { budget: trip } = yield* create({
        groupName: "Miami",
        categoryId: groceries,
        cap: usd("5"),
      });

      yield* revise(trip, {
        month: "2026-12",
        group: { from: "Miami", name: "Miami", currency: "EUR" },
      });
      yield* revise(moved, { month: "2026-11", groupName: "Miami" });

      const { budget: late } = yield* create({
        groupName: "Miami",
        categoryId: transport,
        cap: { amount: "8", currency: "EUR" },
        month: "2027-01",
      });

      expect(yield* caps("2026-08")).toStrictEqual([
        "dining 100 COP Miami",
        "groceries 5 USD Miami",
      ]);
      expect(yield* caps("2026-11")).toStrictEqual([
        "dining 100 USD Miami",
        "groceries 5 USD Miami",
      ]);
      expect(yield* caps("2027-01")).toStrictEqual([
        "dining 100 EUR Miami",
        "groceries 5 EUR Miami",
        "transport 8 EUR Miami",
      ]);

      yield* revise(late, { month: "2026-11", cap: usd("6") });
      expect(yield* caps("2026-11")).toContain("transport 6 USD Miami");
      expect(yield* caps("2026-12")).toContain("transport 6 EUR Miami");
    })
  )
);

it.effect(
  "lets a group name start again in another Currency once its last Budget leaves",
  onStore(() =>
    Effect.gen(function* () {
      const { budget: deleted } = yield* create({ groupName: "Viaje" });
      const { budget: moved } = yield* create({ groupName: "Viaje", categoryId: groceries });
      const again = create({ groupName: "Viaje", categoryId: transport, cap: usd("8") });

      yield* deleteLocalBudget(deleted.id, alice, july);
      expect(yield* Effect.flip(again)).toStrictEqual(usesCurrency("COP"));

      yield* revise(moved, { groupName: "Casa" });
      yield* again;
      expect(yield* caps("2026-07")).toStrictEqual([
        "groceries 100 COP Casa",
        "transport 8 USD Viaje",
      ]);
    })
  )
);

it.effect(
  "refuses a Budget that repeats a group member's Category and Currency in any month",
  onStore((store) =>
    Effect.gen(function* () {
      const { budget: member } = yield* create({ groupName: "Casa" });

      const change = (month: string, currency: Currency): ReturnType<typeof revise> =>
        revise(member, { month, group: { from: "Casa", name: "Casa", currency } });

      yield* change("2026-09", "USD");
      yield* change("2026-11", "EUR");

      const repeats = (["COP", "USD", "EUR"] as const).flatMap((currency) =>
        ["2026-07", currency === "COP" ? "2026-08" : "2026-10"].map((month) =>
          create({ cap: { amount: "5", currency }, month })
        )
      );

      expect(yield* refusals(repeats)).toStrictEqual([
        repeatsCategory,
        repeatsCategory,
        repeatsFrom("2026-09"),
        repeatsCategory,
        repeatsFrom("2026-11"),
        repeatsFrom("2026-11"),
      ]);
      expect(store.exec("SELECT id FROM budgets")).toStrictEqual([{ id: member.id }]);
      expect((yield* plan("2026-10")).initialized).toBe(false);

      yield* create({ cap: { amount: "5", currency: "GBP" }, month: "2026-10" });
      expect(yield* caps("2026-10")).toStrictEqual([
        "dining 5 GBP Alimentación",
        "dining 100 USD Casa",
      ]);
    })
  )
);

it.effect(
  "plans a Category again in the Currency that its group left, from that month on",
  onStore((store) =>
    Effect.gen(function* () {
      const { budget: member } = yield* create({ groupName: "Casa" });

      yield* revise(member, {
        month: "2026-09",
        group: { from: "Casa", name: "Casa", currency: "USD" },
      });

      const { budget: again } = yield* create({
        groupName: "Viaje",
        cap: cop("7"),
        month: "2026-09",
      });

      recorder(store)({ amount: "3", at: "2026-09-10T12:00:00Z" });

      const { statuses, unbudgetedExpenses } = yield* report({ month: "2026-09" });

      expect(statuses.map(({ budget, spent }) => [summary(budget), spent.amount])).toStrictEqual([
        ["dining 7 COP Viaje", "3"],
        ["dining 100 USD Casa", "0"],
      ]);
      expect(unbudgetedExpenses).toStrictEqual([]);

      yield* revise(member, { cap: cop("90") });

      expect(
        yield* refusals([
          revise(again, { month: "2026-08", cap: cop("7") }),
          create({ cap: cop("5"), month: "2026-10" }),
          revise(member, {
            month: "2026-11",
            group: { from: "Casa", name: "Casa", currency: "COP" },
          }),
        ])
      ).toStrictEqual([
        repeatsAfterChanging(
          "month",
          "Choose a month in which the Category has no other Budget in that Currency."
        ),
        repeatsCategory,
        repeatsAfterChanging(
          "group.currency",
          "Choose a Currency that the other Budgets of its Categories do not use."
        ),
      ]);

      expect(yield* caps("2026-08")).toStrictEqual(["dining 90 COP Casa"]);
      expect(yield* caps("2026-10")).toStrictEqual(["dining 7 COP Viaje", "dining 100 USD Casa"]);
    })
  )
);

it.effect(
  "carries a Group Currency change over later plans, up to the next change",
  onStore(() =>
    Effect.gen(function* () {
      const { budget } = yield* create({ groupName: "Casa" });
      yield* create({ groupName: "Casa", month: "2026-10", categoryId: groceries, cap: cop("40") });

      const change = (month: string, currency: Currency): ReturnType<typeof revise> =>
        revise(budget, { month, group: { from: "Casa", name: "Casa", currency } });

      yield* change("2026-12", "EUR");
      yield* change("2027-02", "COP");
      yield* change("2026-09", "USD");

      const both = (currency: Currency): ReadonlyArray<string> => [
        `dining 100 ${currency} Casa`,
        `groceries 40 ${currency} Casa`,
      ];

      expect(yield* caps("2026-08")).toStrictEqual(["dining 100 COP Casa"]);
      expect(yield* caps("2026-09")).toStrictEqual(["dining 100 USD Casa"]);
      expect(yield* caps("2026-10")).toStrictEqual(both("USD"));
      expect(yield* caps("2026-12")).toStrictEqual(both("EUR"));
      expect(yield* caps("2027-02")).toStrictEqual(both("COP"));
    })
  )
);

it.effect(
  "refuses a Group Currency change that would lose the precision of an applied cap",
  onStore(() =>
    Effect.gen(function* () {
      const { budget: first } = yield* create({ groupName: "Viaje", cap: usd("10") });

      const { budget: other } = yield* create({
        groupName: "Viaje",
        categoryId: groceries,
        cap: usd("20.5"),
      });

      const change = revise(first, {
        month: "2026-09",
        group: { from: "Viaje", name: "Viaje", currency: "JPY" },
      });

      expect(yield* Effect.flip(change)).toStrictEqual(refusedInput);
      expect((yield* plan("2026-09")).initialized).toBe(false);

      yield* revise(other, { cap: usd("21"), month: "2026-08" });
      yield* revise(other, { cap: usd("1000.5"), month: "2026-11" });
      expect(yield* Effect.flip(change)).toStrictEqual(refusedInput);

      yield* revise(other, { cap: usd("1000"), month: "2026-11" });
      yield* change;
      expect(yield* caps("2026-07")).toStrictEqual([
        "dining 10 USD Viaje",
        "groceries 20.5 USD Viaje",
      ]);
      expect(yield* caps("2026-09")).toStrictEqual([
        "dining 10 JPY Viaje",
        "groceries 21 JPY Viaje",
      ]);
    })
  )
);

it.effect(
  "refuses an amount that the group's Currency of another month cannot hold",
  onStore(() =>
    Effect.gen(function* () {
      const yen = (amount: string): MoneyInput => ({ amount, currency: "JPY" });
      const { budget: first } = yield* create({ groupName: "Casa" });

      const change = (month: string, currency: Currency): ReturnType<typeof revise> =>
        revise(first, { month, group: { from: "Casa", name: "Casa", currency } });

      yield* change("2026-10", "JPY");

      const member = { groupName: "Casa", categoryId: groceries };

      const { budget: later } = yield* create({ ...member, month: "2026-11", cap: yen("10") });

      const { budget: apart } = yield* create({
        groupName: "Viaje",
        categoryId: transport,
        cap: cop("10.5"),
      });

      expect(
        yield* refusals([
          create({ groupName: "Casa", categoryId: category(5), cap: cop("10.5") }),
          revise(apart, { month: "2026-09", groupName: "Casa" }),
          revise(later, { month: "2026-09", cap: cop("10.5") }),
        ])
      ).toStrictEqual([refusedInput, refusedInput, refusedInput]);

      yield* revise(first, { month: "2026-10", cap: yen("90") });
      yield* revise(first, { month: "2026-09", cap: cop("80.5") });
      expect(yield* caps("2026-09")).toStrictEqual([
        "dining 80.5 COP Casa",
        "transport 10.5 COP Viaje",
      ]);
      expect(yield* caps("2026-10")).toStrictEqual([
        "transport 10.5 COP Viaje",
        "dining 90 JPY Casa",
      ]);
    })
  )
);

it.effect(
  "changes a Currency when only a later one has amounts too precise for it",
  onStore(() =>
    Effect.gen(function* () {
      const { budget } = yield* create({ groupName: "Casa" });

      const change = (month: string, currency: Currency): ReturnType<typeof revise> =>
        revise(budget, { month, group: { from: "Casa", name: "Casa", currency } });

      yield* change("2026-10", "USD");
      yield* revise(budget, { month: "2026-10", cap: usd("10.5") });
      yield* change("2026-08", "JPY");

      expect(yield* caps("2026-09")).toStrictEqual(["dining 100 JPY Casa"]);
      expect(yield* caps("2026-10")).toStrictEqual(["dining 10.5 USD Casa"]);
    })
  )
);

it.effect(
  "plans an exact amount in a group that used a coarser Currency before it started",
  onStore(() =>
    Effect.gen(function* () {
      const { budget: first } = yield* create({
        groupName: "Casa",
        cap: { amount: "100", currency: "JPY" },
      });

      const change = (month: string, currency: Currency): ReturnType<typeof revise> =>
        revise(first, { month, group: { from: "Casa", name: "Casa", currency } });

      yield* change("2026-10", "USD");

      const { budget: exact } = yield* create({
        groupName: "Casa",
        categoryId: groceries,
        cap: usd("10.5"),
        month: "2026-11",
      });

      expect(yield* caps("2026-09")).toStrictEqual(["dining 100 JPY Casa"]);
      expect(yield* caps("2026-11")).toContain("groceries 10.5 USD Casa");

      const before = (month: string): ReturnType<typeof read> =>
        read(exact.id, { now: instant(`${month}-15T12:00:00Z`) });

      expect((yield* before("2026-09")).cap).toStrictEqual({ amount: "11", currency: "JPY" });
      yield* revise(exact, { month: "2026-11", cap: usd("20.5") });
      expect((yield* before("2026-10")).cap).toStrictEqual(usd("20.5"));

      yield* change("2026-08", "CLP");
      expect(yield* caps("2026-09")).toStrictEqual(["dining 100 CLP Casa"]);
      expect(
        yield* Effect.flip(revise(exact, { month: "2026-09", groupName: "Nido" }))
      ).toStrictEqual(refusedInput);

      yield* revise(exact, { month: "2026-10", groupName: "Nido" });
      expect(yield* caps("2026-10")).toContain("groceries 20.5 USD Nido");
    })
  )
);

it.effect(
  "never saves a confirmed amount in a Currency that its group took meanwhile",
  onStore(() =>
    Effect.gen(function* () {
      const { budget: first } = yield* create({ groupName: "Casa" });
      const { budget: second } = yield* create({ groupName: "Casa", categoryId: groceries });

      const confirmed = yield* decodeChange({ month: "2026-07", cap: cop("500000") }).pipe(
        Effect.flatMap((input) => prepareBudgetChange({ id: second.id, input }, alice, july))
      );

      const currency = yield* decodeChange({
        month: "2026-07",
        group: { from: "Casa", name: "Casa", currency: "USD" },
      }).pipe(Effect.flatMap((input) => prepareBudgetChange({ id: first.id, input }, alice, july)));

      yield* commitLocalPlan(currency);
      expect(yield* Effect.flip(commitLocalPlan(confirmed))).toStrictEqual(refusedInput);
      expect(yield* caps("2026-07")).toStrictEqual([
        "dining 100 USD Casa",
        "groceries 100 USD Casa",
      ]);
    })
  )
);

it.effect(
  "holds 128 Budgets in Currency order and refuses one more",
  onStore((store) =>
    Effect.gen(function* () {
      const currencies = ["BRL", "CLP", "COP", "EUR", "GBP", "MXN", "PEN", "USD"];
      const categories = Array.from({ length: 16 }, (_, index) => category(index + 1));

      const expected = currencies.flatMap((currency) =>
        categories.map((categoryId) => `${currency} ${categoryId}`)
      );

      for (const [index, pair] of expected.toReversed().entries()) {
        const [currency = "", categoryId = ""] = pair.split(" ");

        if (pair !== `COP ${dining}`) {
          store.exec(
            "INSERT INTO budgets(id,user_id,category_id,category_revision,currency,cap,created_at_ms,updated_at_ms,group_name) VALUES (?,?,?,'co-1',?,'5',0,0,?)",
            `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
            alice,
            categoryId,
            currency,
            currency
          );
        }
      }

      expect((yield* create({ groupName: "COP" })).status).toBe(201);
      expect(yield* Effect.flip(create({ cap: { amount: "5", currency: "JPY" } }))).toStrictEqual(
        refusedInput
      );

      const pairs = (budgets: ReadonlyArray<BudgetView>): ReadonlyArray<string> =>
        budgets.map(({ cap, categoryId }) => `${cap.currency} ${categoryId}`);

      expect(pairs(yield* list())).toStrictEqual(expected);
      expect(pairs((yield* report()).statuses.map((status) => status.budget))).toStrictEqual(
        expected
      );
    })
  )
);

it.effect(
  "counts a User's outflows of the half-open month and lists what no Budget covers",
  onStore((store) =>
    Effect.gen(function* () {
      const record = recorder(store);
      enrollNeighbor(store);
      yield* create({});
      yield* create({ cap: usd("32"), groupName: "Viaje" });
      yield* create({ categoryId: groceries, cap: cop("127.99") });

      for (const movement of [
        { amount: "1", at: "2026-07-01T05:00:00Z" },
        { amount: "2", at: "2026-07-01T04:59:59.999Z" },
        { amount: "4", at: "2026-08-01T04:59:59.999Z" },
        { amount: "8", at: "2026-08-01T05:00:00Z" },
        { amount: "16", direction: "inflow" },
        { amount: "32", currency: "USD" },
        { amount: "64", user: bob },
        { amount: "128", categoryId: groceries },
        { amount: "2048", categoryId: groceries, currency: "USD" },
        { amount: "256", categoryId: transport },
        { amount: "512", categoryId: transport, currency: "EUR" },
        { amount: "1024", categoryId: transport, direction: "inflow" },
      ] satisfies ReadonlyArray<Movement>) {
        record(movement);
      }

      const observed = Effect.fn(function* (
        search: Readonly<Record<string, string>>,
        actor?: Actor
      ) {
        const { statuses, unbudgetedExpenses, cashFlow } = yield* report(search, actor);

        const text = ({ amount, currency }: typeof MoneyView.Type): string =>
          `${amount} ${currency}`;

        return {
          statuses: statuses.map(
            (status) =>
              `${categoryNames.get(status.budget.categoryId)} ${status.type} ${text(status.spent)}`
          ),
          unbudgeted: unbudgetedExpenses.map(
            ({ categoryId, spent }) => `${categoryNames.get(categoryId)} ${text(spent)}`
          ),
          income: cashFlow.income.map(text),
          expenses: cashFlow.expenses.map(text),
        };
      });

      const complete = {
        statuses: ["dining under 5 COP", "groceries over 128 COP", "dining reached 32 USD"],
        unbudgeted: ["transport 256 COP", "transport 512 EUR", "groceries 2048 USD"],
        income: ["1040 COP"],
        expenses: ["389 COP", "512 EUR", "2080 USD"],
      };

      expect(yield* observed({ month: "2026-07" })).toStrictEqual(complete);
      expect(yield* observed({}, { now: instant("2026-08-01T04:59:59.999Z") })).toStrictEqual(
        complete
      );
      expect(yield* observed({ month: "2026-07", categoryId: dining })).toStrictEqual({
        statuses: ["dining under 5 COP", "dining reached 32 USD"],
        unbudgeted: [],
        income: ["16 COP"],
        expenses: ["5 COP", "32 USD"],
      });
      expect(yield* observed({ month: "2026-07", currency: "COP" })).toStrictEqual({
        statuses: ["dining under 5 COP", "groceries over 128 COP"],
        unbudgeted: ["transport 256 COP"],
        income: ["1040 COP"],
        expenses: ["389 COP"],
      });
      expect(
        yield* observed({ month: "2026-07", currency: "EUR", categoryId: transport })
      ).toStrictEqual({
        statuses: [],
        unbudgeted: ["transport 512 EUR"],
        income: [],
        expenses: ["512 EUR"],
      });
      expect(
        (yield* observed({ month: "2026-07", currency: "USD", categoryId: dining })).statuses
      ).toStrictEqual(["dining reached 32 USD"]);
      expect(
        (yield* observed({ month: "2026-07", timeZone: "Asia/Tokyo", categoryId: dining })).statuses
      ).toStrictEqual(["dining under 3 COP", "dining reached 32 USD"]);
      expect((yield* observed({ month: "2026-08", categoryId: dining })).statuses).toStrictEqual([
        "dining under 8 COP",
        "dining under 0 USD",
      ]);
    })
  )
);

it.effect(
  "adds up thousands of small movements exactly",
  onStore((store) =>
    Effect.gen(function* () {
      yield* create({});
      yield* create({ categoryId: groceries, cap: cop("25") });
      store.exec(
        "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<5000) INSERT INTO transactions(id,user_id,amount,currency,direction,category_id,occurred_at_ms,created_at_ms) SELECT printf('50000000-0000-4000-8000-%012d',i),?,'0.01','COP','outflow',CASE i%2 WHEN 0 THEN ? ELSE ? END,?,0 FROM seq",
        alice,
        dining,
        groceries,
        july
      );

      const { statuses } = yield* report({ month: "2026-07" });
      expect(statuses.map(({ type, spent }) => [type, spent.amount])).toStrictEqual([
        ["under", "25"],
        ["reached", "25"],
      ]);
    })
  )
);

it("refuses malformed Budget requests", () => {
  const status = (search: string): boolean =>
    Option.isSome(parameters("budgets.getBudgetStatus", `/budget-status?${search}`));

  const decodeCreate = Schema.decodeOption(Schema.toCodecJson(CreateBudgetInput));

  const creates = (amount: string): boolean =>
    Option.isSome(decodeCreate({ categoryId: dining, cap: cop(amount), month: "2026-07" }));

  expect({
    valid: status("timeZone=America/Bogota&month=2026-12"),
    month: status("timeZone=America/Bogota&month=2026-13"),
    timeZone: status("timeZone=America/Macondo&month=2026-12"),
    repeated: status("timeZone=America/Bogota&month=2026-12&month=2026-11"),
    unknown: status("timeZone=America/Bogota&year=2026"),
    id: Option.isSome(parameters("budgets.getBudget", "/budgets/budget")),
    positiveCap: creates("1"),
    negativeCap: creates("-1"),
  }).toStrictEqual({
    valid: true,
    month: false,
    timeZone: false,
    repeated: false,
    unknown: false,
    id: false,
    positiveCap: true,
    negativeCap: false,
  });
});

const CrossingRows = Schema.Array(
  Schema.Struct({
    threshold: Schema.Int,
    grant_id: Schema.NullOr(Schema.String),
    crossing_json: Schema.fromJsonString(Schema.Unknown),
  })
);

it.effect(
  "stores each Budget threshold once with the cap and spending that crossed it",
  onStore((store) =>
    Effect.gen(function* () {
      const record = recorder(store);

      const { budget: exact } = yield* create({
        cap: usd("9007199254740990.05"),
        groupName: "Viaje",
      });

      const { budget: gradual } = yield* create({ categoryId: groceries });
      yield* create({ categoryId: transport, cap: cop("10") });

      const crossingsAt = Effect.fn(function* (now: string) {
        yield* retainLocalBudgetThresholds(alice, instant(now), store.alarm.storage);

        return yield* Schema.decodeUnknownEffect(CrossingRows)(
          store.exec(
            "SELECT threshold,grant_id,crossing_json FROM budget_threshold_crossings ORDER BY rowid"
          )
        );
      });

      const crossing = (
        { id, categoryId, cap }: BudgetView,
        threshold: 80 | 100,
        { spent, detectedAt }: Readonly<{ spent: MoneyInput; detectedAt: string }>
      ): (typeof CrossingRows.Type)[number] => ({
        threshold,
        grant_id: null,
        crossing_json: {
          budgetId: id,
          categoryId,
          cap,
          spent,
          period: {
            from: "2026-07-01T05:00:00.000Z",
            to: "2026-08-01T05:00:00.000Z",
            timeZone: "America/Bogota",
          },
          threshold,
          detectedAt,
          serviceMarket: "CO",
          locale: "es-CO",
        },
      });

      record({ amount: "50", currency: "USD", categoryId: transport });
      record({ amount: "79.99", categoryId: groceries });
      expect(yield* crossingsAt("2026-07-15T12:00:00.000Z")).toStrictEqual([]);

      record({ amount: "9007199254740993.15", currency: "USD" });
      record({ amount: "0.01", categoryId: groceries });

      const at80 = "2026-07-16T12:00:00.000Z";

      const expected = [
        crossing(gradual, 80, { spent: cop("80"), detectedAt: at80 }),
        crossing(exact, 80, { spent: usd("9007199254740993.15"), detectedAt: at80 }),
        crossing(exact, 100, { spent: usd("9007199254740993.15"), detectedAt: at80 }),
      ];

      expect(yield* crossingsAt(at80)).toStrictEqual(expected);

      record({ amount: "20", categoryId: groceries });
      record({ amount: "3", currency: "USD" });

      const at100 = "2026-07-17T12:00:00.000Z";
      expected.push(crossing(gradual, 100, { spent: cop("100"), detectedAt: at100 }));
      expect(yield* crossingsAt(at100)).toStrictEqual(expected);

      record({ amount: "500", categoryId: groceries });
      yield* revise(gradual, { cap: cop("700") });
      expect(yield* crossingsAt("2026-07-18T12:00:00.000Z")).toStrictEqual(expected);
      expect(store.alarm.scheduled()).toStrictEqual(Option.none());
    })
  )
);
