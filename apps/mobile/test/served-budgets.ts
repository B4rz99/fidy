import {
  Budget,
  type CanonicalInput,
  type CanonicalSuccess,
  type CategoryId,
  type Currency,
  type User,
  defaultBudgetGroup,
} from "@fidy/server/client";
import { Array as Arr, BigDecimal, DateTime, Option, Order, Schema } from "effect";
import { type Ledger, totalsIn } from "./served-ledger";

type Plan = CanonicalSuccess<"budgets.getBudgetStatus">["data"];

type Status = Plan["statuses"][number];

type Written = CanonicalInput<"budgets.createBudget">["payload"];

type Cap = Readonly<{ month: string; amount: BigDecimal.BigDecimal }>;

export type ServedBudget = Readonly<{
  id: Budget["id"];
  categoryId: CategoryId;
  currency: Currency;
  currencies: ReadonlyArray<Readonly<{ month: string; currency: Currency }>>;
  group: string;
  starts: string;
  caps: ReadonlyArray<Cap>;
}>;

const uuidSuffixLength = 12;

const firstCreatedIndex = 1000;

const firstMonth = "2000-01";

const endOfTime = "9999-12";

export const budgetIdOf = (index: number): Budget["id"] =>
  Budget.fields.id.make(`50000001-0000-4000-8000-${String(index).padStart(uuidSuffixLength, "0")}`);

export const plannedBudget = ({
  index,
  category,
  amount,
  currency = "COP",
  group = defaultBudgetGroup(category),
}: Readonly<{ index: number; category: CategoryId; amount: string }> &
  Partial<Readonly<{ currency: Currency; group: string }>>): ServedBudget => ({
  id: budgetIdOf(index),
  categoryId: category,
  currency,
  currencies: [],
  group,
  starts: firstMonth,
  caps: [{ month: firstMonth, amount: BigDecimal.fromStringUnsafe(amount) }],
});

const latestFirst = Order.mapInput(
  Order.flip(Order.String),
  ({ month }: Pick<Cap, "month">) => month
);

const currencyIn = ({ currency, currencies }: ServedBudget, month: string): Currency =>
  currencies.filter((each) => each.month <= month).toSorted(latestFirst)[0]?.currency ?? currency;

const capIn = ({ starts, caps }: ServedBudget, month: string): BigDecimal.BigDecimal =>
  Arr.head(
    caps.filter((cap) => cap.month <= month || cap.month <= starts).toSorted(latestFirst)
  ).pipe(Option.getOrThrow).amount;

const written = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const isMoney = Schema.is(Budget.fields.cap);

const budgetIn = (budget: ServedBudget, month: string): Budget => {
  const amount = capIn(budget, month);
  const currency = currencyIn(budget, month);

  return {
    id: budget.id,
    categoryId: budget.categoryId,
    cap: { amount: isMoney({ amount, currency }) ? amount : BigDecimal.ceil(amount, 0), currency },
    createdAt: written,
    updatedAt: written,
    groupName: budget.group,
  };
};

const statusOf = (
  budget: Budget,
  amount: BigDecimal.BigDecimal,
  period: Plan["period"]
): Status => {
  const { currency } = budget.cap;
  const common = { budget, period, spent: { amount, currency } };
  const left = BigDecimal.subtract(budget.cap.amount, amount);

  if (BigDecimal.isZero(left)) return { ...common, type: "reached" };

  return BigDecimal.isNegative(left)
    ? { ...common, type: "over", overBy: { amount: BigDecimal.abs(left), currency } }
    : { ...common, type: "under", remaining: { amount: left, currency } };
};

const periodOf = (month: string, timeZone: User["timeZone"]): Plan["period"] => {
  const from = DateTime.makeZonedUnsafe(`${month}-01T00:00:00`, {
    timeZone,
    adjustForTimeZone: true,
  });

  return {
    from: DateTime.toUtc(from),
    to: from.pipe(DateTime.add({ months: 1 }), DateTime.toUtc),
    timeZone,
  };
};

const nothing = BigDecimal.make(0n, 0);

export const readPlan = ({
  budgets,
  ledger,
  month,
  timeZone,
}: Readonly<{
  budgets: ReadonlyArray<ServedBudget>;
  ledger: Ledger;
  month: string;
  timeZone: User["timeZone"];
}>): Plan => {
  const period = periodOf(month, timeZone);

  const totals = totalsIn({
    ledger,
    period: { requested: "this-month", timeZone, from: period.from, toExclusive: period.to },
  });

  const expenses = totals.flatMap(({ outflow }) => outflow.categories);
  const active = budgets.filter(({ starts }) => starts <= month);

  const isPlanned = ({ categoryId, sum }: (typeof expenses)[number]): boolean =>
    active.some(
      (each) => each.categoryId === categoryId && currencyIn(each, month) === sum.currency
    );

  return {
    period,
    initialized: false,
    budgets: budgets.map((each) => budgetIn(each, month)),
    statuses: active.map((each) => {
      const spent = expenses.find(
        ({ categoryId, sum }) =>
          categoryId === each.categoryId && sum.currency === currencyIn(each, month)
      );

      return statusOf(budgetIn(each, month), spent?.sum.amount ?? nothing, period);
    }),
    unbudgetedExpenses: expenses
      .filter((each) => !isPlanned(each))
      .map(({ categoryId, sum }) => ({ categoryId, spent: sum })),
    cashFlow: {
      income: totals.map(({ inflow }) => inflow.sum),
      expenses: totals.map(({ outflow }) => outflow.sum),
    },
  };
};

type Budgets = ReadonlyArray<ServedBudget>;

type Saved = Readonly<{ budgets: Budgets; saved: Budget }>;

const withCap = (budget: ServedBudget, { month, amount }: Cap): ServedBudget => ({
  ...budget,
  caps: [...budget.caps.filter((each) => each.month !== month), { month, amount }],
});

const following = (budget: ServedBudget, like: ServedBudget, from: string): ServedBudget => ({
  ...budget,
  currencies: [
    ...budget.currencies.filter(({ month }) => month < from),
    { month: from, currency: currencyIn(like, from) },
    ...like.currencies.filter(({ month }) => month > from),
  ],
});

const joined = (
  { budgets, budget, month }: Readonly<{ budgets: Budgets; budget: ServedBudget; month: string }>,
  from: string
): Option.Option<ServedBudget> => {
  const peers = budgets.filter(({ id, group }) => id !== budget.id && group === budget.group);
  const wanted = currencyIn(budget, month);

  return peers.length === 0
    ? Option.some(budget)
    : Arr.findFirst(peers, (peer) => currencyIn(peer, month) === wanted).pipe(
        Option.map((peer) => following(budget, peer, from))
      );
};

const areRepeated = (one: ServedBudget, other: ServedBudget): boolean => {
  const start = one.starts > other.starts ? one.starts : other.starts;
  const changes = [...one.currencies, ...other.currencies].map(({ month }) => month);

  return (
    one.id < other.id &&
    one.categoryId === other.categoryId &&
    [start, ...changes.filter((month) => month > start)].some(
      (month) => currencyIn(one, month) === currencyIn(other, month)
    )
  );
};

const isPrecise = (budget: ServedBudget): boolean =>
  [...budget.caps, ...budget.currencies]
    .filter(({ month }) => month >= budget.starts)
    .every(({ month }) =>
      isMoney({ amount: capIn(budget, month), currency: currencyIn(budget, month) })
    );

const savedAs = (
  budgets: Budgets,
  { id, month }: Pick<Budget, "id"> & Readonly<{ month: string }>
): Option.Option<Saved> =>
  Arr.findFirst(budgets, (each) => each.id === id).pipe(
    Option.filter(() => !budgets.some((one) => budgets.some((other) => areRepeated(one, other)))),
    Option.filter(() => budgets.every(isPrecise)),
    Option.map((saved) => ({ budgets, saved: budgetIn(saved, month) }))
  );

type Write<Payload> = Readonly<{ budgets: Budgets; payload: Payload }>;

export const createdBudget = ({ budgets, payload }: Write<Written>): Option.Option<Saved> => {
  const { categoryId, cap, month, id = budgetIdOf(firstCreatedIndex + budgets.length) } = payload;

  if (budgets.some((each) => each.id === id)) return savedAs(budgets, { id, month });

  const budget: ServedBudget = {
    id,
    categoryId,
    currency: cap.currency,
    currencies: [],
    group: payload.groupName ?? defaultBudgetGroup(categoryId),
    starts: month,
    caps: [{ month, amount: cap.amount }],
  };

  return joined({ budgets, budget, month }, "").pipe(
    Option.flatMap((created) => savedAs([...budgets, created], { id, month }))
  );
};

type Update = CanonicalInput<"budgets.updateBudget">["payload"];

const withCurrency = (
  budget: ServedBudget,
  { month, currency }: Readonly<{ month: string; currency: Currency }>
): ServedBudget => {
  const before = currencyIn(budget, month);

  const next = budget.currencies
    .filter((change) => change.month > month && change.currency !== before)
    .reduce((first, change) => (change.month < first ? change.month : first), endOfTime);

  return {
    ...budget,
    currencies: [
      ...budget.currencies.filter((change) => change.month < month || change.month >= next),
      { month, currency },
    ],
  };
};

const renamed = (budgets: Budgets, from: string, name: string): Budgets =>
  budgets.map((each) => (each.group === from ? { ...each, group: name } : each));

const withGroup = (
  { budgets, own }: Readonly<{ budgets: Budgets; own: ServedBudget }>,
  { from, name }: Readonly<{ from: string; name: string }>
): Option.Option<Budgets> => {
  const isTaken = from !== name && budgets.some(({ group }) => group === name);

  return Option.liftPredicate(renamed(budgets, from, name), () => own.group === from && !isTaken);
};

const inCurrency = (
  budgets: Budgets,
  own: ServedBudget,
  change: Readonly<{ month: string; currency: Currency }>
): Budgets => {
  const { month, currency } = change;
  const lead = withCurrency(own, change);
  const isMember = ({ group }: ServedBudget): boolean => group === own.group;

  return currency === currencyIn(own, month)
    ? budgets
    : budgets.map((each) => (isMember(each) ? following(each, lead, month) : each));
};

const withFacts = (
  budgets: Budgets,
  own: ServedBudget,
  { month, cap, groupName = own.group, categoryId = own.categoryId }: Update
): Option.Option<Budgets> => {
  const moved = { ...own, categoryId, group: groupName };

  return (
    own.group === groupName ? Option.some(moved) : joined({ budgets, budget: moved, month }, month)
  ).pipe(
    Option.filter(() => cap === undefined || cap.currency === currencyIn(own, month)),
    Option.map((budget) => {
      const isEarlier = budget.starts > month;
      const started = isEarlier ? { ...budget, starts: month } : budget;
      const amount = cap?.amount ?? capIn(budget, month);

      return cap !== undefined || isEarlier ? withCap(started, { month, amount }) : started;
    }),
    Option.map((saved) => budgets.map((each) => (each === own ? saved : each)))
  );
};

export const updatedBudget = ({
  budgets,
  id,
  payload,
}: Write<Update> & Pick<Budget, "id">): Option.Option<Saved> => {
  const { month, group } = payload;

  return Arr.findFirst(budgets, (each) => each.id === id).pipe(
    Option.flatMap((own) =>
      group === undefined
        ? withFacts(budgets, own, payload)
        : withGroup(
            {
              budgets: inCurrency(budgets, own, {
                month,
                currency: group.currency ?? currencyIn(own, month),
              }),
              own,
            },
            group
          )
    ),
    Option.flatMap((next) => savedAs(next, { id, month }))
  );
};
