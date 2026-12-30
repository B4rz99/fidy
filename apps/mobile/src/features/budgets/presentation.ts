import { type Budget, type Category, Currency } from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import { Array as Arr, BigDecimal, Equal, Option, Order, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import { monthLabel } from "@/features/quick-record/contract";
import type { SignedInUser } from "@/session/contract";
import { sessionAtom } from "@/session/owner";
import { categoryTone } from "@/ui/category-tone";
import type {
  BudgetEditor,
  BudgetEditorView,
  BudgetGroupDraft,
  BudgetGroupDraftView,
  BudgetGroupKey,
  BudgetRow,
  BudgetView,
  Figure,
  GroupView,
  MonthPlan,
} from "./contract";
import {
  type GroupBeingDrafted,
  draftedGroup,
  groupNameUsedIn,
  groupsOf,
  isCategoryOffered,
  isCurrencyOffered,
  isGroupCurrencyOffered,
  savedFrom,
} from "./editor";
import { isBudget, isInGroup } from "./plan";
import { budgetEditingAtom, shownBudgetsAtom, shownGroupAtom } from "./state";

type Locale = SignedInUser["locale"];

type Money = Budget["cap"];

type Amounts = Readonly<{ cap: Money["amount"]; spent: Money["amount"]; currency: Currency }>;

const hundred = BigDecimal.make(100n, 0);

const nearRate = 80;

const percentOf = (part: Money["amount"], whole: Money["amount"]): BigDecimal.BigDecimal =>
  part.pipe(BigDecimal.multiply(hundred), BigDecimal.divideUnsafe(whole));

const figureOf = ({ cap, spent, currency }: Amounts, locale: Locale): Figure => {
  const left = BigDecimal.subtract(cap, spent);
  const isOver = BigDecimal.isNegative(left);
  const percent = percentOf(spent, cap);

  const rate = BigDecimal.toNumberUnsafe(
    isOver ? BigDecimal.ceil(percent) : BigDecimal.floor(percent)
  );

  const shown = (amount: Money["amount"]): string =>
    formatMoneyWithCode({ money: { amount, currency }, locale });

  const withinStanding = rate >= nearRate ? "near" : "within";

  return {
    left: left.pipe(BigDecimal.abs, shown),
    spent: `${shown(spent)} de ${shown(cap).replace(`${currency} `, "")}`,
    rate,
    standing: isOver ? "over" : withinStanding,
  };
};

export const balanceWord = ({ standing }: Pick<Figure, "standing">): string =>
  standing === "over" ? "excedido" : "disponible";

export const figureLabel = ({ name, figure }: Readonly<{ name: string; figure: Figure }>): string =>
  [name, `${figure.left} ${balanceWord(figure)}`, figure.spent, `${figure.rate} % gastado`].join(
    ", "
  );

const sumOf = (amounts: ReadonlyArray<Money>, currency: Currency): Money["amount"] =>
  BigDecimal.sumAll(
    amounts.flatMap((money) => (money.currency === currency ? [money.amount] : []))
  );

const totalsOf = ({ budgets, expenses }: MonthPlan, locale: Locale): BudgetView["totals"] =>
  Arr.sort(Arr.dedupe(budgets.map(({ cap }) => cap.currency)), Order.String).map((currency) => ({
    currency,
    figure: figureOf(
      {
        currency,
        cap: sumOf(
          budgets.map(({ cap }) => cap),
          currency
        ),
        spent: sumOf(expenses, currency),
      },
      locale
    ),
  }));

const groupKeyOf = ({ group, cap }: MonthPlan["budgets"][number]): BudgetGroupKey => ({
  name: group,
  currency: cap.currency,
});

type Presented = Readonly<{
  plan: MonthPlan;
  known: ReadonlyMap<Category["id"], Category>;
  locale: Locale;
}>;

const groupView = (
  { name, currency }: BudgetGroupKey,
  { plan, known, locale }: Presented
): GroupView => {
  const isMember = isInGroup({ name, currency });
  const budgets = plan.budgets.filter(isMember);
  const cap = BigDecimal.sumAll(budgets.map((each) => each.cap.amount));
  const spent = BigDecimal.sumAll(budgets.map((each) => each.spent.amount));
  const whole = BigDecimal.max(cap, spent);

  return {
    name,
    currency,
    figure: figureOf({ cap, spent, currency }, locale),
    budgets: budgets.flatMap((each) =>
      Option.fromUndefinedOr(known.get(each.category)).pipe(
        Option.map((category): BudgetRow => ({
          category,
          tone: categoryTone(category.id),
          currency,
          spent: formatMoneyWithCode({ money: each.spent, locale }),
          figure: figureOf({ cap: each.cap.amount, spent: each.spent.amount, currency }, locale),
          share: BigDecimal.toNumberUnsafe(percentOf(each.spent.amount, whole)),
        })),
        Option.toArray
      )
    ),
    count: budgets.length + plan.later.filter(isMember).length,
  };
};

const presentPlan = ({
  month,
  plan,
  categories,
  opened,
  locale,
}: Readonly<{
  month: string;
  plan: MonthPlan;
  categories: ReadonlyArray<Category>;
  opened: Option.Option<BudgetGroupKey>;
  locale: Locale;
}>): BudgetView => {
  const known = new Map(categories.map((category) => [category.id, category]));
  const keys = Arr.dedupeWith(plan.budgets.map(groupKeyOf), Equal.equals);

  const groups = keys.map((key) => groupView(key, { plan, known, locale }));

  return {
    month: monthLabel(`${month}-01`),
    totals: totalsOf(plan, locale),
    groups,
    unplanned: plan.unplanned.flatMap(({ category, spent }) =>
      Option.fromUndefinedOr(known.get(category)).pipe(
        Option.map((found) => ({
          category: found,
          currency: spent.currency,
          spent: formatMoneyWithCode({ money: spent, locale }),
        })),
        Option.toArray
      )
    ),
    opened: Option.flatMap(opened, ({ name, currency }) =>
      Arr.findFirst(groups, (group) => group.name === name && group.currency === currency)
    ),
    hasLater: plan.later.length > 0,
  };
};

export const budgetViewAtom = Atom.make((get): Option.Option<BudgetView> => {
  const state = get(shownBudgetsAtom);
  const session = get(sessionAtom);

  if (!Predicate.isTagged(state, "Ready") || !Predicate.isTagged(session, "SignedIn")) {
    return Option.none();
  }

  const { month, plan, categories } = state;
  const { locale } = session.user;

  return Option.some(presentPlan({ month, plan, categories, opened: get(shownGroupAtom), locale }));
});

const presentEditor = ({
  editor,
  plan,
  categories,
  locale,
}: Readonly<{
  editor: BudgetEditor;
  plan: MonthPlan;
  categories: ReadonlyArray<Category>;
  locale: Locale;
}>): BudgetEditorView => {
  const { month, category, currency, group } = editor;
  const isOffered = isCurrencyOffered({ editor, plan });

  const groups = [...groupsOf(plan), ...Option.toArray(group)].filter((each) =>
    isOffered(each.currency)
  );

  return {
    month: monthLabel(`${month}-01`),
    categories: categories.filter(({ id }) => isCategoryOffered(plan)(id)),
    groups: Arr.dedupeWith(groups, Equal.equals),
    spent: category.pipe(
      Option.flatMap((each) => Arr.findFirst(plan.budgets, isBudget({ category: each, currency }))),
      Option.map(({ spent }) => formatMoneyWithCode({ money: spent, locale }))
    ),
    canSave: Option.isSome(savedFrom(editor)),
  };
};

export const budgetEditorViewAtom = Atom.make((get): Option.Option<BudgetEditorView> => {
  const state = get(shownBudgetsAtom);
  const session = get(sessionAtom);

  if (!Predicate.isTagged(state, "Ready") || !Predicate.isTagged(session, "SignedIn")) {
    return Option.none();
  }

  const { plan, categories } = state;
  const { locale } = session.user;

  return Option.map(get(budgetEditingAtom).editor, (editor) =>
    presentEditor({ editor, plan, categories, locale })
  );
});

const currencyChange = ({
  month,
  plan,
  group,
  currency,
  locale,
}: Readonly<{ month: string; plan: MonthPlan; group: BudgetGroupKey; locale: Locale }> &
  Pick<BudgetGroupDraft, "currency">): string => {
  const caps = plan.budgets.filter(isInGroup(group)).map(({ cap }) => cap.amount);
  const amount = BigDecimal.sumAll(caps);

  const [before, after] = [group.currency, currency].map((each) =>
    formatMoneyWithCode({ money: { amount, currency: each }, locale }).replace(" ", "\u00a0")
  );

  const since = monthLabel(`${month}-01`).toLowerCase();

  return `Los montos no se convierten: ${before} pasa a ser ${after}. El cambio vale desde ${since}.`;
};

export const budgetGroupDraftViewAtom = Atom.make((get): Option.Option<BudgetGroupDraftView> => {
  const state = get(shownBudgetsAtom);
  const session = get(sessionAtom);
  const { editor, groupDraft } = get(budgetEditingAtom);

  if (!Predicate.isTagged(state, "Ready") || !Predicate.isTagged(session, "SignedIn")) {
    return Option.none();
  }

  const { month, plan } = state;
  const { locale } = session.user;
  const drafted: GroupBeingDrafted = { editor, group: get(shownGroupAtom), plan };
  const isOffered = isGroupCurrencyOffered(drafted);

  return Option.map(groupDraft, (draft) => ({
    ...draft,
    unavailable: Currency.literals.filter((currency) => !isOffered(currency)),
    usedIn: groupNameUsedIn({ ...drafted, draft }),
    canSave: Option.isSome(draftedGroup({ ...drafted, draft })),
    change: Option.match(drafted.group, {
      onNone: () => "",
      onSome: (group) => currencyChange({ month, plan, group, currency: draft.currency, locale }),
    }),
  }));
});
