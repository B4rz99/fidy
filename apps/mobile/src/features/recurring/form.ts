import {
  type RecurringDocument,
  type RecurringEdit,
  type RecurringOccurrence,
  RecurringPlanId,
  RecurringPlanInput,
} from "@fidy/server/client";
import { encodeMoneyAmount } from "@fidy/server/money";
import { Array as Arr, DateTime, Equal, Option, Order, Schema, Struct } from "effect";
import {
  type Day,
  amountText,
  dayAt,
  draftMoney,
  groupAmount,
} from "@/features/quick-record/contract";
import type {
  RecurringDraft,
  RecurringDraftChanges,
  RecurringForm,
  RecurringScope,
} from "./contract";
import type { RecurringChange } from "./edits";
import { basePlan, categoryOf } from "./plan";

export const daysOfTwice = 2;

const afterEveryDay = 32;

type MonthDays = RecurringDraft["monthDays"];

const inMonthOrder = Order.mapInput(Order.Number, (day: MonthDays[number]) =>
  day === "last" ? afterEveryDay : day
);

export const newDraft = (day: Day): RecurringDraft => ({
  name: "",
  kind: "expense",
  category: Option.none(),
  currency: "COP",
  amountMode: "fixed",
  amount: "",
  frequency: "monthly",
  monthDays: [],
  day,
  end: Option.none(),
});

export const draftOf = ({
  plan,
  expectedDate,
}: Pick<RecurringOccurrence, "plan" | "expectedDate">): RecurringDraft => ({
  name: plan.name,
  kind: plan.kind,
  category: categoryOf(plan.categoryId),
  currency: plan.currency,
  amountMode: plan.amountMode,
  amount: Option.match(Option.fromUndefinedOr(plan.money), {
    onNone: () => "",
    onSome: ({ amount }) => amount.pipe(encodeMoneyAmount, amountText),
  }),
  frequency: plan.frequency,
  monthDays: plan.monthDays ?? [],
  day: expectedDate,
  end: Option.fromUndefinedOr(plan.endDate),
});

const modeAfter = (
  draft: RecurringDraft,
  { amountMode, amount = "" }: RecurringDraftChanges
): RecurringDraft["amountMode"] => {
  const chosen = amountMode ?? draft.amountMode;

  return chosen === "unknown" && amount !== "" ? "estimated" : chosen;
};

export const editedDraft = ({
  draft,
  changes,
}: Readonly<{ draft: RecurringDraft; changes: RecurringDraftChanges }>): RecurringDraft => {
  const next = { ...draft, ...changes };
  const amountMode = modeAfter(draft, changes);
  const monthDays = Arr.sort(Arr.dedupe(next.monthDays), inMonthOrder);
  const isComplete = next.frequency !== "twice-monthly" || monthDays.length === daysOfTwice;
  const { day, end } = Option.exists(next.end, (last) => last < next.day) ? draft : next;

  return {
    ...next,
    amountMode,
    amount:
      amountMode === "unknown" ? "" : groupAmount({ amount: next.amount, currency: next.currency }),
    monthDays,
    frequency: isComplete ? next.frequency : draft.frequency,
    day,
    end,
  };
};

const decodePlan = Schema.decodeUnknownOption(Schema.toType(RecurringPlanInput));

const present = <A>(key: string, value: Option.Option<A>): Readonly<Record<string, A>> =>
  Option.match(value, { onNone: () => ({}), onSome: (each) => ({ [key]: each }) });

type Kept = Partial<
  Pick<RecurringPlanInput, "timeZone" | "counterparty" | "accountId" | "cardPayment">
>;

const planOf = ({
  draft: { name, kind, category, currency, amountMode, amount, frequency, monthDays, day, end },
  kept,
}: Readonly<{ draft: RecurringDraft; kept: Kept }>): Option.Option<RecurringPlanInput> =>
  decodePlan({
    ...kept,
    name: name.trim(),
    kind,
    currency,
    amountMode,
    frequency,
    firstDate: day,
    ...present("money", draftMoney({ amount, currency })),
    ...present("categoryId", category),
    ...present("endDate", end),
    ...present(
      "monthDays",
      Option.liftPredicate(monthDays, () => frequency === "twice-monthly")
    ),
  });

export const createdPlan = ({
  draft,
  newId,
  timeZone,
}: Readonly<{
  draft: RecurringDraft;
  newId: string;
  timeZone: RecurringPlanInput["timeZone"];
}>): Option.Option<RecurringChange> =>
  Option.map(planOf({ draft, kept: { timeZone, counterparty: draft.name.trim() } }), (plan) => ({
    edit: { kind: "create", id: RecurringPlanId.make(newId), plan },
    outcome: "Created",
  }));

export const hasMarks = ({ fulfillments }: RecurringOccurrence): boolean => fulfillments.length > 0;

const keptFrom = (plan: RecurringPlanInput, kind: RecurringDraft["kind"]): Kept =>
  kind === "transfer"
    ? Struct.pick(plan, ["timeZone", "counterparty", "accountId", "cardPayment"])
    : Struct.pick(plan, ["timeZone", "counterparty", "accountId"]);

const dayAfter = (day: Day): Day =>
  dayAt({ instant: DateTime.add(DateTime.makeUnsafe(day), { days: 1 }), timeZone: "UTC" });

export type EditedPayment = Readonly<{
  document: Pick<RecurringDocument, "exceptions" | "plans" | "suggestions">;
  item: RecurringOccurrence;
  draft: RecurringDraft;
  scope: RecurringScope;
}>;

const renamed = ({
  document: { suggestions },
  item: { planId, plan },
  draft,
}: EditedPayment): Pick<Kept, "counterparty"> =>
  plan.counterparty === plan.name && !suggestions.some((each) => each.planId === planId)
    ? { counterparty: draft.name.trim() }
    : {};

const forwardEdit = (
  { document, item, draft }: EditedPayment,
  { plan, startsAfter }: Readonly<{ plan: RecurringPlanInput; startsAfter: boolean }>
): RecurringEdit => {
  const { planId, date, expectedDate } = item;
  const before = basePlan({ document, item });
  const keepsDays = draft.day === expectedDate && draft.frequency === before.frequency;
  const firstDate = keepsDays ? before.firstDate : draft.day;
  const common = { kind: "edit", planId, scope: "forward", plan: { ...plan, firstDate } } as const;

  if (startsAfter) {
    return { ...common, date: dayAfter(keepsDays || draft.day < date ? date : draft.day) };
  }

  return { ...common, date: draft.day < date ? draft.day : date };
};

export const editedPayment = (edited: EditedPayment): ReadonlyArray<RecurringChange> => {
  const { document, item, draft, scope } = edited;
  const { planId, date } = item;

  const adjusted = document.exceptions.some(
    (each) => each.planId === planId && each.date === date && each.replacement !== undefined
  );

  return Option.match(
    planOf({ draft, kept: { ...keptFrom(item.plan, draft.kind), ...renamed(edited) } }),
    {
      onNone: () => [],
      onSome: (plan) => {
        const once: RecurringEdit = { kind: "edit", planId, date, scope: "once", plan };
        const forward = forwardEdit(edited, { plan, startsAfter: adjusted || hasMarks(item) });
        const own = hasMarks(item) ? [] : [once];
        const followed = adjusted ? [...own, forward] : [forward];
        const edits = scope === "once" ? own : followed;

        return edits.map((edit) => ({ edit, outcome: "Edited" }));
      },
    }
  );
};

const compared = (draft: RecurringDraft): RecurringDraft => ({
  ...draft,
  name: draft.name.trim(),
  monthDays: draft.frequency === "twice-monthly" ? draft.monthDays : [],
});

export const isSavable = ({ opened, draft }: Pick<RecurringForm, "opened" | "draft">): boolean =>
  !Equal.equals(compared(opened), compared(draft)) &&
  Option.isSome(planOf({ draft, kept: { timeZone: anyTimeZone } }));

const anyTimeZone = RecurringPlanInput.fields.timeZone.make("UTC");
