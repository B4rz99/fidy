import { Option, Predicate } from "effect";
import { Atom } from "effect/reactivity";
import {
  type BudgetEditing,
  type BudgetGroupKey,
  BudgetsSignedOut,
  type BudgetsState,
  type SentBudgetEdit,
} from "./contract";
import { groupAfter, withEdit } from "./plan";

export const budgetsAtom = Atom.make<BudgetsState>(BudgetsSignedOut.make({})).pipe(Atom.keepAlive);

export const chosenMonthAtom = Atom.make<Option.Option<string>>(Option.none()).pipe(Atom.keepAlive);

export const noBudgetWindow: Pick<
  BudgetEditing,
  "window" | "groupDraft" | "currencyChange" | "unanswered"
> = {
  window: Option.none(),
  groupDraft: Option.none(),
  currencyChange: "Idle",
  unanswered: Option.none(),
};

export const noBudgetEditing: BudgetEditing = {
  openedGroup: Option.none(),
  editor: Option.none(),
  ...noBudgetWindow,
  sent: [],
  confirmed: { outcome: "BudgetSaved", count: 0 },
};

export type UpdateBudgetEditing = (state: BudgetEditing) => Partial<BudgetEditing>;

export const budgetEditingAtom: Atom.Writable<BudgetEditing, UpdateBudgetEditing> = Atom.writable(
  () => noBudgetEditing,
  (context, update: UpdateBudgetEditing) => {
    const state = context.get(budgetEditingAtom);

    context.setSelf({ ...state, ...update(state) });
  }
).pipe(Atom.keepAlive);

export const nextUnsavedBudget = ({
  sent,
}: Pick<BudgetEditing, "sent">): Option.Option<SentBudgetEdit> =>
  Option.fromUndefinedOr(sent.find(({ status }) => status === "Failed"));

const sendingAtom = Atom.make((get) =>
  get(budgetEditingAtom).sent.filter(({ status }) => status === "Sending")
);

export const shownBudgetsAtom = Atom.make((get): BudgetsState => {
  const state = get(budgetsAtom);

  if (!Predicate.isTagged(state, "Ready")) return state;

  const { month } = state;

  return {
    ...state,
    plan: get(sendingAtom).reduce((plan, { edit }) => withEdit({ month, plan, edit }), state.plan),
  };
});

export const monthOf = (state: BudgetsState): Option.Option<string> =>
  "month" in state ? Option.some(state.month) : Option.none();

export const shownGroupAtom = Atom.make((get): Option.Option<BudgetGroupKey> =>
  Option.map(
    Option.all({ opened: get(budgetEditingAtom).openedGroup, month: monthOf(get(budgetsAtom)) }),
    ({ opened, month }) =>
      get(sendingAtom).reduce((group, { edit }) => groupAfter({ group, month, edit }), opened)
  )
);
