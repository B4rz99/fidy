import type { Budget } from "@fidy/server/client";
import { Array as Arr, Equal, Match, Option, Predicate } from "effect";
import type {
  BudgetEdit,
  ChangedGroup,
  RemovedBudgets,
  SavedBudget,
  SentBudgetEdit,
} from "./contract";
import { isBudget, isCap, isCurrencyChange } from "./plan";

type BudgetId = Budget["id"];

type Later<Edit = BudgetEdit> = Readonly<{
  edit: Edit;
  uncreated: ReadonlyArray<SavedBudget>;
  names: ReadonlyArray<string>;
}>;

const isReplaced = ({ edit, uncreated }: Later, id: BudgetId): boolean =>
  Predicate.isTagged(edit, "Saved") &&
  edit.created &&
  uncreated
    .filter(isBudget({ category: edit.category, currency: edit.cap.currency }))
    .some((each) => each.id === id);

const withFacts = (saved: SavedBudget): Option.Option<SavedBudget> =>
  Option.liftPredicate(saved, ({ changed }) => changed.length > 0);

const savedOver = (failed: SavedBudget, later: Later<SavedBudget>): Option.Option<BudgetEdit> => {
  const { id, month, group, changed } = later.edit;

  if (isReplaced(later, failed.id)) {
    return withFacts({
      ...failed,
      id,
      group,
      created: false,
      changed: month === failed.month ? [] : failed.changed.filter((fact) => fact === "cap"),
    });
  }

  if (failed.id !== id) return Option.some(failed);

  if (failed.created) return Option.none();

  const isSuperseded = (fact: SavedBudget["changed"][number]): boolean =>
    changed.includes(fact) && (fact === "groupName" || month === failed.month);

  return withFacts({ ...failed, changed: failed.changed.filter((fact) => !isSuperseded(fact)) });
};

const isRename = ({ group, to }: ChangedGroup): boolean => group.name !== to.name;

const converted = (cap: SavedBudget["cap"], { group, to }: ChangedGroup): SavedBudget["cap"] =>
  cap.currency === group.currency ? { ...cap, currency: to.currency } : cap;

const savedInChangedGroup = (
  failed: SavedBudget,
  { edit, uncreated, names }: Later<ChangedGroup>
): Option.Option<BudgetEdit> => {
  const { id, cap, changed } = failed;
  const isNamed = names.includes(failed.group);
  const group = isNamed && isRename(edit) ? edit.to.name : failed.group;

  if (!isCurrencyChange(edit) || failed.month < edit.month) {
    return Option.some({ ...failed, group });
  }

  const isMember = uncreated.some((each) => each.id === id) ? isNamed : edit.members.includes(id);

  return withFacts({
    ...failed,
    group,
    cap: isMember ? converted(cap, edit) : cap,
    changed: isMember === isNamed ? changed : changed.filter((fact) => fact === "cap"),
  }).pipe(Option.filter((saved) => isCap(saved.cap)));
};

const savedAfter = (failed: SavedBudget, later: Later): Option.Option<BudgetEdit> =>
  Match.value(later.edit).pipe(
    Match.tagsExhaustive({
      Saved: (edit) => savedOver(failed, { ...later, edit }),
      GroupChanged: (edit) => savedInChangedGroup(failed, { ...later, edit }),
      Removed: ({ budgets }) => Option.liftPredicate(failed, ({ id }) => !budgets.includes(id)),
    })
  );

const leftAfter = (
  budgets: ReadonlyArray<BudgetId>,
  later: Later,
  isUndoneBy: (saved: SavedBudget) => boolean
): ReadonlyArray<BudgetId> =>
  budgets.filter(
    (id) =>
      !isReplaced(later, id) &&
      Match.value(later.edit).pipe(
        Match.tagsExhaustive({
          Saved: (saved) => saved.id !== id || !isUndoneBy(saved),
          GroupChanged: () => true,
          Removed: (removed) => !removed.budgets.includes(id),
        })
      )
  );

const removedAfter = (failed: RemovedBudgets, later: Later): Option.Option<BudgetEdit> =>
  Option.liftPredicate(
    { ...failed, budgets: leftAfter(failed.budgets, later, () => true) },
    ({ budgets }) => budgets.length > 0
  );

const groupChangedAfter = (failed: ChangedGroup, later: Later): Option.Option<BudgetEdit> => {
  const { edit, names } = later;

  const isRenamedAgain =
    Predicate.isTagged(edit, "GroupChanged") &&
    ((isRename(edit) && names.includes(failed.group.name)) || edit.group.name === failed.to.name);

  const members = leftAfter(failed.members, later, ({ changed }) => changed.includes("groupName"));

  return isRenamedAgain || !Arr.isReadonlyArrayNonEmpty(members)
    ? Option.none()
    : Option.some({ ...failed, members });
};

const editAfter = (failed: BudgetEdit, later: Later): Option.Option<BudgetEdit> =>
  Match.value(failed).pipe(
    Match.tagsExhaustive({
      Saved: (saved) => savedAfter(saved, later),
      GroupChanged: (changed) => groupChangedAfter(changed, later),
      Removed: (removed) => removedAfter(removed, later),
    })
  );

const namesOf = (name: string, failed: ReadonlyArray<BudgetEdit>): ReadonlyArray<string> => [
  name,
  ...failed.flatMap((each, index) =>
    Predicate.isTagged(each, "GroupChanged") && each.group.name === name
      ? namesOf(each.to.name, failed.slice(index + 1))
      : []
  ),
];

type Sent = Readonly<{ sent: ReadonlyArray<SentBudgetEdit> }>;

export const supersededBy = ({
  sent: failed,
  by: { key, edit },
}: Sent &
  Readonly<{ by: Pick<SentBudgetEdit, "key" | "edit"> }>): ReadonlyArray<SentBudgetEdit> => {
  const edits = failed.map((each) => each.edit);

  const uncreated = edits.flatMap((each) =>
    Predicate.isTagged(each, "Saved") && each.created ? [each] : []
  );

  const names = Predicate.isTagged(edit, "GroupChanged") ? namesOf(edit.group.name, edits) : [];
  const later: Later = { edit, uncreated, names };

  return failed.flatMap((each, index) =>
    Option.toArray(editAfter(each.edit, later)).map((left) =>
      Equal.equals(left, each.edit)
        ? each
        : { ...each, edit: left, key: `${key}_${index}`, refused: false }
    )
  );
};

export const withNew = ({
  sent,
  added,
}: Sent & Readonly<{ added: SentBudgetEdit }>): ReadonlyArray<SentBudgetEdit> => [
  ...sent.filter(({ status }) => status === "Sending"),
  added,
  ...supersededBy({ sent: sent.filter(({ status }) => status !== "Sending"), by: added }),
];

export const withFailure = ({
  sent,
  key,
  refused,
}: Sent & Pick<SentBudgetEdit, "key" | "refused">): ReadonlyArray<SentBudgetEdit> =>
  sent
    .map((each): SentBudgetEdit =>
      each.status === "Sending"
        ? { ...each, status: "Failed", refused: each.key === key ? refused : each.refused }
        : each
    )
    .reduce<ReadonlyArray<SentBudgetEdit>>(
      (failed, each) =>
        (Predicate.isTagged(each.edit, "Removed")
          ? supersededBy({ sent: failed, by: each })
          : failed
        ).concat(each),
      []
    );

export const withRetry = ({
  sent,
  key,
}: Sent & Pick<SentBudgetEdit, "key">): ReadonlyArray<SentBudgetEdit> =>
  sent.map((each, index) =>
    each.status === "Sending"
      ? each
      : { ...each, status: "Sending", key: each.refused ? `${key}_${index}` : each.key }
  );
