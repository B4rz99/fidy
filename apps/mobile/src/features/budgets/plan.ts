import { Budget, type CanonicalSuccess } from "@fidy/server/client";
import { BigDecimal, Equal, Match, Option, Predicate, Schema } from "effect";
import type {
  BudgetEdit,
  BudgetGroupKey,
  BudgetKey,
  ChangedGroup,
  MonthPlan,
  PlannedBudget,
  RemovedBudgets,
  SavedBudget,
  SentBudgetEdit,
} from "./contract";

type Workspace = CanonicalSuccess<"budgets.getBudgetStatus">["data"];

const plannedOf = (budget: Budget): MonthPlan["later"][number] => ({
  id: budget.id,
  category: budget.categoryId,
  group: budget.groupName,
  cap: budget.cap,
});

export const planOf = (workspace: Workspace): MonthPlan => {
  const { budgets, statuses, unbudgetedExpenses, cashFlow } = workspace;
  const active = new Set(statuses.map(({ budget }) => budget.id));

  return {
    budgets: statuses.map(({ budget, spent }) => ({ ...plannedOf(budget), spent })),
    later: budgets.flatMap((budget) => (active.has(budget.id) ? [] : [plannedOf(budget)])),
    unplanned: unbudgetedExpenses.map(({ categoryId, spent }) => ({ category: categoryId, spent })),
    expenses: cashFlow.expenses,
  };
};

type Placed = Pick<PlannedBudget, "id" | "category" | "group" | "cap">;

export const isBudget =
  ({ category, currency }: BudgetKey) =>
  (budget: Pick<PlannedBudget, "category" | "cap">): boolean =>
    budget.category === category && budget.cap.currency === currency;

export const isInGroup =
  ({ name, currency }: BudgetGroupKey) =>
  ({ group, cap }: Pick<Placed, "group" | "cap">): boolean =>
    group === name && cap.currency === currency;

export const membersOf = ({
  plan: { budgets, later },
  group,
}: Readonly<{ plan: MonthPlan; group: BudgetGroupKey }>): MonthPlan["later"] =>
  [...budgets, ...later].filter(isInGroup(group));

export const namedAs = ({
  plan: { budgets, later },
  name,
}: Readonly<{ plan: MonthPlan; name: string }>): MonthPlan["later"] =>
  [...budgets, ...later].filter(({ group }) => group === name);

export const isCap = Schema.is(Budget.fields.cap);

export const isCurrencyChange = (edit: BudgetEdit): edit is ChangedGroup =>
  Predicate.isTagged(edit, "GroupChanged") && edit.group.currency !== edit.to.currency;

export const groupAfter = ({
  group,
  month,
  edit,
}: Readonly<{ group: BudgetGroupKey; month: string }> &
  Pick<SentBudgetEdit, "edit">): BudgetGroupKey =>
  Predicate.isTagged(edit, "GroupChanged") && edit.group.name === group.name
    ? {
        name: edit.to.name,
        currency: isCurrencyChange(edit) && month >= edit.month ? edit.to.currency : group.currency,
      }
    : group;

const nothing = BigDecimal.make(0n, 0);

type Spending = MonthPlan["unplanned"][number];

const isSpendingOn =
  ({ category, currency }: BudgetKey) =>
  (each: Spending): boolean =>
    each.category === category && each.spent.currency === currency;

const spentOn = ({ unplanned }: MonthPlan, key: BudgetKey): Spending["spent"] =>
  unplanned.find(isSpendingOn(key))?.spent ?? { amount: nothing, currency: key.currency };

const withSaved = (plan: MonthPlan, saved: SavedBudget): MonthPlan => {
  const { id, category, group, cap, changed } = saved;
  const key = { category, currency: cap.currency };
  const isTarget = (budget: Placed): boolean => budget.id === id;
  const isSpending = isSpendingOn(key);

  if (plan.budgets.some(isTarget)) {
    return {
      ...plan,
      budgets: plan.budgets.map((each) =>
        isTarget(each)
          ? {
              ...each,
              cap: changed.includes("cap") ? cap : each.cap,
              group: changed.includes("groupName") ? group : each.group,
            }
          : each
      ),
    };
  }

  return {
    ...plan,
    budgets: [...plan.budgets, { id, category, group, cap, spent: spentOn(plan, key) }],
    later: plan.later.filter((each) => !isTarget(each)),
    unplanned: plan.unplanned.filter((each) => !isSpending(each)),
  };
};

const withSavedIn = (plan: MonthPlan, month: string, saved: SavedBudget): MonthPlan => {
  if (saved.month === month) return withSaved(plan, saved);

  if (!saved.created) return plan;

  const { id, category, group } = saved;
  const peer = namedAs({ plan, name: group }).find((each) => each.id !== id);
  const { amount } = saved.cap;
  const currency = peer?.cap.currency ?? saved.cap.currency;

  const cap = {
    amount: isCap({ amount, currency }) ? amount : BigDecimal.ceil(amount, 0),
    currency,
  };

  if (saved.month < month) return withSaved(plan, { ...saved, cap });

  return plan.later.some((each) => each.id === id)
    ? plan
    : { ...plan, later: [...plan.later, { id, category, group, cap }] };
};

const freedFrom = (
  before: MonthPlan["budgets"],
  after: MonthPlan["budgets"]
): MonthPlan["unplanned"] =>
  before.flatMap(({ category, spent }) =>
    BigDecimal.isPositive(spent.amount) &&
    !after.some(isBudget({ category, currency: spent.currency }))
      ? [{ category, spent }]
      : []
  );

const withChangedGroup = (
  plan: MonthPlan,
  { month, edit }: Readonly<{ month: string; edit: ChangedGroup }>
): MonthPlan => {
  const placed = <Member extends Placed>(member: Member): Member => {
    const { name, currency } = groupAfter({
      group: { name: member.group, currency: member.cap.currency },
      month,
      edit,
    });

    return { ...member, group: name, cap: { ...member.cap, currency } };
  };

  const budgets = plan.budgets.map(placed).map((each) => {
    const { category, cap, spent } = each;

    return cap.currency === spent.currency
      ? each
      : { ...each, spent: spentOn(plan, { category, currency: cap.currency }) };
  });

  const isUnplanned = ({ category, spent }: Spending): boolean =>
    !budgets.some(isBudget({ category, currency: spent.currency }));

  return {
    ...plan,
    budgets,
    later: plan.later.map(placed),
    unplanned: [...plan.unplanned.filter(isUnplanned), ...freedFrom(plan.budgets, budgets)],
  };
};

const withRemoved = (plan: MonthPlan, { budgets }: RemovedBudgets): MonthPlan => {
  const isKept = ({ id }: Placed): boolean => !budgets.includes(id);

  const kept = plan.budgets.filter(isKept);

  return {
    ...plan,
    budgets: kept,
    later: plan.later.filter(isKept),
    unplanned: [...plan.unplanned, ...freedFrom(plan.budgets, kept)],
  };
};

export const withEdit = ({
  month,
  plan,
  edit,
}: Readonly<{ month: string; plan: MonthPlan; edit: BudgetEdit }>): MonthPlan =>
  Match.value(edit).pipe(
    Match.tagsExhaustive({
      Saved: (saved) => withSavedIn(plan, month, saved),
      GroupChanged: (changed) => withChangedGroup(plan, { month, edit: changed }),
      Removed: (removed) => withRemoved(plan, removed),
    })
  );
