import { Budget, BudgetMonth } from "@fidy/server/client";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Equal,
  Fiber,
  FiberHandle,
  FiberSet,
  Layer,
  Option,
  Predicate,
  Semaphore,
} from "effect";
import type { AtomRegistry } from "effect/reactivity";
import {
  type HistoryFilters,
  historyFiltersAtom,
  noFilters,
} from "@/features/transactions/contract";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Movimientos, Presupuesto, Presupuestos } from "@/navigation/routes";
import type { SignedInUser } from "@/session/contract";
import {
  type LedgerClient,
  ifStillCurrent,
  makeLedgerClient,
  newRetryKey,
  newUuid,
} from "@/session/ledger-client";
import {
  WebSessionOwner,
  isUnauthenticatedError,
  isUserUnavailable,
  signedIn,
} from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { retryLimited } from "@/transport/limits";
import {
  type BudgetChanges,
  type BudgetEdit,
  type BudgetEditing,
  type BudgetEditor,
  type BudgetGroupChanges,
  type BudgetGroupDraft,
  type BudgetGroupKey,
  type BudgetKey,
  type BudgetOutcome,
  type BudgetWindow,
  BudgetsFailed,
  BudgetsLoading,
  BudgetsReady,
  BudgetsSignedOut,
  type BudgetsState,
  ChangedGroup,
  type MonthPlan,
  type NewBudgetFrom,
  RemovedBudgets,
  type SentBudgetEdit,
} from "./contract";
import {
  draftedGroup,
  editedWith,
  isGroupCurrencyOffered,
  newEditor,
  openedEditor,
  savedFrom,
} from "./editor";
import {
  groupAfter,
  isCurrencyChange,
  isInGroup,
  membersOf,
  namedAs,
  planOf,
  withEdit,
} from "./plan";
import { type SendFailure, isRefusal, sendEdit } from "./sending";
import {
  type UpdateBudgetEditing,
  budgetEditingAtom,
  budgetsAtom,
  chosenMonthAtom,
  monthOf,
  nextUnsavedBudget,
  noBudgetWindow,
  shownBudgetsAtom,
  shownGroupAtom,
} from "./state";
import { supersededBy, withFailure, withNew, withRetry } from "./superseding";

export { figureOf } from "./presentation";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  client: LedgerClient;
  navigator: Navigator["Service"];
  loading: FiberHandle.FiberHandle;
  sending: FiberSet.FiberSet;
  oneAtATime: Semaphore.Semaphore;
}>;

const monthLength = 7;

const monthAt = (date: DateTime.DateTime): string =>
  DateTime.formatIsoDate(date).slice(0, monthLength);

const currentMonth = ({ timeZone }: Pick<SignedInUser, "timeZone">): Effect.Effect<string> =>
  Effect.map(DateTime.now, (now) =>
    now.pipe(DateTime.setZone(DateTime.zoneMakeNamedUnsafe(timeZone)), monthAt)
  );

const monthShifted = (month: string, offset: number): string =>
  DateTime.makeUnsafe(`${month}-01T00:00:00Z`).pipe(DateTime.add({ months: offset }), monthAt);

const readMonth = Effect.fnUntraced(function* (
  { owner, client }: Deps,
  registry: Registry,
  { month, timeZone }: Readonly<{ month: string }> & Pick<SignedInUser, "timeZone">
) {
  const { data: categories } = yield* retryLimited(client.categories.listCategories());

  const { data } = yield* ifStillCurrent({
    owner,
    registry,
    request: client.budgets.getBudgetStatus({ query: { month, timeZone } }),
  }).pipe(retryLimited);

  return BudgetsReady.make({
    month,
    plan: planOf(data),
    categories,
    refreshFailed: false,
  });
});

const afterFailure = (before: BudgetsState, month: string): BudgetsState =>
  Predicate.isTagged(before, "Ready") && before.month === month
    ? BudgetsReady.make({ ...before, refreshFailed: true })
    : BudgetsFailed.make({ month });

const keptMonth = (registry: Registry): Option.Option<string> =>
  Option.orElse(registry.get(chosenMonthAtom), () =>
    Option.flatMap(registry.get(budgetEditingAtom).editor, () => monthOf(registry.get(budgetsAtom)))
  );

const load = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  Effect.gen(function* () {
    const project = (next: BudgetsState): Effect.Effect<void> =>
      deps.owner.writeIfCurrent(registry, budgetsAtom, next);

    const user = signedIn(registry);
    const before = registry.get(budgetsAtom);

    if (Option.isNone(user)) return yield* project(BudgetsSignedOut.make({}));

    const { timeZone } = user.value;

    const month = yield* Option.match(keptMonth(registry), {
      onNone: () => currentMonth(user.value),
      onSome: Effect.succeed,
    });

    if (!Predicate.isTagged(before, "Ready") || before.month !== month) {
      yield* project(BudgetsLoading.make({ month }));
    }

    yield* readMonth(deps, registry, { month, timeZone }).pipe(
      Effect.flatMap(project),
      Effect.catchIf(isUnauthenticatedError, () =>
        Effect.asVoid(deps.owner.endIfCurrent(registry))
      ),
      Effect.catch((failure) =>
        Effect.logWarning("The Budgets were not read", failureDiagnostic(failure)).pipe(
          Effect.andThen(project(afterFailure(registry.get(budgetsAtom), month)))
        )
      )
    );
  }).pipe(Effect.withSpan("BudgetsModel.load"));

const inTurn = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (isUserUnavailable(yield* deps.owner.registry)) yield* deps.owner.state;

    const registry = yield* deps.owner.registry;
    const fiber = yield* FiberHandle.run(deps.loading, load(deps, registry));

    yield* Fiber.await(fiber);
  });

const showMonth = Effect.fn("BudgetsModel.showMonth")(function* (deps: Deps, shown: string) {
  const registry = yield* deps.owner.registry;
  const month = BudgetMonth.makeOption(shown);
  const user = signedIn(registry);

  if (Option.isNone(month) || Option.isNone(user)) return;

  const today = yield* currentMonth(user.value);

  yield* write(deps, registry, () => noBudgetWindow);
  yield* deps.owner.writeIfCurrent(
    registry,
    chosenMonthAtom,
    Option.filter(month, (chosen) => chosen !== today)
  );
  yield* inTurn(deps);
});

const changeMonth = Effect.fn("BudgetsModel.changeMonth")(function* (deps: Deps, offset: number) {
  const shown = monthOf((yield* deps.owner.registry).get(budgetsAtom));

  if (Option.isSome(shown)) yield* showMonth(deps, monthShifted(shown.value, offset));
});

const followMonth = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const shown = monthOf(registry.get(budgetsAtom));
    const user = signedIn(registry);

    if (Option.isNone(shown) || Option.isNone(user) || Option.isSome(keptMonth(registry))) return;

    if ((yield* currentMonth(user.value)) !== shown.value) yield* inTurn(deps);
  }).pipe(Effect.withSpan("BudgetsModel.followMonth"));

const write = (deps: Deps, registry: Registry, update: UpdateBudgetEditing): Effect.Effect<void> =>
  deps.owner.writeIfCurrent(registry, budgetEditingAtom, update);

type Shown = Readonly<{
  registry: Registry;
  month: string;
  plan: MonthPlan;
  editing: BudgetEditing;
}>;

const unlessWaiting = (
  deps: Deps,
  use: (registry: Registry) => Effect.Effect<void>
): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    registry.get(budgetEditingAtom).currencyChange === "Sending" ? Effect.void : use(registry)
  );

const whenShown = (deps: Deps, use: (shown: Shown) => Effect.Effect<void>): Effect.Effect<void> =>
  unlessWaiting(deps, (registry) => {
    const state = registry.get(shownBudgetsAtom);
    const editing = registry.get(budgetEditingAtom);

    return Predicate.isTagged(state, "Ready")
      ? use({ registry, month: state.month, plan: state.plan, editing })
      : Effect.void;
  });

const isLast = (plan: MonthPlan, group: BudgetGroupKey, edit: BudgetEdit): boolean => {
  const members = membersOf({ plan, group });

  return (
    Predicate.isTagged(edit, "Removed") &&
    members.length > 0 &&
    members.every(({ id }) => edit.budgets.includes(id))
  );
};

const settle = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  settled: SentBudgetEdit
) {
  const { key, edit } = settled;

  if ((yield* deps.owner.registry) !== registry) return;

  const state = registry.get(budgetsAtom);
  const month = Option.getOrElse(monthOf(state), () => edit.month);

  if (Predicate.isTagged(state, "Ready")) {
    const plan = withEdit({ month, plan: state.plan, edit });

    yield* deps.owner.writeIfCurrent(registry, budgetsAtom, BudgetsReady.make({ ...state, plan }));
  }

  yield* write(deps, registry, ({ sent, openedGroup }) => ({
    sent: (isCurrencyChange(edit) ? supersededBy({ sent, by: settled }) : sent).filter(
      (each) => each.key !== key
    ),
    openedGroup: openedGroup.pipe(
      Option.map((group) => groupAfter({ group, month, edit })),
      Option.filter(
        (group) => !Predicate.isTagged(state, "Ready") || !isLast(state.plan, group, edit)
      )
    ),
  }));

  if (isCurrencyChange(edit)) {
    yield* write(deps, registry, ({ window, groupDraft, currencyChange, confirmed }) => {
      const left =
        currencyChange === "Sending" ? noBudgetWindow : { window, groupDraft, currencyChange };

      return { ...left, confirmed: { outcome: "GroupSaved", count: confirmed.count + 1 } };
    });
  }

  yield* FiberHandle.run(deps.loading, load(deps, registry));
});

const deliver = (
  deps: Deps,
  registry: Registry,
  {
    sent,
    onFailure,
  }: Readonly<{
    sent: SentBudgetEdit;
    onFailure: (failure: SendFailure) => Effect.Effect<void>;
  }>
): Effect.Effect<void> =>
  sendEdit({ client: deps.client, session: { owner: deps.owner, registry }, sent }).pipe(
    Effect.andThen(settle(deps, registry, sent)),
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The Budget edit was not saved", failureDiagnostic(failure)).pipe(
        Effect.andThen(onFailure(failure))
      )
    )
  );

const fail = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  {
    key,
    wasRefused,
    refused,
  }: Pick<SentBudgetEdit, "key" | "refused"> & Readonly<{ wasRefused: boolean }>
) {
  if ((yield* deps.owner.registry) !== registry) return;

  yield* write(deps, registry, ({ sent }) => ({
    sent:
      wasRefused && refused
        ? sent.filter((each) => each.key !== key)
        : withFailure({ sent, key, refused }),
  }));
  yield* FiberHandle.run(deps.loading, load(deps, registry));
});

const send = (deps: Deps, registry: Registry, key: SentBudgetEdit["key"]): Effect.Effect<void> =>
  Effect.suspend(() => {
    const sent = registry
      .get(budgetEditingAtom)
      .sent.find((each) => each.key === key && each.status === "Sending");

    return sent === undefined
      ? Effect.void
      : deliver(deps, registry, {
          sent,
          onFailure: (failure) =>
            fail(deps, registry, { key, wasRefused: sent.refused, refused: isRefusal(failure) }),
        });
  }).pipe(deps.oneAtATime.withPermit, Effect.withSpan("BudgetsModel.send"));

const newEdit = (edit: BudgetEdit): Effect.Effect<SentBudgetEdit> =>
  Effect.map(newRetryKey, (key) => ({ key, edit, status: "Sending", refused: false }));

const sendCurrency = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  edit: ChangedGroup
) {
  const sent = yield* registry.get(budgetEditingAtom).unanswered.pipe(
    Option.filter((unanswered) => Equal.equals(unanswered.edit, edit)),
    Option.match({ onNone: () => newEdit(edit), onSome: Effect.succeed })
  );

  const onFailure = (failure: SendFailure): Effect.Effect<void> =>
    write(deps, registry, () => ({
      currencyChange: isRefusal(failure) ? "Refused" : "Failed",
      unanswered: Option.liftPredicate(sent, () => !isRefusal(failure)),
    }));

  yield* write(deps, registry, () => ({ currencyChange: "Sending" }));
  yield* FiberSet.run(
    deps.sending,
    deliver(deps, registry, { sent, onFailure }).pipe(
      deps.oneAtATime.withPermit,
      Effect.withSpan("BudgetsModel.sendCurrency")
    )
  );
});

const submit = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  { edit, outcome }: Readonly<{ edit: BudgetEdit; outcome: BudgetOutcome }>
) {
  const sent = yield* newEdit(edit);

  yield* write(deps, registry, (state) => ({
    ...noBudgetWindow,
    editor: Option.none(),
    sent: withNew({ sent: state.sent, added: sent }),
    confirmed: { outcome, count: state.confirmed.count + 1 },
  }));
  yield* FiberSet.run(deps.sending, send(deps, registry, sent.key));
});

const leaveEditor = Effect.fnUntraced(function* (
  deps: Deps,
  route: AppRoute = Presupuestos.make({})
) {
  yield* deps.navigator.open(route);
  yield* write(deps, yield* deps.owner.registry, () => ({
    ...noBudgetWindow,
    editor: Option.none(),
  }));
});

const openEditor = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  editor: BudgetEditor
) {
  yield* write(deps, registry, () => ({
    ...noBudgetWindow,
    editor: Option.some(editor),
    window: Option.isNone(editor.category) ? Option.some("category") : Option.none(),
  }));
  yield* deps.navigator.open(Presupuesto.make({}));
});

const startBudget = (deps: Deps, from: NewBudgetFrom): Effect.Effect<void> =>
  whenShown(deps, ({ registry, month, plan }) =>
    Effect.flatMap(newUuid, (id) =>
      openEditor(deps, registry, newEditor({ id: Budget.fields.id.make(id), month, plan, ...from }))
    )
  );

const edit = (deps: Deps, changes: BudgetChanges): Effect.Effect<void> =>
  whenShown(deps, ({ registry, plan }) =>
    write(deps, registry, (editing) => {
      const { window, groupDraft, currencyChange } =
        changes.category === undefined && changes.group === undefined ? editing : noBudgetWindow;

      return {
        editor: Option.map(editing.editor, (editor) => editedWith({ editor, changes, plan })),
        window,
        groupDraft,
        currencyChange,
      };
    })
  );

const groupWindows: ReadonlySet<BudgetWindow> = new Set([
  "new-group",
  "group-settings",
  "currency",
  "confirm-currency",
  "delete-group",
]);

const groupDraftIn = (
  registry: Registry,
  { editor, groupDraft }: BudgetEditing
): Option.Option<BudgetGroupDraft> =>
  Option.orElse(groupDraft, () =>
    Option.match(editor, {
      onNone: () => registry.get(shownGroupAtom),
      onSome: ({ currency }) => Option.some({ name: "", currency }),
    })
  );

const openWindow = (deps: Deps, wanted: Option.Option<BudgetWindow>): Effect.Effect<void> =>
  whenShown(deps, ({ registry, editing }) => {
    const isUnstarted = Option.exists(editing.editor, ({ category }) => Option.isNone(category));

    if (Option.isNone(wanted) && isUnstarted) return leaveEditor(deps);

    const groupDraft = Option.exists(wanted, (window) => groupWindows.has(window))
      ? groupDraftIn(registry, editing)
      : Option.none();

    const opened = write(deps, registry, () => ({
      ...noBudgetWindow,
      window: wanted,
      groupDraft,
    }));

    return editing.currencyChange !== "Idle"
      ? Effect.andThen(opened, FiberHandle.run(deps.loading, load(deps, registry)))
      : opened;
  });

const save = (deps: Deps): Effect.Effect<void> =>
  whenShown(deps, ({ registry, editing: { editor } }) =>
    editor.pipe(
      Option.flatMap(savedFrom),
      Option.match({
        onNone: () => Effect.void,
        onSome: (saved) =>
          Effect.andThen(
            leaveEditor(deps),
            submit(deps, registry, { edit: saved, outcome: "BudgetSaved" })
          ),
      })
    )
  ).pipe(Effect.withSpan("BudgetsModel.save"));

const openMovements = (deps: Deps): Effect.Effect<void> =>
  whenShown(deps, ({ registry, editing: { editor } }) => {
    if (!Option.exists(editor, ({ original }) => Option.isSome(original))) return Effect.void;

    const filters: HistoryFilters = {
      ...noFilters,
      category: Option.flatMap(editor, ({ category }) => category),
      period: Option.map(editor, ({ month }) => month),
      direction: Option.some("outflow"),
    };

    return Effect.andThen(
      deps.owner.writeIfCurrent(registry, historyFiltersAtom, filters),
      leaveEditor(deps, Movimientos.make({}))
    );
  }).pipe(Effect.withSpan("BudgetsModel.openMovements"));

const removeBudget = (deps: Deps): Effect.Effect<void> =>
  whenShown(deps, ({ registry, month, editing: { editor } }) =>
    editor.pipe(
      Option.filter(({ original }) => Option.isSome(original)),
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ id }) =>
          Effect.andThen(
            leaveEditor(deps),
            submit(deps, registry, {
              edit: RemovedBudgets.make({ month, budgets: [id] }),
              outcome: "BudgetDeleted",
            })
          ),
      })
    )
  ).pipe(Effect.withSpan("BudgetsModel.removeBudget"));

const whenGroupOpened = (
  deps: Deps,
  change: (shown: Shown, group: BudgetGroupKey) => Effect.Effect<void>
): Effect.Effect<void> =>
  whenShown(deps, (shown) =>
    shown.registry.get(shownGroupAtom).pipe(
      Option.filter((group) => shown.plan.budgets.some(isInGroup(group))),
      Option.match({ onNone: () => Effect.void, onSome: (group) => change(shown, group) })
    )
  );

const editGroup = (deps: Deps, { name, currency }: BudgetGroupChanges): Effect.Effect<void> =>
  whenShown(deps, ({ registry, plan, editing: { editor } }) => {
    const isOffered = isGroupCurrencyOffered({ editor, group: registry.get(shownGroupAtom), plan });
    const chosen = Option.filter(Option.fromUndefinedOr(currency), isOffered);

    const draftWindow: BudgetWindow = Option.isSome(editor) ? "new-group" : "group-settings";

    const drafted = (draft: BudgetGroupDraft): BudgetGroupDraft => ({
      name: name ?? draft.name,
      currency: Option.getOrElse(chosen, () => draft.currency),
    });

    return write(deps, registry, ({ groupDraft, window }) => ({
      groupDraft: Option.map(groupDraft, drafted),
      window:
        Option.isSome(chosen) && Option.isSome(groupDraft) ? Option.some(draftWindow) : window,
    }));
  });

const changeGroup = (deps: Deps, to: BudgetGroupKey): Effect.Effect<void> =>
  whenGroupOpened(deps, ({ registry, month, plan, editing: { window } }, group) => {
    const named = namedAs({ plan, name: group.name });
    const isShown = isInGroup(group);
    const others = named.filter((each) => !isShown(each));
    const members = [...named.filter(isShown), ...others].map(({ id }) => id);

    if (Equal.equals(to, group) || !Arr.isReadonlyArrayNonEmpty(members)) {
      return write(deps, registry, () => noBudgetWindow);
    }

    const change = ChangedGroup.make({ month, group, to, members });

    if (!isCurrencyChange(change)) {
      return submit(deps, registry, { edit: change, outcome: "GroupSaved" });
    }

    return Option.contains(window, "confirm-currency")
      ? sendCurrency(deps, registry, change)
      : openWindow(deps, Option.some("confirm-currency"));
  });

const saveGroup = (deps: Deps): Effect.Effect<void> =>
  whenShown(deps, ({ registry, plan, editing: { editor, groupDraft, currencyChange } }) => {
    const shown = registry.get(shownGroupAtom);
    const isLeft = !Option.exists(shown, (group) => plan.budgets.some(isInGroup(group)));

    if (currencyChange !== "Idle" && isLeft) return openWindow(deps, Option.none());

    return groupDraft.pipe(
      Option.flatMap((draft) => draftedGroup({ draft, editor, group: shown, plan })),
      Option.match({
        onNone: () => Effect.void,
        onSome: (group) =>
          Option.isSome(editor) ? edit(deps, { group }) : changeGroup(deps, group),
      })
    );
  }).pipe(Effect.withSpan("BudgetsModel.saveGroup"));

const removeGroup = (deps: Deps): Effect.Effect<void> =>
  whenGroupOpened(deps, ({ registry, month, plan }, group) => {
    const budgets = membersOf({ plan, group }).map(({ id }) => id);

    return Effect.andThen(
      write(deps, registry, () => ({ openedGroup: Option.none() })),
      submit(deps, registry, {
        edit: RemovedBudgets.make({ month, budgets }),
        outcome: "GroupDeleted",
      })
    );
  }).pipe(Effect.withSpan("BudgetsModel.removeGroup"));

const retry = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const key = yield* newRetryKey;
    const { sent } = registry.get(budgetEditingAtom);

    if (Option.isNone(nextUnsavedBudget({ sent }))) return;

    const waiting = new Set(sent.flatMap((each) => (each.status === "Sending" ? [each.key] : [])));
    const retried = withRetry({ sent, key });

    yield* write(deps, registry, () => ({ sent: retried }));
    yield* Effect.forEach(
      retried.filter((each) => !waiting.has(each.key)),
      (each) => FiberSet.run(deps.sending, send(deps, registry, each.key)),
      { discard: true }
    );

    const state = registry.get(budgetsAtom);

    if (Predicate.isTagged(state, "Ready") && state.refreshFailed) {
      yield* deps.owner.writeIfCurrent(
        registry,
        budgetsAtom,
        BudgetsReady.make({ ...state, refreshFailed: false })
      );
      yield* FiberHandle.run(deps.loading, load(deps, registry));
    }
  }).pipe(Effect.withSpan("BudgetsModel.retry"));

const restate = (
  deps: Deps,
  next: (sent: SentBudgetEdit) => SentBudgetEdit["status"]
): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, ({ sent }) => ({
      sent: sent.map((each) => ({ ...each, status: next(each) })),
    }))
  );

const followRoute = (deps: Deps, route: AppRoute): Effect.Effect<void> => {
  if (Predicate.isTagged(route, "presupuesto")) return Effect.void;

  const close = Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, ({ currencyChange }) =>
      currencyChange === "Idle" ? { ...noBudgetWindow, editor: Option.none() } : {}
    )
  );

  return Predicate.isTagged(route, "presupuestos") ? Effect.andThen(close, inTurn(deps)) : close;
};

export class BudgetsModel extends Context.Service<
  BudgetsModel,
  {
    readonly state: Effect.Effect<BudgetsState>;
    readonly editing: Effect.Effect<BudgetEditing>;
    readonly refresh: Effect.Effect<void>;
    readonly changeMonth: (offset: number) => Effect.Effect<void>;
    readonly showMonth: (month: string) => Effect.Effect<void>;
    readonly openGroup: (group: Option.Option<BudgetGroupKey>) => Effect.Effect<void>;
    readonly openBudget: (budget: BudgetKey) => Effect.Effect<void>;
    readonly startBudget: (from: NewBudgetFrom) => Effect.Effect<void>;
    readonly edit: (changes: BudgetChanges) => Effect.Effect<void>;
    readonly openWindow: (window: Option.Option<BudgetWindow>) => Effect.Effect<void>;
    readonly closeBudget: Effect.Effect<void>;
    readonly save: Effect.Effect<void>;
    readonly openMovements: Effect.Effect<void>;
    readonly removeBudget: Effect.Effect<void>;
    readonly editGroup: (changes: BudgetGroupChanges) => Effect.Effect<void>;
    readonly saveGroup: Effect.Effect<void>;
    readonly removeGroup: Effect.Effect<void>;
    readonly retry: Effect.Effect<void>;
    readonly hideFailure: (key: string) => Effect.Effect<void>;
    readonly revealFailures: Effect.Effect<void>;
    readonly followMonth: Effect.Effect<void>;
    readonly followRoute: (route: AppRoute) => Effect.Effect<void>;
  }
>()("@fidy/mobile/features/budgets/model/BudgetsModel") {
  static readonly make = Effect.gen(function* () {
    const owner = yield* WebSessionOwner;

    const deps: Deps = {
      owner,
      client: yield* makeLedgerClient,
      navigator: yield* Navigator,
      loading: yield* FiberHandle.make(),
      sending: yield* FiberSet.make(),
      oneAtATime: yield* Semaphore.make(1),
    };

    return BudgetsModel.of({
      state: Effect.map(owner.registry, (registry) => registry.get(budgetsAtom)).pipe(
        Effect.withSpan("BudgetsModel.state")
      ),
      editing: Effect.map(owner.registry, (registry) => registry.get(budgetEditingAtom)).pipe(
        Effect.withSpan("BudgetsModel.editing")
      ),
      refresh: inTurn(deps),
      changeMonth: (offset) => unlessWaiting(deps, () => changeMonth(deps, offset)),
      showMonth: (month) => unlessWaiting(deps, () => showMonth(deps, month)),
      openGroup: (openedGroup) =>
        unlessWaiting(deps, (registry) =>
          write(deps, registry, () => ({ ...noBudgetWindow, openedGroup }))
        ).pipe(Effect.withSpan("BudgetsModel.openGroup")),
      openBudget: (budget) =>
        whenShown(deps, ({ registry, month, plan }) =>
          Option.match(openedEditor({ month, plan, budget }), {
            onNone: () => Effect.void,
            onSome: (editor) => openEditor(deps, registry, editor),
          })
        ),
      startBudget: (from) => startBudget(deps, from),
      edit: (changes) => edit(deps, changes),
      openWindow: (window) => openWindow(deps, window),
      closeBudget: unlessWaiting(deps, () => leaveEditor(deps)),
      save: save(deps),
      openMovements: openMovements(deps),
      removeBudget: removeBudget(deps),
      editGroup: (changes) => editGroup(deps, changes),
      saveGroup: saveGroup(deps),
      removeGroup: removeGroup(deps),
      retry: unlessWaiting(deps, () => retry(deps)),
      hideFailure: (hidden) =>
        restate(deps, ({ key, status }) =>
          key === hidden && status === "Failed" ? "FailureHidden" : status
        ),
      revealFailures: restate(deps, ({ status }) =>
        status === "FailureHidden" ? "Failed" : status
      ),
      followMonth: followMonth(deps),
      followRoute: (route) => followRoute(deps, route),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
