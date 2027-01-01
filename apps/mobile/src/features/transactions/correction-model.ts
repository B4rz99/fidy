import type { Transaction, TransactionId } from "@fidy/server/client";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  FiberSet,
  Layer,
  Option,
  Predicate,
  Semaphore,
} from "effect";
import type { AtomRegistry } from "effect/reactivity";
import { DashboardModel } from "@/features/dashboard/model";
import {
  type Detail,
  type DraftChanges,
  dayAt,
  groupAmount,
} from "@/features/quick-record/contract";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Correccion, Movimientos } from "@/navigation/routes";
import {
  type LedgerClient,
  ifStillCurrent,
  makeLedgerClient,
  newRetryKey,
  retryUnanswered,
} from "@/session/ledger-client";
import { WebSessionOwner, isUnauthenticatedError, signedIn } from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { RetryKey } from "@/transport/http";
import {
  type Corrections,
  type OpenedCorrection,
  type Question,
  type SentCorrection,
  type UpdateCorrections,
  changesBetween,
  correctedBy,
  correctionsAtom,
  draftOf,
  hasChanges,
  isChanged,
  nextUnsavedCorrection,
  rebased,
  withCorrections,
  withoutSuperseded,
} from "./correction";
import { TransactionsModel, historyAtom } from "./history-model";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  navigator: Navigator["Service"];
  history: TransactionsModel["Service"];
  dashboard: DashboardModel["Service"];
  client: LedgerClient;
  sending: FiberSet.FiberSet;
  oneAtATime: Semaphore.Semaphore;
}>;

const write = (deps: Deps, registry: Registry, update: UpdateCorrections): Effect.Effect<void> =>
  deps.owner.writeIfCurrent(registry, correctionsAtom, update);

const change = (
  deps: Deps,
  update: (open: OpenedCorrection) => Partial<OpenedCorrection>
): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, ({ open }) => ({
      open: Option.map(open, (correction) =>
        Option.contains(correction.question, "Deleting")
          ? correction
          : { ...correction, ...update(correction) }
      ),
    }))
  );

const storedTransaction = Effect.fnUntraced(function* (
  { owner, client }: Deps,
  registry: Registry,
  id: TransactionId
) {
  const history = registry.get(historyAtom);

  const loaded = Predicate.isTagged(history, "Ready")
    ? Arr.findFirst(history.transactions, (each) => each.id === id)
    : Option.none();

  if (Option.isSome(loaded)) return loaded;

  return yield* ifStillCurrent({
    owner,
    registry,
    request: client.transactions.getTransaction({ params: { id } }),
  }).pipe(
    retryUnanswered,
    Effect.map(({ data }) => Option.some<Transaction>({ ...data, id })),
    Effect.catchIf(isUnauthenticatedError, () =>
      Effect.as(owner.endIfCurrent(registry), Option.none<Transaction>())
    ),
    Effect.catch((failure) =>
      Effect.as(
        Effect.logWarning("The Transaction was not read", failureDiagnostic(failure)),
        Option.none<Transaction>()
      )
    )
  );
});

const openWith = Effect.fn("CorrectionModel.open")(function* (deps: Deps, id: TransactionId) {
  const registry = yield* deps.owner.registry;
  const user = signedIn(registry);

  if (Option.isNone(user)) return;

  const from = yield* deps.navigator.current;
  const stored = yield* storedTransaction(deps, registry, id);

  const chosen = Arr.head(
    withCorrections({
      transactions: Option.toArray(stored),
      sent: registry.get(correctionsAtom).sent,
    })
  );

  if (Option.isNone(chosen)) return yield* deps.navigator.open(Movimientos.make({}));

  const initial = draftOf({ transaction: chosen.value, timeZone: user.value.timeZone });

  yield* write(deps, registry, () => ({
    open: Option.some({
      transaction: chosen.value,
      initial,
      draft: initial,
      opened: Option.none(),
      missingAmount: false,
      question: Option.none(),
      from: Predicate.isTagged(from, "asistente") ? from : Movimientos.make({}),
    }),
  }));
  yield* deps.navigator.open(Correccion.make({}));
});

const editWith = Effect.fn("CorrectionModel.edit")(function* (deps: Deps, changes: DraftChanges) {
  const now = yield* DateTime.now;
  const current = yield* editing(deps);

  if (Option.isNone(current)) return;

  const today = dayAt({ instant: now, timeZone: current.value.timeZone });

  yield* change(deps, ({ draft, transaction: { money } }) => ({
    draft: {
      ...draft,
      ...changes,
      day: changes.day === undefined ? draft.day : Option.orElseSome(changes.day, () => today),
      category: Option.orElse(changes.category ?? Option.none(), () => draft.category),
      amount:
        changes.amount === undefined
          ? draft.amount
          : groupAmount({ amount: changes.amount, currency: money.currency }),
    },
    missingAmount: false,
  }));
});

const close = (deps: Deps): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, () => ({ open: Option.none() }))
  );

const leave = Effect.fnUntraced(function* (deps: Deps) {
  const { open } = (yield* deps.owner.registry).get(correctionsAtom);

  yield* deps.navigator.open(
    Option.match(open, { onNone: () => Movimientos.make({}), onSome: ({ from }) => from })
  );
  yield* close(deps);
});

type Editing = Readonly<{ registry: Registry; correction: OpenedCorrection; timeZone: string }>;

const editing = (deps: Deps): Effect.Effect<Option.Option<Editing>> =>
  Effect.map(deps.owner.registry, (registry) =>
    Option.all({
      registry: Option.some(registry),
      correction: registry.get(correctionsAtom).open,
      timeZone: Option.map(signedIn(registry), ({ timeZone }) => timeZone),
    })
  );

const updateStatus = (
  deps: Deps,
  registry: Registry,
  { key, status }: Pick<SentCorrection, "key" | "status">
): Effect.Effect<void> =>
  write(deps, registry, ({ sent }) => ({
    sent: withoutSuperseded(sent.map((each) => (each.key === key ? { ...each, status } : each))),
  }));

const settle = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  { correction, saved }: Readonly<{ correction: SentCorrection; saved: Option.Option<Transaction> }>
) {
  const { key, original } = correction;

  if ((yield* deps.owner.registry) !== registry) return;

  if (!registry.get(correctionsAtom).sent.some((each) => each.key === key)) return;

  yield* deps.history.replace(registry, { id: original.id, by: saved });
  yield* write(deps, registry, ({ sent }) => ({
    sent: Option.isSome(saved)
      ? sent.filter((each) => each.key !== key)
      : [
          ...sent.filter((each) => each.original.id !== original.id),
          { ...correction, status: "Gone" },
        ],
  }));
});

const saveOverCurrent = Effect.fnUntraced(function* (
  { owner, client: { transactions } }: Deps,
  registry: Registry,
  correction: SentCorrection
) {
  const retryKey = yield* newRetryKey;
  const { id } = correction.original;

  const found = yield* ifStillCurrent({
    owner,
    registry,
    request: transactions.getTransaction({ params: { id } }),
  }).pipe(
    retryUnanswered,
    Effect.map(({ data }) => Option.some({ ...data, id })),
    Effect.catchTag("NotFound", () => Effect.succeedNone)
  );

  if (Option.isNone(found)) return found;

  const current = found.value;
  const facts = rebased({ correction, current });

  if (!hasChanges(facts)) return found;

  const { data: saved } = yield* ifStillCurrent({
    owner,
    registry,
    request: transactions.updateTransaction({
      params: { id },
      payload: { expectedRevision: current.revision, changes: changesBetween(facts) },
    }),
  }).pipe(Effect.provideService(RetryKey, Option.some(retryKey)), retryUnanswered);

  return Option.some(saved);
});

const send = (deps: Deps, registry: Registry, correction: SentCorrection): Effect.Effect<void> =>
  saveOverCurrent(deps, registry, correction).pipe(
    Effect.retry({
      while: ({ _tag }) => _tag === "NotFound" || _tag === "ValidationFailed",
      times: 1,
    }),
    Effect.flatMap((saved) => settle(deps, registry, { correction, saved })),
    deps.oneAtATime.withPermit,
    Effect.andThen(deps.dashboard.reload),
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The Correction was not saved", failureDiagnostic(failure)).pipe(
        Effect.andThen(updateStatus(deps, registry, { key: correction.key, status: "Failed" }))
      )
    ),
    Effect.withSpan("CorrectionModel.send")
  );

const saveWith = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const current = yield* editing(deps);

    if (Option.isNone(current)) return;

    const { registry, correction, timeZone } = current.value;

    if (Option.isSome(correction.question) || !isChanged({ correction, timeZone })) return;

    const corrected = correctedBy({ correction, timeZone });

    if (Option.isNone(corrected)) return yield* change(deps, () => ({ missingAmount: true }));

    const original = correction.transaction;

    const sent: SentCorrection = {
      key: yield* newRetryKey,
      original,
      corrected: corrected.value,
      status: "Sending",
    };

    yield* write(deps, registry, (state) => ({
      sent: withoutSuperseded([...state.sent, sent]),
      confirmed: { outcome: "Corrected", count: state.confirmed.count + 1 },
    }));
    yield* leave(deps);
    yield* FiberSet.run(deps.sending, send(deps, registry, sent));
  }).pipe(Effect.withSpan("CorrectionModel.save"));

const retryWith = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    const failed = nextUnsavedCorrection(registry.get(correctionsAtom));

    if (Option.isNone(failed) || failed.value.status === "Gone") return;

    yield* updateStatus(deps, registry, { key: failed.value.key, status: "Sending" });
    yield* FiberSet.run(deps.sending, send(deps, registry, failed.value));
  }).pipe(Effect.withSpan("CorrectionModel.retry"));

const hideFailureWith = Effect.fn("CorrectionModel.hideFailure")(function* (
  deps: Deps,
  key: string
) {
  const registry = yield* deps.owner.registry;

  yield* write(deps, registry, ({ sent }) => ({
    sent: sent.flatMap((each) => {
      if (each.key !== key) return [each];

      if (each.status === "Gone") return [];

      return each.status === "Failed" ? [{ ...each, status: "FailureHidden" }] : [each];
    }),
  }));
});

const backWith = (deps: Deps): Effect.Effect<void> =>
  Effect.flatMap(
    editing(deps),
    Option.match({
      onNone: () => leave(deps),
      onSome: ({ correction, timeZone }) =>
        isChanged({ correction, timeZone }) ? ask(deps, "Discard") : leave(deps),
    })
  ).pipe(Effect.withSpan("CorrectionModel.back"));

const ask = (deps: Deps, question: Question): Effect.Effect<void> =>
  change(deps, () => ({
    opened: Option.none(),
    question: Option.some(question),
  }));

const isStillOpen = (registry: Registry, id: TransactionId): boolean =>
  Option.exists(registry.get(correctionsAtom).open, ({ transaction }) => transaction.id === id);

const showDeletionQuestion = (
  deps: Deps,
  registry: Registry,
  { id, question }: Readonly<{ id: TransactionId; question: Question }>
): Effect.Effect<void> =>
  write(deps, registry, ({ open }) => ({
    open: Option.map(open, (correction) =>
      correction.transaction.id === id
        ? { ...correction, question: Option.some(question) }
        : correction
    ),
  }));

const remove = (
  deps: Deps,
  registry: Registry,
  { id }: Pick<Transaction, "id">
): Effect.Effect<void> => {
  const refuse = (
    question: Question,
    failure: Parameters<typeof failureDiagnostic>[0]
  ): Effect.Effect<void> =>
    Effect.logWarning("The Transaction was not deleted", failureDiagnostic(failure)).pipe(
      Effect.andThen(showDeletionQuestion(deps, registry, { id, question }))
    );

  return Effect.gen(function* () {
    const retryKey = yield* newRetryKey;

    yield* showDeletionQuestion(deps, registry, { id, question: "Deleting" });
    yield* ifStillCurrent({
      owner: deps.owner,
      registry,
      request: deps.client.transactions.deleteTransaction({ params: { id } }),
    }).pipe(
      Effect.provideService(RetryKey, Option.some(retryKey)),
      retryUnanswered,
      Effect.catchTag("NotFound", () => Effect.void)
    );
    yield* deps.history.replace(registry, { id, by: Option.none() });
    yield* write(deps, registry, ({ sent, confirmed }) => ({
      sent: sent.filter(({ original }) => original.id !== id),
      confirmed: { outcome: "Deleted", count: confirmed.count + 1 },
    }));

    if ((yield* deps.owner.registry) !== registry) return;

    if (isStillOpen(registry, id)) yield* leave(deps);

    yield* FiberSet.run(deps.sending, deps.dashboard.reload);
  }).pipe(
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catchTag("ValidationFailed", (failure) => refuse("DeletionRefused", failure)),
    Effect.catch((failure) => refuse("DeletionFailed", failure))
  );
};

const answerWith = Effect.fn("CorrectionModel.answer")(function* (deps: Deps, accepted: boolean) {
  const current = yield* editing(deps);

  if (Option.isNone(current)) return;

  const { registry, correction } = current.value;
  const { question, transaction } = correction;

  if (Option.isNone(question) || question.value === "Deleting") return;

  if (!accepted) return yield* change(deps, () => ({ question: Option.none() }));

  yield* question.value === "Discard" ? leave(deps) : remove(deps, registry, transaction);
});

const revealFailuresWith = (deps: Deps): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, ({ sent }) => ({
      sent: sent.map((each) =>
        each.status === "FailureHidden" ? { ...each, status: "Failed" } : each
      ),
    }))
  );

const followRouteWith = Effect.fn("CorrectionModel.followRoute")(function* (
  deps: Deps,
  route: AppRoute
) {
  if (Predicate.isTagged(route, "correccion")) return;

  yield* close(deps);

  if (!Predicate.isTagged(route, "movimientos")) {
    return yield* deps.history.openPanel(Option.none());
  }

  if (Predicate.isTagged(yield* deps.history.state, "Failed")) yield* deps.history.ensureLoaded;
});

export class CorrectionModel extends Context.Service<
  CorrectionModel,
  {
    readonly state: Effect.Effect<Corrections>;
    readonly open: (id: TransactionId) => Effect.Effect<void>;
    readonly edit: (changes: DraftChanges) => Effect.Effect<void>;
    readonly openDetail: (detail: Option.Option<Detail>) => Effect.Effect<void>;
    readonly save: Effect.Effect<void>;
    readonly retry: Effect.Effect<void>;
    readonly hideFailure: (key: string) => Effect.Effect<void>;
    readonly back: Effect.Effect<void>;
    readonly askDeletion: Effect.Effect<void>;
    readonly answer: (accepted: boolean) => Effect.Effect<void>;
    readonly revealFailures: Effect.Effect<void>;
    readonly followRoute: (route: AppRoute) => Effect.Effect<void>;
  }
>()("@fidy/mobile/features/transactions/correction-model/CorrectionModel") {
  static readonly make = Effect.gen(function* () {
    const owner = yield* WebSessionOwner;

    const deps: Deps = {
      owner,
      navigator: yield* Navigator,
      history: yield* TransactionsModel,
      dashboard: yield* DashboardModel,
      client: yield* makeLedgerClient,
      sending: yield* FiberSet.make(),
      oneAtATime: yield* Semaphore.make(1),
    };

    const state = Effect.map(owner.registry, (registry) => registry.get(correctionsAtom));

    return CorrectionModel.of({
      state: state.pipe(Effect.withSpan("CorrectionModel.state")),
      open: (id) => openWith(deps, id),
      edit: (changes) => editWith(deps, changes),
      openDetail: (opened) =>
        change(deps, () => ({ opened })).pipe(Effect.withSpan("CorrectionModel.openDetail")),
      save: saveWith(deps),
      retry: retryWith(deps),
      hideFailure: (key) => hideFailureWith(deps, key),
      back: backWith(deps),
      askDeletion: ask(deps, "Delete").pipe(Effect.withSpan("CorrectionModel.askDeletion")),
      answer: (accepted) => answerWith(deps, accepted),
      revealFailures: revealFailuresWith(deps).pipe(
        Effect.withSpan("CorrectionModel.revealFailures")
      ),
      followRoute: (route) => followRouteWith(deps, route),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
