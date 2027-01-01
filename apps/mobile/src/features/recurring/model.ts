import {
  type ListedRecurringSeries,
  RecurringMonth,
  type RecurringOccurrence,
  type Transaction,
  type TransactionId,
  automaticFulfillments,
  maximumSearchLength,
  minimumSearchLength,
} from "@fidy/server/client";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Fiber,
  FiberHandle,
  Layer,
  Option,
  Predicate,
} from "effect";
import type { AtomRegistry } from "effect/reactivity";
import { dayAt, monthFrom, startOfDay } from "@/features/quick-record/contract";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Recurrente, Recurrentes } from "@/navigation/routes";
import {
  type HistorySelection,
  type LedgerClient,
  ifStillCurrent,
  makeLedgerClient,
  newUuid,
  readHistoryPage,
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
  type OpenedRecurring,
  type RecurringDraftChanges,
  type RecurringEditing,
  RecurringFailed,
  type RecurringForm,
  type RecurringFormWindow,
  RecurringLoading,
  RecurringReady,
  type RecurringScope,
  RecurringSignedOut,
  type RecurringState,
} from "./contract";
import {
  type RecurringChange,
  answeredSeries,
  markedPayment,
  paymentCandidates,
  unmarkedPayment,
} from "./edits";
import {
  createdPlan,
  draftOf,
  editedDraft,
  editedPayment,
  hasMarks,
  isSavable,
  newDraft,
} from "./form";
import { isFollowed, paymentIn, undecidedSeries } from "./plan";
import { type UnsavedEdits, unsavedEdits } from "./sending";
import {
  type UpdateRecurringEditing,
  chosenMonthAtom,
  monthOf,
  noRecurringWindow,
  recurringAtom,
  recurringEditingAtom,
  shownRecurringAtom,
} from "./state";

export { frequencyLabels, uncategorizedEmoji } from "./labels";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  client: LedgerClient;
  navigator: Navigator["Service"];
  loading: FiberHandle.FiberHandle<void, never>;
  reading: FiberHandle.FiberHandle;
  unsaved: UnsavedEdits;
}>;

const monthLength = 7;

const todayIn = (timeZone: string): Effect.Effect<string> =>
  Effect.map(DateTime.now, (instant) => dayAt({ instant, timeZone }));

const currentMonth = (timeZone: string): Effect.Effect<string> =>
  Effect.map(todayIn(timeZone), (today) => today.slice(0, monthLength));

type SeriesFailure = Effect.Error<ReturnType<LedgerClient["recurring"]["listRecurringSeries"]>>;

const readSeries = (
  client: LedgerClient,
  query: Partial<Readonly<{ cursor: string }>>
): Effect.Effect<ReadonlyArray<ListedRecurringSeries>, SeriesFailure> =>
  retryLimited(client.recurring.listRecurringSeries({ query })).pipe(
    Effect.flatMap(({ data: { series, cursor } }) =>
      Option.match(cursor, {
        onNone: () => Effect.succeed(series),
        onSome: (after) =>
          Effect.map(readSeries(client, { cursor: after }), (others) => [...series, ...others]),
      })
    )
  );

const readMonth = Effect.fnUntraced(function* (
  { owner, client }: Pick<Deps, "owner" | "client">,
  registry: Registry,
  month: string
) {
  const { data: categories } = yield* retryLimited(client.categories.listCategories());

  const series = yield* ifStillCurrent({ owner, registry, request: readSeries(client, {}) });

  const { data } = yield* ifStillCurrent({
    owner,
    registry,
    request: client.recurringPlans.getRecurringWorkspace({ query: { month } }),
  }).pipe(retryLimited);

  return RecurringReady.make({
    month,
    document: data.document,
    matched: automaticFulfillments(data.matches),
    invalid: data.invalidFulfillmentIds,
    matchesComplete: data.monthMatchesComplete,
    linked: data.linkedTransactions.map(({ id, counterparty }) => ({ id, counterparty })),
    series,
    categories,
    refreshFailed: false,
  });
});

const afterFailure = (before: RecurringState, month: string): RecurringState =>
  Predicate.isTagged(before, "Ready") && before.month === month
    ? RecurringReady.make({ ...before, refreshFailed: true })
    : RecurringFailed.make({ month });

const load = (deps: Pick<Deps, "owner" | "client">, registry: Registry): Effect.Effect<void> =>
  Effect.gen(function* () {
    const project = (next: RecurringState): Effect.Effect<void> =>
      deps.owner.writeIfCurrent(registry, recurringAtom, next);

    const user = signedIn(registry);
    const before = registry.get(recurringAtom);

    if (Option.isNone(user)) return yield* project(RecurringSignedOut.make({}));

    const month = yield* Option.match(registry.get(chosenMonthAtom), {
      onNone: () => currentMonth(user.value.timeZone),
      onSome: Effect.succeed,
    });

    if (!Predicate.isTagged(before, "Ready") || before.month !== month) {
      yield* project(RecurringLoading.make({ month }));
    }

    yield* readMonth(deps, registry, month).pipe(
      Effect.flatMap(project),
      Effect.catchIf(isUnauthenticatedError, () =>
        Effect.asVoid(deps.owner.endIfCurrent(registry))
      ),
      Effect.catch((failure) =>
        Effect.logWarning("The recurring payments were not read", failureDiagnostic(failure)).pipe(
          Effect.andThen(project(afterFailure(registry.get(recurringAtom), month)))
        )
      )
    );
  }).pipe(Effect.withSpan("RecurringModel.load"));

const inTurn = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (isUserUnavailable(yield* deps.owner.registry)) yield* deps.owner.state;

    const registry = yield* deps.owner.registry;
    const fiber = yield* FiberHandle.run(deps.loading, load(deps, registry));

    yield* Fiber.await(fiber);
  });

const showMonth = Effect.fn("RecurringModel.showMonth")(function* (deps: Deps, shown: string) {
  const registry = yield* deps.owner.registry;
  const month = RecurringMonth.makeOption(shown);
  const user = signedIn(registry);

  if (Option.isNone(month) || Option.isNone(user)) return;

  const current = yield* currentMonth(user.value.timeZone);

  yield* write(deps, registry, () => ({ picked: Option.none() }));
  yield* deps.owner.writeIfCurrent(
    registry,
    chosenMonthAtom,
    Option.filter(month, (chosen) => chosen !== current)
  );
  yield* inTurn(deps);
});

const changeMonth = Effect.fn("RecurringModel.changeMonth")(function* (deps: Deps, offset: number) {
  const shown = monthOf((yield* deps.owner.registry).get(recurringAtom));

  if (Option.isNone(shown)) return;

  yield* showMonth(
    deps,
    monthFrom({ day: `${shown.value}-01`, months: offset }).slice(0, monthLength)
  );
});

const followMonth = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const shown = monthOf(registry.get(recurringAtom));
    const user = signedIn(registry);

    if (Option.isNone(shown) || Option.isNone(user)) return;

    if (Option.isSome(registry.get(chosenMonthAtom))) return;

    if ((yield* currentMonth(user.value.timeZone)) !== shown.value) yield* inTurn(deps);
  }).pipe(Effect.withSpan("RecurringModel.followMonth"));

const write = (
  deps: Deps,
  registry: Registry,
  update: UpdateRecurringEditing
): Effect.Effect<void> => deps.owner.writeIfCurrent(registry, recurringEditingAtom, update);

type Place = Readonly<{ registry: Registry; state: RecurringReady }>;

const submit = (
  { owner, unsaved }: Deps,
  { registry }: Place,
  submission: Pick<Parameters<UnsavedEdits["submit"]>[1], "changes" | "status">
): Effect.Effect<void> =>
  Effect.andThen(
    owner.writeIfCurrent(registry, recurringEditingAtom, () => noRecurringWindow),
    unsaved.submit(registry, submission)
  );

const submitUndoable = (deps: Deps, place: Place, undoable: RecurringChange): Effect.Effect<void> =>
  submit(deps, place, { changes: [undoable], status: "Undoable" });

const submitAtOnce = (
  deps: Deps,
  place: Place,
  changes: ReadonlyArray<RecurringChange>
): Effect.Effect<void> =>
  Effect.andThen(
    submit(deps, place, { changes, status: "Sending" }),
    write(deps, place.registry, ({ confirmed }) => ({
      confirmed: { outcome: changes[0]?.outcome ?? confirmed.outcome, count: confirmed.count + 1 },
    }))
  );

type Shown = Place & Readonly<{ editing: RecurringEditing }>;

const whenShown = (deps: Deps, use: (shown: Shown) => Effect.Effect<void>): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) => {
    const state = registry.get(shownRecurringAtom);

    return Predicate.isTagged(state, "Ready")
      ? use({ registry, state, editing: registry.get(recurringEditingAtom) })
      : Effect.void;
  });

const whenPayment = (
  deps: Deps,
  key: string,
  act: (shown: Shown, item: RecurringOccurrence) => Effect.Effect<void>
): Effect.Effect<void> =>
  whenShown(deps, (shown) =>
    Option.match(paymentIn({ state: shown.state, key }), {
      onNone: () => Effect.void,
      onSome: (item) => act(shown, item),
    })
  );

const answer = (
  deps: Deps,
  { series: id, confirmed }: Readonly<{ series: string; confirmed: boolean }>
): Effect.Effect<void> =>
  whenShown(deps, ({ registry, state }) =>
    Option.all({
      series: Option.fromUndefinedOr(undecidedSeries(state).find((each) => each.id === id)),
      user: signedIn(registry),
    }).pipe(
      Option.match({
        onNone: () => Effect.void,
        onSome: ({ series, user: { timeZone } }) =>
          Effect.flatMap(newUuid, (newId) =>
            submitUndoable(
              deps,
              { registry, state },
              answeredSeries({ series, confirmed, newId, timeZone })
            )
          ),
      })
    )
  ).pipe(Effect.withSpan("RecurringModel.answer"));

const submitIfAny = (
  deps: Deps,
  place: Place,
  wanted: Option.Option<RecurringChange>
): Effect.Effect<void> =>
  Option.match(wanted, {
    onNone: () => Effect.void,
    onSome: (chosen) => submitUndoable(deps, place, chosen),
  });

const mark = (
  deps: Deps,
  { key, transaction }: Readonly<{ key: string; transaction: Option.Option<TransactionId> }>
): Effect.Effect<void> =>
  whenPayment(deps, key, (shown, item) => {
    const { candidates } = shown.editing;
    const chosen = Option.map(transaction, (id) => candidates.find((each) => each.id === id));

    if (item.status === "completed" || Option.contains(chosen, undefined)) return Effect.void;

    return Effect.flatMap(
      Effect.all({ newId: newUuid, today: todayIn(item.plan.timeZone) }),
      (made) =>
        submitIfAny(
          deps,
          shown,
          markedPayment({
            item,
            transaction: Option.flatMap(chosen, Option.fromUndefinedOr),
            ...made,
          })
        )
    );
  }).pipe(Effect.withSpan("RecurringModel.mark"));

const stop = (deps: Deps, key: string): Effect.Effect<void> =>
  whenPayment(deps, key, ({ registry, state }, { planId, plan }) =>
    isFollowed({ document: state.document, planId })
      ? Effect.flatMap(todayIn(plan.timeZone), (date) =>
          submitUndoable(
            deps,
            { registry, state },
            {
              edit: { kind: "lifecycle", planId, date, action: "stop" },
              outcome: "Stopped",
            }
          )
        )
      : Effect.void
  ).pipe(Effect.withSpan("RecurringModel.stop"));

const daysAround = 20;

const mostReadsAtOnce = 3;

const mostDaysApart = 3;

const searchedName = ({ name }: Pick<RecurringOccurrence["plan"], "name">): Option.Option<string> =>
  Option.liftPredicate(
    name.slice(0, maximumSearchLength).trim(),
    ({ length }) => length >= minimumSearchLength
  );

const monthsNear =
  ({ timeZone }: Pick<RecurringOccurrence["plan"], "timeZone">) =>
  ({ occurredAt }: Transaction): ReadonlyArray<string> =>
    [-mostDaysApart, mostDaysApart].map((days) =>
      dayAt({ instant: DateTime.add(occurredAt, { days }), timeZone }).slice(0, monthLength)
    );

const readMatched = Effect.fnUntraced(function* (
  { owner, client }: Deps,
  registry: Registry,
  months: ReadonlyArray<string>
) {
  const read = yield* Effect.forEach(
    months,
    (month) =>
      ifStillCurrent({
        owner,
        registry,
        request: client.recurringPlans.getRecurringWorkspace({ query: { month } }),
      }).pipe(retryLimited),
    { concurrency: mostReadsAtOnce }
  );

  return read.flatMap(({ data }) => data.matches.map(({ fact }) => fact.id));
});

const usedTransactions = (
  { document, invalid, matched }: RecurringReady,
  item: RecurringOccurrence
): ReadonlySet<string> =>
  new Set(
    [...document.fulfillments, ...matched].flatMap(({ id, planId, date, transactionId }) => {
      const isOwnStale = invalid.includes(id) && planId === item.planId && date === item.date;

      return transactionId === undefined || isOwnStale ? [] : [transactionId];
    })
  );

const readCandidates = (
  deps: Deps,
  { registry, state }: Shown,
  item: RecurringOccurrence
): Effect.Effect<void> => {
  const { expectedDate, plan } = item;
  const expected = startOfDay({ day: expectedDate, timeZone: plan.timeZone });
  const from = expected.pipe(DateTime.subtract({ days: daysAround }), DateTime.toUtc);
  const to = expected.pipe(DateTime.add({ days: daysAround }), DateTime.toUtc);

  const used = usedTransactions(state, item);

  const read = ({ text, filter }: HistorySelection): ReturnType<typeof readHistoryPage> =>
    readHistoryPage({
      client: deps.client,
      session: { owner: deps.owner, registry },
      cursor: Option.none(),
      selection: {
        text,
        filter: { ...filter, direction: plan.kind === "income" ? "inflow" : "outflow" },
      },
    });

  const reads = [
    ...Option.toArray(searchedName(plan)).map((name) =>
      read({ text: Option.some(name), filter: { from } })
    ),
    read({ text: Option.none(), filter: { from, to } }),
  ];

  return Effect.gen(function* () {
    const pages = yield* Effect.all(reads);
    const transactions = pages.flatMap(({ data }) => data);
    const near = monthsNear(plan);
    const months = paymentCandidates({ item, transactions, used }).flatMap(near);

    const isRead = (each: Transaction): boolean =>
      near(each).every((month) => months.includes(month));

    const matched = yield* readMatched(
      deps,
      registry,
      Arr.dedupe(months).filter((month) => month !== state.month)
    );

    yield* write(deps, registry, () => ({
      candidates: paymentCandidates({
        item,
        transactions: transactions.filter(isRead),
        used: new Set([...used, ...matched]),
      }),
      readingCandidates: "Idle",
    }));
  }).pipe(
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The Transactions were not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(write(deps, registry, () => ({ readingCandidates: "Failed" })))
      )
    )
  );
};

const openWindow = (deps: Deps, opened: Option.Option<OpenedRecurring>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    yield* FiberHandle.clear(deps.reading);
    yield* write(deps, registry, () => ({ ...noRecurringWindow, opened }));

    const marked = Option.filter(opened, ({ window }) => window === "mark");

    if (Option.isNone(marked)) return;

    yield* whenPayment(deps, marked.value.key, (shown, item) =>
      write(deps, registry, () => ({ readingCandidates: "Loading" })).pipe(
        Effect.andThen(FiberHandle.run(deps.reading, readCandidates(deps, shown, item))),
        Effect.flatMap(Fiber.await),
        Effect.asVoid
      )
    );
  }).pipe(Effect.withSpan("RecurringModel.openWindow"));

const failuresShown = (deps: Deps, isShown: boolean): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, ({ sent }) => {
      const isRetriable = sent.some(({ status }) => status === "Failed");

      return {
        sent: sent.flatMap((each) => {
          if (each.status === "Refused") return isShown || isRetriable ? [each] : [];

          return each.status === "Failed" || each.status === "FailureHidden"
            ? [{ ...each, status: isShown ? "Failed" : "FailureHidden" }]
            : [each];
        }),
      };
    })
  );

const openForm = (deps: Deps, payment: Option.Option<string>): Effect.Effect<void> =>
  whenShown(deps, ({ registry, state, editing: { picked } }) =>
    Effect.gen(function* () {
      const user = signedIn(registry);

      if (Option.isNone(user)) return;

      const today = yield* todayIn(user.value.timeZone);
      const day = Option.getOrElse(picked, () => today);

      const opened = Option.match(payment, {
        onNone: () => Option.some(newDraft(day < today ? today : day)),
        onSome: (key) => Option.map(paymentIn({ state, key }), draftOf),
      });

      if (Option.isNone(opened)) return;

      yield* write(deps, registry, () => ({
        ...noRecurringWindow,
        form: Option.some({
          payment,
          opened: opened.value,
          draft: opened.value,
          window: Option.none(),
        }),
      }));
      yield* deps.navigator.open(Recurrente.make({}));
    })
  ).pipe(Effect.withSpan("RecurringModel.openForm"));

const reform = (
  deps: Deps,
  next: (form: RecurringForm, shown: Shown) => RecurringForm
): Effect.Effect<void> =>
  whenShown(deps, (shown) =>
    write(deps, shown.registry, ({ form }) => ({
      form: Option.map(form, (each) => next(each, shown)),
    }))
  );

const editForm = (deps: Deps, changes: RecurringDraftChanges): Effect.Effect<void> =>
  reform(deps, (form, { state }) => {
    const edited = editedDraft({ draft: form.draft, changes });
    const item = Option.flatMap(form.payment, (key) => paymentIn({ state, key }));

    return {
      ...form,
      draft: Option.exists(item, hasMarks) ? { ...edited, day: form.opened.day } : edited,
    };
  });

const openFormWindow = (
  deps: Deps,
  window: Option.Option<RecurringFormWindow>
): Effect.Effect<void> => reform(deps, (form) => ({ ...form, window }));

const leaveForm = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* deps.navigator.open(Recurrentes.make({}));
    yield* write(deps, yield* deps.owner.registry, () => ({ form: Option.none() }));
  });

const create = (deps: Deps, { registry, state }: Place, form: RecurringForm): Effect.Effect<void> =>
  Effect.gen(function* () {
    const user = signedIn(registry);

    if (Option.isNone(user)) return;

    const { timeZone } = user.value;
    const newId = yield* newUuid;
    const created = createdPlan({ draft: form.draft, newId, timeZone });

    if (Option.isNone(created)) return;

    yield* leaveForm(deps);
    yield* submitAtOnce(deps, { registry, state }, [created.value]);
    yield* showMonth(deps, form.draft.day.slice(0, monthLength));
    yield* FiberHandle.awaitEmpty(deps.loading);
  });

const saveForm = (deps: Deps, scope: Option.Option<RecurringScope>): Effect.Effect<void> =>
  whenShown(deps, ({ registry, state, editing: { form: open } }) => {
    if (Option.isNone(open) || !isSavable(open.value)) return Effect.void;

    const form = open.value;

    if (Option.isNone(form.payment)) return create(deps, { registry, state }, form);

    if (Option.isNone(scope)) return openFormWindow(deps, Option.some("scope"));

    const changes = Option.match(paymentIn({ state, key: form.payment.value }), {
      onNone: () => [],
      onSome: (item) =>
        editedPayment({
          document: state.document,
          item,
          draft: form.draft,
          scope: scope.value,
        }),
    });

    return changes.length === 0
      ? Effect.void
      : Effect.andThen(leaveForm(deps), submitAtOnce(deps, { registry, state }, changes));
  }).pipe(Effect.withSpan("RecurringModel.save"));

const followRoute = (deps: Deps, route: AppRoute): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    if (!Predicate.isTagged(route, "recurrentes")) yield* openWindow(deps, Option.none());

    if (!Predicate.isTagged(route, "recurrente")) {
      yield* write(deps, registry, () => ({ form: Option.none() }));
    }

    if (!isRecurring(route)) yield* write(deps, registry, () => ({ picked: Option.none() }));

    if (isShownAt(route)) yield* inTurn(deps);
  });

const isRecurring = (route: AppRoute): boolean =>
  Predicate.isTagged(route, "recurrentes") || Predicate.isTagged(route, "recurrente");

const isShownAt = (route: AppRoute): boolean =>
  Predicate.isTagged(route, "recurrentes") || Predicate.isTagged(route, "presupuestos");

export class RecurringModel extends Context.Service<
  RecurringModel,
  {
    readonly state: Effect.Effect<RecurringState>;
    readonly editing: Effect.Effect<RecurringEditing>;
    readonly refresh: Effect.Effect<void>;
    readonly openWindow: (opened: Option.Option<OpenedRecurring>) => Effect.Effect<void>;
    readonly answer: (
      answered: Readonly<{ series: string; confirmed: boolean }>
    ) => Effect.Effect<void>;
    readonly mark: (
      marked: Readonly<{ key: string; transaction: Option.Option<TransactionId> }>
    ) => Effect.Effect<void>;
    readonly unmark: (key: string) => Effect.Effect<void>;
    readonly stop: (key: string) => Effect.Effect<void>;
    readonly undo: Effect.Effect<void>;
    readonly retry: Effect.Effect<void>;
    readonly hideFailure: Effect.Effect<void>;
    readonly revealFailures: Effect.Effect<void>;
    readonly changeMonth: (offset: number) => Effect.Effect<void>;
    readonly showMonth: (month: string) => Effect.Effect<void>;
    readonly pickDay: (day: Option.Option<string>) => Effect.Effect<void>;
    readonly openForm: (payment: Option.Option<string>) => Effect.Effect<void>;
    readonly edit: (changes: RecurringDraftChanges) => Effect.Effect<void>;
    readonly openFormWindow: (window: Option.Option<RecurringFormWindow>) => Effect.Effect<void>;
    readonly save: (scope: Option.Option<RecurringScope>) => Effect.Effect<void>;
    readonly closeForm: Effect.Effect<void>;
    readonly followMonth: Effect.Effect<void>;
    readonly followRoute: (route: AppRoute) => Effect.Effect<void>;
  }
>()("@fidy/mobile/features/recurring/model/RecurringModel") {
  static readonly make = Effect.gen(function* () {
    const owner = yield* WebSessionOwner;

    const session = { owner, client: yield* makeLedgerClient };
    const loading = yield* FiberHandle.make<void, never>();

    const deps: Deps = {
      ...session,
      loading,
      navigator: yield* Navigator,
      reading: yield* FiberHandle.make(),
      unsaved: yield* unsavedEdits({
        ...session,
        reload: (registry) =>
          Effect.flatMap(owner.registry, (current) =>
            current === registry
              ? load(session, registry).pipe(FiberHandle.run(loading), Effect.asVoid)
              : Effect.void
          ),
      }),
    };

    return RecurringModel.of({
      state: Effect.map(owner.registry, (registry) => registry.get(recurringAtom)).pipe(
        Effect.withSpan("RecurringModel.state")
      ),
      editing: Effect.map(owner.registry, (registry) => registry.get(recurringEditingAtom)).pipe(
        Effect.withSpan("RecurringModel.editing")
      ),
      refresh: inTurn(deps),
      openWindow: (opened) => openWindow(deps, opened),
      answer: (answered) => answer(deps, answered),
      mark: (marked) => mark(deps, marked),
      unmark: (key) =>
        whenPayment(deps, key, (shown, { fulfillments }) =>
          submitIfAny(deps, shown, unmarkedPayment({ fulfillments, series: shown.state.series }))
        ).pipe(Effect.withSpan("RecurringModel.unmark")),
      stop: (key) => stop(deps, key),
      undo: Effect.flatMap(owner.registry, deps.unsaved.undo).pipe(
        Effect.withSpan("RecurringModel.undo")
      ),
      retry: Effect.flatMap(owner.registry, deps.unsaved.retry).pipe(
        Effect.withSpan("RecurringModel.retry")
      ),
      hideFailure: failuresShown(deps, false),
      revealFailures: failuresShown(deps, true),
      changeMonth: (offset) => changeMonth(deps, offset),
      showMonth: (month) => showMonth(deps, month),
      pickDay: (picked) =>
        Effect.flatMap(owner.registry, (registry) =>
          write(deps, registry, () => ({ picked }))
        ).pipe(Effect.withSpan("RecurringModel.pickDay")),
      openForm: (payment) => openForm(deps, payment),
      edit: (changes) => editForm(deps, changes),
      openFormWindow: (window) => openFormWindow(deps, window),
      save: (scope) => saveForm(deps, scope),
      closeForm: leaveForm(deps),
      followMonth: followMonth(deps),
      followRoute: (route) => followRoute(deps, route),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
