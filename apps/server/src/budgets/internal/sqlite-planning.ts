import { BudgetThresholdEvaluation } from "~/budgets/budgets-contract";
import { commitLocalPlan, prepareLocalWrite } from "~/canonical-admission/canonical-admission";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Array as Arr, BigDecimal, DateTime, Effect, Option, Schema } from "effect";
import type { Statement } from "effect/sql";
import { IanaTimeZone } from "~/kernel/context.pure";
import { Currency, Money, type ReadonlyMoney, encodeMoneyAmount } from "~/kernel/money.pure";
import {
  Budget,
  type BudgetGroupChange,
  BudgetId,
  type CreateBudgetInput,
  type UpdateBudgetInput,
  defaultBudgetGroup,
} from "~/budgets/model.pure";
import { type CategoryId, CategoryReference } from "~/categories/model.pure";
import { currentCategoryRelease, interpretCategory } from "~/categories/decisions.pure";
import type { UserId } from "~/identity/model.pure";
import {
  CanonicalAdmissionUnavailable,
  type CanonicalRejection,
  type LocalMutationResult,
  notFoundRejection,
  validationRejection,
  validationRejectionWithFields,
} from "~/canonical-admission/canonical-admission-contract";
import { resolveLocalCategory, retainLocalCategory } from "~/categories/categories";
import { newId } from "~/secret-material/secret-material";
import {
  formatWhatsAppCategory,
  formatWhatsAppMoney,
  formatWhatsAppMonth,
} from "~/whatsapp/operations";
import { budgetsFromRows } from "./budget-row";

const maximumBudgets = 128;

const monthLength = 7;

const updatedStatus = 200;

const createdStatus = 201;

const pastMonths = "9999-13";

export const budgetUnavailable = (): CanonicalAdmissionUnavailable =>
  new CanonicalAdmissionUnavailable({ cause: "budget_state" });

export const budgetSuccess = (data: Schema.Json): LocalMutationResult => ({
  status: 200,
  outcome: "success",
  body: { data, next: [] },
});

export const missingBudget = (): CanonicalRejection =>
  notFoundRejection("Budget or Category unavailable.");

const invalidBudget = (): CanonicalRejection => validationRejection("Budget input unavailable.");

export const localMonth = ({
  now,
  zone,
}: Readonly<{ now: DateTime.Utc; zone: IanaTimeZone }>): string =>
  now
    .pipe(DateTime.setZone(DateTime.zoneMakeNamedUnsafe(zone)), DateTime.formatIsoDate)
    .slice(0, monthLength);

export const currentUserMonth = Effect.fn(function* (user: UserId, current: number) {
  const sql = yield* SqliteClient;
  const [row] = yield* sql`SELECT time_zone FROM users WHERE id=${user}`;

  const { time_zone } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ time_zone: IanaTimeZone })
  )(row);

  return localMonth({ now: DateTime.makeUnsafe(current), zone: time_zone });
});

const decodeCaps = Schema.decodeUnknownOption(Schema.Array(Schema.toCodecJson(Money)));

const capBeforeStart = ({ cap, currency }: Readonly<{ cap: string; currency: string }>): string =>
  Option.isSome(decodeCaps([{ amount: cap, currency }]))
    ? cap
    : Option.match(BigDecimal.fromString(cap), {
        onNone: () => cap,
        onSome: (amount) => encodeMoneyAmount(BigDecimal.ceil(amount, 0)),
      });

export const plannedBudgets = Effect.fn(function* (
  user: UserId,
  month: string,
  target: Option.Option<BudgetId>
) {
  const sql = yield* SqliteClient;
  const id = Option.getOrNull(target);

  const rows =
    yield* sql`SELECT b.id,b.category_id,b.category_revision,b.created_at_ms,b.updated_at_ms,b.group_name,
    COALESCE((SELECT g.currency FROM budget_month_plan_records g WHERE g.kind='currency' AND g.user_id=b.user_id AND g.budget_id=b.id AND g.month<=${month} ORDER BY g.month DESC LIMIT 1),b.currency) AS currency,
    COALESCE((SELECT p.cap FROM budget_month_plan_records p WHERE p.kind='cap' AND p.user_id=b.user_id AND p.budget_id=b.id AND p.month<=MAX(${month},COALESCE(b.starts_month,'')) ORDER BY p.month DESC LIMIT 1),b.cap) AS cap,
    (b.starts_month IS NULL OR b.starts_month<=${month}) AS active
    FROM budgets b WHERE b.user_id=${user} AND (${id} IS NULL OR b.id=${id}) ORDER BY currency,b.category_id,b.id LIMIT ${maximumBudgets + 1}`;

  if (rows.length > maximumBudgets) return yield* budgetUnavailable();

  const refs = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        category_id: CategoryReference.fields.categoryId,
        category_revision: CategoryReference.fields.revision,
        active: Schema.NullOr(Schema.Literals([0, 1])),
        cap: Schema.String,
        currency: Schema.String,
      })
    )
  )(rows);

  yield* Effect.forEach(
    refs,
    Effect.fnUntraced(function* (ref) {
      if (
        Option.isNone(
          interpretCategory({
            release: currentCategoryRelease,
            reference: { revision: ref.category_revision, categoryId: ref.category_id },
          })
        )
      ) {
        return yield* budgetUnavailable();
      }
    }),
    { discard: true }
  );

  const budgets = yield* budgetsFromRows(
    rows.map((row, index) => {
      const ref = refs[index];

      return ref?.active === 0 ? { ...row, cap: capBeforeStart(ref) } : row;
    })
  );

  return { budgets, active: budgets.filter((_, index) => refs[index]?.active === 1) };
});

const findBudget = Effect.fn(function* (user: UserId, month: string, id: BudgetId) {
  return Arr.head((yield* plannedBudgets(user, month, Option.some(id))).budgets);
});

const freezeMonth = Effect.fn(function* (user: UserId, month: string) {
  const sql = yield* SqliteClient;

  const first =
    yield* sql`INSERT INTO budget_month_plan_records(kind,user_id,month) VALUES('plan',${user},${month}) ON CONFLICT DO NOTHING RETURNING month`;

  if (first.length === 0) return;
  yield* sql`INSERT INTO budget_month_plan_records(kind,user_id,budget_id,month,cap) SELECT 'cap',b.user_id,b.id,${month},
    COALESCE((SELECT p.cap FROM budget_month_plan_records p WHERE p.kind='cap' AND p.user_id=b.user_id AND p.budget_id=b.id AND p.month<${month} ORDER BY p.month DESC LIMIT 1),b.cap)
    FROM budgets b WHERE b.user_id=${user} AND (b.starts_month IS NULL OR b.starts_month<=${month})`;
});

const followCurrency = Effect.fn(function* (
  user: UserId,
  { who, like, month }: Readonly<{ who: Statement.Fragment; like: BudgetId; month: string }>
) {
  const sql = yield* SqliteClient;
  const followers = sql`b.user_id=${user} AND b.id<>${like} AND ${who}`;

  yield* sql`DELETE FROM budget_month_plan_records WHERE kind='currency' AND user_id=${user} AND month>=${month}
    AND budget_id IN (SELECT b.id FROM budgets b WHERE ${followers})`;
  yield* sql`INSERT INTO budget_month_plan_records(kind,user_id,budget_id,month,currency)
    SELECT 'currency',b.user_id,b.id,t.month,t.currency FROM budgets b JOIN (
      SELECT ${month} AS month,COALESCE((SELECT g.currency FROM budget_month_plan_records g WHERE g.kind='currency' AND g.user_id=l.user_id AND g.budget_id=l.id AND g.month<=${month} ORDER BY g.month DESC LIMIT 1),l.currency) AS currency
      FROM budgets l WHERE l.user_id=${user} AND l.id=${like} UNION ALL
      SELECT month,currency FROM budget_month_plan_records WHERE kind='currency' AND user_id=${user} AND budget_id=${like} AND month>${month}
    ) t WHERE ${followers}`;
});

const joinGroup = Effect.fn(function* (
  user: UserId,
  {
    id,
    group,
    currency,
    month,
    from,
  }: Readonly<{ id: BudgetId; group: string; currency: Currency; month: string; from: string }>
) {
  const sql = yield* SqliteClient;

  const peers = yield* sql`SELECT id,denomination FROM (SELECT b.id,b.created_at_ms,
    COALESCE((SELECT g.currency FROM budget_month_plan_records g WHERE g.kind='currency' AND g.user_id=b.user_id AND g.budget_id=b.id AND g.month<=${month} ORDER BY g.month DESC LIMIT 1),b.currency) AS denomination
    FROM budgets b WHERE b.user_id=${user} AND b.group_name=${group} AND b.id<>${id})
    ORDER BY denomination=${currency} DESC,created_at_ms,id LIMIT 1`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ id: BudgetId, denomination: Currency }))
      )
    )
  );

  const [peer] = peers;

  if (peer === undefined) return;

  if (peer.denomination !== currency) {
    return yield* validationRejectionWithFields({
      message: "The Budget Group uses another Currency in that month.",
      fields: [
        {
          path: "groupName",
          message: `Choose another groupName: this one uses ${peer.denomination}.`,
        },
      ],
    });
  }

  yield* followCurrency(user, { who: sql`b.id=${id}`, like: peer.id, month: from });
});

const repeatedField = {
  categoryId: "Choose a Category without a Budget in that Currency.",
  groupName: "Choose a groupName whose Currency the Category's other Budgets do not use.",
  "group.currency": "Choose a Currency that the other Budgets of its Categories do not use.",
  month: "Choose a month in which the Category has no other Budget in that Currency.",
} as const;

type RepeatedField = keyof typeof repeatedField;

const refuseRepeated = Effect.fn(function* (
  user: UserId,
  { month: from, changed }: Readonly<{ month: string; changed: RepeatedField }>
) {
  const sql = yield* SqliteClient;

  const repeated = yield* sql`WITH pairs AS (
    SELECT a.id AS one,a.currency AS one_base,b.id AS two,b.currency AS two_base,
      MAX(COALESCE(a.starts_month,''),COALESCE(b.starts_month,'')) AS start
    FROM budgets a JOIN budgets b ON b.user_id=a.user_id AND b.category_id=a.category_id AND b.id>a.id WHERE a.user_id=${user}
  ), periods AS (
    SELECT one,one_base,two,two_base,start AS month FROM pairs UNION
    SELECT p.one,p.one_base,p.two,p.two_base,g.month FROM pairs p JOIN budget_month_plan_records g
      ON g.kind='currency' AND g.user_id=${user} AND g.budget_id IN (p.one,p.two) AND g.month>p.start
  ) SELECT p.month FROM periods p WHERE
    COALESCE((SELECT g.currency FROM budget_month_plan_records g WHERE g.kind='currency' AND g.user_id=${user} AND g.budget_id=p.one AND g.month<=p.month ORDER BY g.month DESC LIMIT 1),p.one_base)=
    COALESCE((SELECT g.currency FROM budget_month_plan_records g WHERE g.kind='currency' AND g.user_id=${user} AND g.budget_id=p.two AND g.month<=p.month ORDER BY g.month DESC LIMIT 1),p.two_base) ORDER BY p.month LIMIT 1`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ month: Schema.String })))
    )
  );

  const [first] = repeated;

  if (first === undefined) return;

  return yield* validationRejectionWithFields({
    message: "The Category already has a Budget in that Currency.",
    fields: [
      changed === "categoryId" && first.month > from
        ? { path: "month", message: `Its other Budget uses that Currency from ${first.month}.` }
        : { path: changed, message: repeatedField[changed] },
    ],
  });
});

const refuseImprecise = Effect.fn(function* (user: UserId, id: BudgetId) {
  const sql = yield* SqliteClient;

  const applied = yield* sql`SELECT DISTINCT
    COALESCE((SELECT c.cap FROM budget_month_plan_records c WHERE c.kind='cap' AND c.user_id=${user} AND c.budget_id=b.id AND c.month<=r.month ORDER BY c.month DESC LIMIT 1),b.cap) AS amount,
    COALESCE((SELECT g.currency FROM budget_month_plan_records g WHERE g.kind='currency' AND g.user_id=${user} AND g.budget_id=b.id AND g.month<=r.month ORDER BY g.month DESC LIMIT 1),b.currency) AS currency
    FROM budgets b JOIN budget_month_plan_records r ON r.user_id=b.user_id AND r.budget_id=b.id AND r.month>=COALESCE(b.starts_month,'')
    WHERE b.user_id=${user} AND b.group_name=(SELECT group_name FROM budgets WHERE user_id=${user} AND id=${id})`;

  if (Option.isNone(decodeCaps(applied))) return yield* invalidBudget();
});

const saveCap = Effect.fn(function* (
  user: UserId,
  { id, month, cap }: Readonly<{ id: BudgetId; month: string; cap: ReadonlyMoney }>
) {
  const sql = yield* SqliteClient;

  yield* sql`INSERT INTO budget_month_plan_records(kind,user_id,budget_id,month,cap) VALUES('cap',${user},${id},${month},${encodeMoneyAmount(cap.amount)})
    ON CONFLICT(user_id,budget_id,month) WHERE kind='cap' DO UPDATE SET cap=excluded.cap`;
});

const budgetCategory = Effect.fnUntraced(function* (user: UserId, categoryId: CategoryId) {
  return yield* resolveLocalCategory({
    userId: user,
    capture: {
      caller: Option.some(categoryId),
      direction: "outflow",
      counterparty: Option.none(),
    },
  }).pipe(
    Effect.tapError(Effect.logDebug),
    Effect.catchTag("CategoryNotFound", () => Effect.fail(missingBudget()))
  );
});

type Settled = Readonly<{
  id: BudgetId;
  month: string;
  current: number;
  status: LocalMutationResult["status"];
  changed: RepeatedField;
}>;

const settleBudget = Effect.fn(function* (
  user: UserId,
  { id, month, current, status, changed }: Settled
) {
  yield* refuseRepeated(user, { month, changed });
  yield* refuseImprecise(user, id);
  const saved = yield* findBudget(user, month, id);

  if (Option.isNone(saved)) return yield* budgetUnavailable();
  yield* (yield* BudgetThresholdEvaluation)(user, current);

  return {
    ...budgetSuccess(yield* Schema.encodeEffect(Schema.toCodecJson(Budget))(saved.value)),
    status,
  } satisfies LocalMutationResult;
});

const insertBudget = Effect.fn(function* (
  user: UserId,
  {
    id,
    group,
    input,
    reference,
    current,
  }: Readonly<{
    id: BudgetId;
    group: string;
    input: CreateBudgetInput;
    reference: CategoryReference;
    current: number;
  }>
) {
  const sql = yield* SqliteClient;
  const { cap, month } = input;

  yield* retainLocalCategory(reference);
  yield* freezeMonth(user, month);

  const inserted =
    yield* sql`INSERT INTO budgets(id,user_id,category_id,category_revision,currency,cap,created_at_ms,updated_at_ms,group_name,starts_month)
      SELECT ${id},${user},${input.categoryId},${reference.revision},${cap.currency},${encodeMoneyAmount(cap.amount)},${current},${current},${group},${month}
      WHERE NOT EXISTS (SELECT 1 FROM budgets WHERE user_id=${user} LIMIT 1 OFFSET ${maximumBudgets - 1}) RETURNING id`;

  if (inserted.length !== 1) return yield* invalidBudget();
  yield* joinGroup(user, { id, group, currency: cap.currency, month, from: "" });
  yield* saveCap(user, { id, month, cap });
});

export const prepareBudgetCreation = Effect.fn(function* (
  input: CreateBudgetInput,
  user: UserId,
  current: number
) {
  const sql = yield* SqliteClient;
  const id = input.id ?? BudgetId.make(newId());
  const { month, groupName: group = defaultBudgetGroup(input.categoryId) } = input;
  const reference = yield* budgetCategory(user, input.categoryId);

  return prepareLocalWrite({
    targets: ["budget:" + id],
    premises: ["budget-group:" + group],
    commit: Effect.gen(function* () {
      if (Option.isNone(yield* findBudget(user, month, id))) {
        yield* insertBudget(user, { id, group, input, reference, current });
      }

      return yield* settleBudget(user, {
        id,
        month,
        current,
        status: createdStatus,
        changed: "categoryId",
      });
    }).pipe(sql.withTransaction),
  });
});

type BudgetChange = Readonly<{
  budget: Budget;
  input: UpdateBudgetInput;
  current: number;
}>;

const changeBudget = Effect.fn(function* (user: UserId, { budget, input, current }: BudgetChange) {
  const sql = yield* SqliteClient;
  const { id, cap } = budget;
  const { month, groupName: group = budget.groupName, categoryId = budget.categoryId } = input;

  if (categoryId !== budget.categoryId) {
    const { revision } = yield* retainLocalCategory(yield* budgetCategory(user, categoryId));

    yield* sql`UPDATE budgets SET category_id=${categoryId},category_revision=${revision} WHERE user_id=${user} AND id=${id}`;
  }

  if (group !== budget.groupName) {
    yield* joinGroup(user, { id, group, currency: cap.currency, month, from: month });
  }

  yield* sql`INSERT INTO budget_month_plan_records(kind,user_id,budget_id,month,cap)
    SELECT 'cap',p.user_id,p.budget_id,${month},p.cap FROM budget_month_plan_records p JOIN budgets b ON b.user_id=p.user_id AND b.id=p.budget_id
    WHERE p.kind='cap' AND p.user_id=${user} AND b.id=${id} AND b.starts_month>${month} ORDER BY p.month LIMIT 1`;
  yield* sql`UPDATE budgets SET group_name=${group},updated_at_ms=${current},
    starts_month=CASE WHEN starts_month>${month} THEN ${month} ELSE starts_month END WHERE user_id=${user} AND id=${id}`;

  if (input.cap !== undefined) yield* saveCap(user, { id, month, cap: input.cap });
});

const changeCurrency = Effect.fn(function* (
  user: UserId,
  {
    budget,
    group,
    currency,
    month,
  }: Readonly<{
    budget: Budget;
    group: string;
    currency: Currency;
    month: string;
  }>
) {
  const { id, cap } = budget;

  const sql = yield* SqliteClient;
  const own = sql`kind='currency' AND user_id=${user} AND budget_id=${id}`;

  yield* sql`DELETE FROM budget_month_plan_records WHERE ${own} AND month>=${month}
    AND month<COALESCE((SELECT MIN(month) FROM budget_month_plan_records WHERE ${own} AND month>${month} AND currency<>${cap.currency}),${pastMonths})`;
  yield* sql`INSERT INTO budget_month_plan_records(kind,user_id,budget_id,month,currency) VALUES('currency',${user},${id},${month},${currency})`;
  yield* followCurrency(user, { who: sql`b.group_name=${group}`, like: id, month });
});

const changeGroup = Effect.fn(function* (
  user: UserId,
  {
    budget,
    month,
    group,
    current,
  }: Readonly<{
    budget: Budget;
    month: string;
    group: BudgetGroupChange;
    current: number;
  }>
) {
  const sql = yield* SqliteClient;
  const { from, name, currency = budget.cap.currency } = group;
  const { groupName } = budget;

  if (groupName !== from) return yield* invalidBudget();

  if (from !== name) {
    const taken =
      yield* sql`SELECT 1 FROM budgets WHERE user_id=${user} AND group_name=${name} LIMIT 1`;

    if (taken.length > 0) return yield* invalidBudget();
  }

  yield* sql`UPDATE budgets SET group_name=${name},updated_at_ms=${current} WHERE user_id=${user} AND group_name=${from}`;

  if (currency !== budget.cap.currency) {
    yield* changeCurrency(user, { budget, group: name, currency, month });
  }
});

const categoryLabel = (id: string): string =>
  Option.getOrElse(formatWhatsAppCategory(id), () => id);

type BudgetReview = Readonly<{
  user: UserId;
  budget: Budget;
  action: "Cambiar" | "Eliminar";
  proposed: Option.Option<UpdateBudgetInput>;
}>;

const budgetChangeText = (
  budget: Budget,
  input: UpdateBudgetInput,
  members: ReadonlyArray<string>
): string => {
  const { month, categoryId = budget.categoryId, cap = budget.cap, group } = input;
  const name = group === undefined ? input.groupName : group.name;

  return ` Nuevo presupuesto: ${categoryLabel(categoryId)}, de ${formatWhatsAppMoney(cap)} para ${formatWhatsAppMonth(month)}${name === undefined ? "" : `, grupo «${name}»`}${members.length === 0 ? "" : `. El grupo incluye ${members.map(categoryLabel).join(", ")}`}${group?.currency === undefined ? "" : `. La moneda del grupo será ${group.currency}; se conservan los importes sin conversión`}`;
};

const budgetReview = Effect.fn(function* ({ user, budget, action, proposed }: BudgetReview) {
  const sql = yield* SqliteClient;
  const isWhole = Option.exists(proposed, ({ group }) => group !== undefined);

  const group = isWhole
    ? yield* sql`SELECT id,category_id,updated_at_ms FROM budgets WHERE user_id=${user} AND group_name=${budget.groupName} ORDER BY id`.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Array(
              Schema.Struct({ id: BudgetId, category_id: Schema.String, updated_at_ms: Schema.Int })
            )
          )
        )
      )
    : [];

  const members = Arr.dedupe(group.map(({ category_id }) => category_id));

  const revision = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    budget: yield* Schema.encodeEffect(Schema.toCodecJson(Budget))(budget),
    group,
  });

  return {
    revision,
    effect: `${action} ${members.length === 0 ? "el presupuesto" : "el grupo de " + members.length + " categorías y el presupuesto"} ${budget.id}, categoría ${categoryLabel(budget.categoryId)}, límite actual ${formatWhatsAppMoney(budget.cap)}.${Option.match(proposed, { onNone: () => "", onSome: (input) => budgetChangeText(budget, input, members) })}`,
  };
});

const changeTargets = Effect.fn(function* (
  user: UserId,
  { budget, input: { groupName, group } }: Pick<BudgetChange, "budget" | "input">
) {
  if (group === undefined) {
    return {
      targets: ["budget:" + budget.id],
      premises: groupName === undefined ? [] : ["budget-group:" + groupName],
    };
  }

  const sql = yield* SqliteClient;

  const members =
    yield* sql`SELECT id FROM budgets WHERE user_id=${user} AND group_name=${budget.groupName}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: BudgetId }))))
    );

  return {
    targets: [
      ...members.map(({ id }) => "budget:" + id),
      ...Arr.dedupe([group.from, group.name]).map((name) => "budget-group:" + name),
    ],
    premises: [],
  };
});

const changedField = ({ group, categoryId, groupName }: UpdateBudgetInput): RepeatedField => {
  if (group !== undefined) return "group.currency";

  if (categoryId !== undefined) return "categoryId";

  return groupName === undefined ? "month" : "groupName";
};

export const prepareBudgetChange = Effect.fn(function* (
  { id, input }: Readonly<{ id: BudgetId; input: UpdateBudgetInput }>,
  user: UserId,
  current: number
) {
  const sql = yield* SqliteClient;
  const { month, group } = input;

  const existing = findBudget(user, month, id).pipe(
    Effect.flatMap(Effect.fromOption),
    Effect.catchTag("NoSuchElementError", () => Effect.fail(missingBudget())),
    Effect.filterOrFail(
      ({ cap }) => input.cap === undefined || input.cap.currency === cap.currency,
      invalidBudget
    )
  );

  const budget = yield* existing;

  if (input.categoryId !== undefined) yield* budgetCategory(user, input.categoryId);

  return prepareLocalWrite({
    ...(yield* changeTargets(user, { budget, input })),
    review: budgetReview({ user, budget, action: "Cambiar", proposed: Option.some(input) }),
    commit: Effect.gen(function* () {
      const budget = yield* existing;
      yield* freezeMonth(user, month);

      yield* group === undefined
        ? changeBudget(user, { budget, input, current })
        : changeGroup(user, { budget, month, group, current });

      return yield* settleBudget(user, {
        id,
        month,
        current,
        status: updatedStatus,
        changed: changedField(input),
      });
    }).pipe(sql.withTransaction),
  });
});

export const createLocalBudget = Effect.fn(function* (
  input: CreateBudgetInput,
  user: UserId,
  current: number
) {
  return yield* prepareBudgetCreation(input, user, current).pipe(Effect.flatMap(commitLocalPlan));
});

export const changeLocalBudget = Effect.fn(function* (
  change: Parameters<typeof prepareBudgetChange>[0],
  user: UserId,
  current: number
) {
  return yield* prepareBudgetChange(change, user, current).pipe(Effect.flatMap(commitLocalPlan));
});

export const prepareLocalBudgetDeletion = Effect.fn(function* (
  id: BudgetId,
  user: UserId,
  current: number
) {
  const sql = yield* SqliteClient;
  const found = yield* findBudget(user, yield* currentUserMonth(user, current), id);

  if (Option.isNone(found)) return yield* missingBudget();
  const budget = found.value;

  const plan = prepareLocalWrite({
    targets: ["budget:" + id],
    review: budgetReview({ user, budget, action: "Eliminar", proposed: Option.none() }),
    commit: Effect.gen(function* () {
      const removed =
        yield* sql`DELETE FROM budgets WHERE id=${id} AND user_id=${user} RETURNING id`;

      return removed.length === 1 ? budgetSuccess(id) : yield* budgetUnavailable();
    }),
  });

  return { ...plan, removedTarget: Option.some("budget:" + id) };
});

export const deleteLocalBudget = Effect.fnUntraced(function* (
  id: BudgetId,
  user: UserId,
  current: number
) {
  return yield* prepareLocalBudgetDeletion(id, user, current).pipe(Effect.flatMap(commitLocalPlan));
});
