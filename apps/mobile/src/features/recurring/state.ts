import {
  type RecurringOccurrence,
  recurringEditOver,
  withoutStaleMarks,
} from "@fidy/server/client";
import { Array as Arr, Equal, Option, Predicate, Struct } from "effect";
import { Atom } from "effect/reactivity";
import {
  type RecurringEditing,
  type RecurringReady,
  RecurringSignedOut,
  type RecurringState,
  type SentRecurringEdit,
} from "./contract";
import { occurrenceKey, occurrencesOf, validDocument, withRecurringEdit } from "./plan";

export const recurringAtom = Atom.make<RecurringState>(RecurringSignedOut.make({})).pipe(
  Atom.keepAlive
);

export const chosenMonthAtom = Atom.make<Option.Option<string>>(Option.none()).pipe(Atom.keepAlive);

export const monthOf = (state: RecurringState): Option.Option<string> =>
  "month" in state ? Option.some(state.month) : Option.none();

export const noRecurringWindow: Pick<
  RecurringEditing,
  "opened" | "candidates" | "readingCandidates"
> = { opened: Option.none(), candidates: [], readingCandidates: "Idle" };

export const noRecurringEditing: RecurringEditing = {
  ...noRecurringWindow,
  picked: Option.none(),
  form: Option.none(),
  sent: [],
  confirmed: { outcome: "Created", count: 0 },
};

export type UpdateRecurringEditing = (state: RecurringEditing) => Partial<RecurringEditing>;

export const recurringEditingAtom: Atom.Writable<RecurringEditing, UpdateRecurringEditing> =
  Atom.writable(
    () => noRecurringEditing,
    (context, update: UpdateRecurringEditing) => {
      const state = context.get(recurringEditingAtom);

      context.setSelf({ ...state, ...update(state) });
    }
  ).pipe(Atom.keepAlive);

export const latestRecurringEdit = ({
  sent,
  status,
}: Pick<RecurringEditing, "sent"> &
  Pick<SentRecurringEdit, "status">): Option.Option<SentRecurringEdit> =>
  Arr.findLast(sent, (each) => each.status === status);

const withUnsaved = (state: RecurringReady, { edit }: SentRecurringEdit): RecurringReady =>
  Option.match(recurringEditOver({ document: validDocument(state), edit }), {
    onNone: () => state,
    onSome: (left) =>
      withRecurringEdit({
        state: { ...state, document: withoutStaleMarks({ ...state, edit }) },
        edit: left,
      }),
  });

export const shownRecurringAtom = Atom.make((get): RecurringState => {
  const state = get(recurringAtom);
  const { sent } = get(recurringEditingAtom);

  return Predicate.isTagged(state, "Ready")
    ? sent.filter(({ status }) => status !== "Refused").reduce(withUnsaved, state)
    : state;
});

const isStopped = ({ status }: SentRecurringEdit): boolean =>
  status === "Failed" || status === "FailureHidden";

type SeenPayment = Omit<RecurringOccurrence, "plan"> &
  Readonly<{ plan: Omit<RecurringOccurrence["plan"], "firstDate"> }>;

const seen = ({ plan, ...item }: RecurringOccurrence): SeenPayment => ({
  ...item,
  plan: Struct.omit(plan, ["firstDate"]),
});

export const unsavedPaymentsAtom = Atom.make((get): ReadonlySet<string> => {
  const read = get(recurringAtom);
  const shown = get(shownRecurringAtom);

  if (!Predicate.isTagged(read, "Ready") || !Predicate.isTagged(shown, "Ready")) return new Set();

  if (!get(recurringEditingAtom).sent.some(isStopped)) return new Set();

  const saved = occurrencesOf(read).map(seen);

  return new Set(
    occurrencesOf(shown).flatMap((item) =>
      saved.some((each) => Equal.equals(each, seen(item))) ? [] : [occurrenceKey(item)]
    )
  );
});
