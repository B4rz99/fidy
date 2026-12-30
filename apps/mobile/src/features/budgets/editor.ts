import {
  BudgetGroupName,
  type CategoryId,
  type Currency,
  categoryIds,
  defaultBudgetGroup,
} from "@fidy/server/client";
import { encodeMoneyAmount } from "@fidy/server/money";
import { Array as Arr, Equal, Option } from "effect";
import { amountText, draftMoney, groupAmount } from "@/features/quick-record/contract";
import {
  type BudgetChanges,
  type BudgetEditor,
  type BudgetGroupDraft,
  type BudgetGroupKey,
  type BudgetKey,
  type MonthPlan,
  type NewBudgetFrom,
  SavedBudget,
} from "./contract";
import { isBudget, isCap, namedAs } from "./plan";

const usualCurrency: Currency = "COP";

type InMonth = Readonly<{ month: string; plan: MonthPlan }>;

export const groupsOf = ({ budgets, later }: MonthPlan): ReadonlyArray<BudgetGroupKey> =>
  [...budgets, ...later].map(({ group, cap }) => ({ name: group, currency: cap.currency }));

const isPlanned = ({ budgets, later }: MonthPlan, budget: BudgetKey): boolean =>
  [...budgets, ...later].some(isBudget(budget));

export const isCategoryOffered =
  ({ budgets, later }: MonthPlan) =>
  (category: CategoryId): boolean =>
    category !== categoryIds.ingresos &&
    ![...budgets, ...later].some((each) => each.category === category);

export const isCurrencyOffered =
  ({ editor, plan }: Readonly<{ editor: BudgetEditor; plan: MonthPlan }>) =>
  (currency: Currency): boolean =>
    Option.isSome(editor.original)
      ? currency === editor.currency
      : !Option.exists(editor.category, (category) => isPlanned(plan, { category, currency }));

export type GroupBeingDrafted = Readonly<{
  editor: Option.Option<BudgetEditor>;
  group: Option.Option<BudgetGroupKey>;
  plan: MonthPlan;
}>;

export const isGroupCurrencyOffered =
  ({ editor, group, plan }: GroupBeingDrafted) =>
  (currency: Currency): boolean => {
    if (Option.isSome(editor)) return isCurrencyOffered({ editor: editor.value, plan })(currency);

    return Option.exists(group, (own) =>
      namedAs({ plan, name: own.name }).every(
        ({ category, cap }) =>
          cap.currency === currency ||
          (!isPlanned(plan, { category, currency }) && isCap({ ...cap, currency }))
      )
    );
  };

type DraftedGroup = GroupBeingDrafted & Readonly<{ draft: BudgetGroupDraft }>;

export const groupNameUsedIn = ({
  draft: { name, currency },
  editor,
  group,
  plan,
}: DraftedGroup): Option.Option<Currency> => {
  const own = Option.isSome(editor) ? Option.none() : group;

  const others = groupsOf(plan).filter(
    (each) => each.name === name.trim() && !Option.exists(own, (group) => group.name === each.name)
  );

  const joins = Option.isSome(editor) && others.some((each) => each.currency === currency);

  return joins ? Option.none() : Option.map(Arr.head(others), (each) => each.currency);
};

export const draftedGroup = (drafted: DraftedGroup): Option.Option<BudgetGroupKey> => {
  const { name, currency } = drafted.draft;

  return BudgetGroupName.makeOption(name.trim()).pipe(
    Option.filter(() => isGroupCurrencyOffered(drafted)(currency)),
    Option.filter(() => Option.isNone(groupNameUsedIn(drafted))),
    Option.map((chosen) => ({ name: chosen, currency }))
  );
};

const usualGroup = (
  plan: MonthPlan,
  category: CategoryId,
  currency: Option.Option<Currency>
): Option.Option<BudgetGroupKey> => {
  const name = defaultBudgetGroup(category);
  const known = groupsOf(plan).filter((group) => group.name === name);

  const wanted = Option.getOrElse(currency, () => known[0]?.currency ?? usualCurrency);

  return Option.liftPredicate(
    { name, currency: wanted },
    () => known.length === 0 || known.some((group) => group.currency === wanted)
  );
};

export const openedEditor = ({
  month,
  plan,
  budget,
}: InMonth & Readonly<{ budget: BudgetKey }>): Option.Option<BudgetEditor> =>
  Option.fromUndefinedOr(plan.budgets.find(isBudget(budget))).pipe(
    Option.map(({ id, category, group, cap }) => {
      const draft = {
        amount: cap.amount.pipe(encodeMoneyAmount, amountText),
        group: Option.some({ name: group, currency: cap.currency }),
      };

      return {
        ...draft,
        id,
        month,
        currency: cap.currency,
        category: Option.some(category),
        groupChosen: true,
        original: Option.some(draft),
      };
    })
  );

export const newEditor = ({
  id,
  month,
  plan,
  category: wanted,
  group,
}: InMonth & NewBudgetFrom & Pick<BudgetEditor, "id">): BudgetEditor => {
  const category = Option.filter(
    wanted,
    (key) => key.category !== categoryIds.ingresos && !isPlanned(plan, key)
  );

  return {
    id,
    month,
    currency: Option.orElse(group, () => category).pipe(
      Option.match({ onNone: () => usualCurrency, onSome: ({ currency }) => currency })
    ),
    category: Option.map(category, (key) => key.category),
    amount: "",
    group: Option.orElse(group, () =>
      Option.flatMap(category, (key) => usualGroup(plan, key.category, Option.some(key.currency)))
    ),
    groupChosen: Option.isSome(group),
    original: Option.none(),
  };
};

const withCategory = (
  editor: BudgetEditor,
  category: CategoryId,
  plan: MonthPlan
): BudgetEditor => {
  if (Option.isSome(editor.original) || !isCategoryOffered(plan)(category)) return editor;

  const chosen = { ...editor, category: Option.some(category) };

  if (editor.groupChosen) return chosen;

  const group = usualGroup(plan, category, Option.none());

  return {
    ...chosen,
    group,
    currency: Option.match(group, {
      onNone: () => editor.currency,
      onSome: ({ currency }) => currency,
    }),
  };
};

const withGroup = (editor: BudgetEditor, group: BudgetGroupKey, plan: MonthPlan): BudgetEditor =>
  Option.match(
    draftedGroup({ draft: group, editor: Option.some(editor), group: Option.none(), plan }),
    {
      onNone: () => editor,
      onSome: (chosen) => ({
        ...editor,
        group: Option.some(chosen),
        currency: chosen.currency,
        groupChosen: true,
      }),
    }
  );

export const editedWith = ({
  editor,
  changes: { amount, category, group },
  plan,
}: Readonly<{ editor: BudgetEditor; changes: BudgetChanges; plan: MonthPlan }>): BudgetEditor => {
  const categorized = category === undefined ? editor : withCategory(editor, category, plan);
  const grouped = group === undefined ? categorized : withGroup(categorized, group, plan);

  return {
    ...grouped,
    amount: groupAmount({ amount: amount ?? editor.amount, currency: grouped.currency }),
  };
};

type Fact = SavedBudget["changed"][number];

const facts: ReadonlyArray<Fact> = ["cap", "groupName"];

const isFactChanged = ({ original, amount, group }: BudgetEditor, fact: Fact): boolean =>
  Option.match(original, {
    onNone: () => true,
    onSome: (before) =>
      fact === "cap" ? before.amount !== amount : !Equal.equals(before.group, group),
  });

export const savedFrom = (editor: BudgetEditor): Option.Option<SavedBudget> => {
  const { id, month, category, currency, amount, group, original } = editor;
  const changed = facts.filter((fact) => isFactChanged(editor, fact));

  return Option.all({ category, group, cap: draftMoney({ amount, currency }) }).pipe(
    Option.filter(() => changed.length > 0),
    Option.map((entered) =>
      SavedBudget.make({
        ...entered,
        id,
        month,
        group: entered.group.name,
        created: Option.isNone(original),
        changed,
      })
    )
  );
};
