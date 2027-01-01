import type { NeedsReviewItemId } from "@fidy/server/client";
import {
  Array as Arr,
  Context,
  DateTime,
  Effect,
  Equal,
  Exit,
  Fiber,
  FiberHandle,
  FiberMap,
  Layer,
  Option,
  Predicate,
  Ref,
} from "effect";
import type { AtomRegistry } from "effect/reactivity";
import { noticesAtom } from "@/features/notices/model";
import { TransactionsModel } from "@/features/transactions/model";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Movimientos } from "@/navigation/routes";
import {
  type LedgerClient,
  ifStillCurrent,
  makeLedgerClient,
  retryUnanswered,
} from "@/session/ledger-client";
import {
  WebSessionOwner,
  isUnauthenticatedError,
  isUserUnavailable,
  signedIn,
} from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { retryLimited } from "@/transport/limits";
import type {
  FactChanges,
  NeedsReviewState,
  OpenedReview,
  ReviewFact,
  SentReview,
} from "./contract";
import { canSend, openedReview, payloadOf, withChanges } from "./facts";
import {
  type ReviewQueue,
  latestSent,
  needsReviewAtom,
  pendingCountOf,
  reviewQueueAtom,
  waiting,
} from "./state";

export { needsReviewAtom, reviewCategoriesAtom } from "./state";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  navigator: Navigator["Service"];
  transactions: TransactionsModel["Service"];
  client: LedgerClient;
  loading: FiberHandle.FiberHandle;
  opening: FiberHandle.FiberHandle;
  sending: FiberMap.FiberMap<NeedsReviewItemId>;
}>;

const undoWindow = "4 seconds";

const write = (
  { owner }: Deps,
  registry: Registry,
  update: (queue: ReviewQueue) => Partial<ReviewQueue>
): Effect.Effect<void> => owner.writeIfCurrent(registry, reviewQueueAtom, update);

const canContinue = (queue: ReviewQueue): boolean =>
  Option.isSome(queue.open) || waiting(queue).length > 0;

const load = (deps: Deps, registry: Registry): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    if (Option.isNone(signedIn(registry))) {
      yield* write(deps, registry, () => ({
        loading: isUserUnavailable(registry) ? "Failed" : "Idle",
      }));

      return false;
    }

    yield* write(deps, registry, ({ loading }) => ({
      loading: loading === "Ready" ? loading : "Loading",
    }));

    const { data } = yield* ifStillCurrent({
      owner: deps.owner,
      registry,
      request: deps.client.ingestion.getReviewWorkspace({
        query: { status: Option.some("pending"), offset: Option.none() },
      }),
    }).pipe(retryLimited);

    yield* write(deps, registry, () => ({
      loading: "Ready",
      total: data.pendingCount,
      items: data.items.map(({ id, source, expiresAt }) => ({ id, source, expiresAt })),
    }));

    return true;
  }).pipe(
    Effect.catchIf(isUnauthenticatedError, () =>
      Effect.as(deps.owner.endIfCurrent(registry), false)
    ),
    Effect.catch((failure) =>
      Effect.logWarning("The Needs Review items were not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(
          write(deps, registry, (queue) => ({
            loading: queue.loading === "Ready" && canContinue(queue) ? "Ready" : "Failed",
          }))
        ),
        Effect.as(false)
      )
    ),
    Effect.withSpan("NeedsReviewModel.load")
  );

const isUnreadOriginal = (failure: unknown): boolean =>
  !isUnauthenticatedError(failure) &&
  !Predicate.isTagged(failure, "NotFound") &&
  !Predicate.isTagged(failure, "BearerMissing");

const readReview = Effect.fnUntraced(function* (
  { owner, client: { ingestion } }: Deps,
  registry: Registry,
  id: NeedsReviewItemId
) {
  const params = { id };

  const { data: detail } = yield* ifStillCurrent({
    owner,
    registry,
    request: ingestion.getReviewItem({ params }),
  }).pipe(retryLimited);

  if (detail.item.status !== "pending") return Option.none<OpenedReview>();

  const material = yield* ifStillCurrent({
    owner,
    registry,
    request: ingestion.getReviewMaterial({ params }),
  }).pipe(
    retryLimited,
    Effect.map(({ data }) => Option.some(data)),
    Effect.catchIf(isUnreadOriginal, (failure) =>
      Effect.logWarning("The original was not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(Effect.succeedNone)
      )
    )
  );

  return Option.some(openedReview({ detail, material, now: yield* DateTime.now }));
});

const forget = (
  { items, total }: ReviewQueue,
  id: NeedsReviewItemId
): Pick<ReviewQueue, "items" | "total"> => {
  const left = items.filter((item) => item.id !== id);

  return { items: left, total: total - items.length + left.length };
};

const alreadyRead = (
  { sent, ahead }: Pick<ReviewQueue, "sent" | "ahead">,
  id: NeedsReviewItemId
): Option.Option<OpenedReview> =>
  Arr.findFirst(
    [...sent.map(({ review }) => review), ...Option.toArray(ahead)],
    (review) => review.id === id
  );

const showNext = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  const queue = registry.get(reviewQueueAtom);
  const next = Arr.head(waiting(queue));

  if (Option.isSome(queue.open)) return;

  if (Option.isNone(next)) return yield* write(deps, registry, () => ({ opening: "Idle" }));

  const { id } = next.value;

  const known = alreadyRead(queue, id);

  if (Option.isNone(known)) yield* write(deps, registry, () => ({ opening: "Loading" }));

  const review = Option.isSome(known)
    ? known
    : yield* readReview(deps, registry, id).pipe(
        Effect.catchTag("NotFound", () => Effect.succeedNone)
      );

  yield* write(deps, registry, () => ({ opening: "Idle", open: review }));

  if (Option.isNone(review)) yield* write(deps, registry, (latest) => forget(latest, id));
});

const readAhead = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  const queue = registry.get(reviewQueueAtom);
  const shown = Option.map(queue.open, ({ id }) => id);
  const next = waiting(queue).find(({ id }) => !Option.contains(shown, id));

  if (next === undefined || Option.isSome(alreadyRead(queue, next.id))) return;

  const ahead = yield* readReview(deps, registry, next.id).pipe(
    Effect.tapError((failure) =>
      Effect.logWarning("The next Needs Review item was not read", failureDiagnostic(failure))
    ),
    Effect.option
  );

  yield* write(deps, registry, () => ({
    ahead: ahead.pipe(
      Option.flatten,
      Option.filter(({ original }) => !Predicate.isTagged(original, "Unread"))
    ),
  }));
});

const openNext = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!Predicate.isTagged(yield* deps.navigator.current, "por-revisar")) return;

    yield* showNext(deps, registry);

    const queue = registry.get(reviewQueueAtom);

    if (Option.isSome(queue.open)) return yield* readAhead(deps, registry);

    if (waiting(queue).length > 0) yield* openNext(deps, registry);
  }).pipe(
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The Needs Review item was not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(write(deps, registry, () => ({ opening: "Failed" })))
      )
    ),
    Effect.withSpan("NeedsReviewModel.openNext")
  );

const awaited = (
  handle: FiberHandle.FiberHandle,
  effect: Effect.Effect<void>
): Effect.Effect<void> =>
  handle.pipe(
    FiberHandle.get,
    Effect.flatMap(
      Option.match({ onNone: () => FiberHandle.run(handle, effect), onSome: Effect.succeed })
    ),
    Effect.flatMap(Fiber.await),
    Effect.asVoid
  );

const ensureLoadedWith = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const { loading } = registry.get(reviewQueueAtom);

    const reading =
      loading === "Idle" || loading === "Failed"
        ? Option.some(yield* FiberHandle.run(deps.loading, load(deps, registry)))
        : yield* FiberHandle.get(deps.loading);

    if (Option.isSome(reading)) yield* Fiber.await(reading.value);

    yield* awaited(deps.opening, openNext(deps, registry));
  }).pipe(Effect.withSpan("NeedsReviewModel.ensureLoaded"));

const refreshWith = (deps: Deps): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    if (isUserUnavailable(registry)) yield* deps.owner.state;

    const read = yield* Fiber.await(yield* FiberHandle.run(deps.loading, load(deps, registry)));

    yield* awaited(deps.opening, openNext(deps, registry));

    return Exit.isSuccess(read) && read.value;
  }).pipe(Effect.withSpan("NeedsReviewModel.refresh"));

const readOn = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  load(deps, registry).pipe(
    Effect.andThen(awaited(deps.opening, openNext(deps, registry))),
    FiberHandle.run(deps.loading),
    Effect.asVoid
  );

const settle = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  { sent: { review, action }, isApplied }: Readonly<{ sent: SentReview; isApplied: boolean }>
) {
  if ((yield* deps.owner.registry) !== registry) return;

  yield* write(deps, registry, (queue) => ({
    ...forget(queue, review.id),
    sent: queue.sent.flatMap((each): ReadonlyArray<SentReview> => {
      if (each.review.id !== review.id) return [each];

      return isApplied ? [] : [{ ...each, status: "Gone" }];
    }),
  }));
  yield* readOn(deps, registry);

  if (action === "Confirm") yield* deps.transactions.reloadRecords;
});

const isOutcomeOf = (
  { action, review: { attempted, facts } }: SentReview,
  { status, failures }: Readonly<{ status: "created" | "skipped" | "expired"; failures: number }>
): boolean =>
  action === "Skip"
    ? status === "skipped"
    : status === "created" &&
      failures + attempted.length > 1 &&
      attempted.every((earlier) => Equal.equals(earlier, facts));

const apply = Effect.fnUntraced(function* (deps: Deps, registry: Registry, sent: SentReview) {
  const { owner, client } = deps;
  const { id, revision } = sent.review;
  const failures = yield* Ref.make(0);

  const edit = (
    from: number
  ): Effect.Effect<
    boolean,
    Effect.Error<ReturnType<LedgerClient["ingestion"]["applyReviewEdit"]>>
  > =>
    Option.match(payloadOf({ sent, revision: from }), {
      onNone: () => Effect.succeed(false),
      onSome: (payload) =>
        ifStillCurrent({
          owner,
          registry,
          request: client.ingestion.applyReviewEdit({ payload }),
        }).pipe(
          Effect.tapError((failure) =>
            Ref.update(failures, (before) =>
              Predicate.isTagged(failure, "ResourceLimited") ? before : before + 1
            )
          ),
          retryUnanswered,
          Effect.as(true)
        ),
    });

  return yield* edit(revision).pipe(
    Effect.catchTag("ValidationFailed", (refusal) =>
      Effect.gen(function* () {
        const { data: current } = yield* ifStillCurrent({
          owner,
          registry,
          request: client.ingestion.getReviewItem({ params: { id } }),
        }).pipe(retryUnanswered);

        if (current.item.status !== "pending") {
          return isOutcomeOf(sent, {
            status: current.item.status,
            failures: yield* Ref.get(failures),
          });
        }

        return yield* current.revision === revision ? Effect.fail(refusal) : edit(current.revision);
      })
    ),
    Effect.catchTag("NotFound", () => Effect.succeed(false))
  );
});

const setStatus = (
  deps: Deps,
  registry: Registry,
  { id, status }: Readonly<{ id: NeedsReviewItemId; status: SentReview["status"] }>
): Effect.Effect<void> =>
  write(deps, registry, ({ sent }) => ({
    sent: sent.map((each) => (each.review.id === id ? { ...each, status } : each)),
  }));

const afterFailure = (sent: SentReview): SentReview => ({
  ...sent,
  status: "Failed",
  review:
    sent.action === "Skip"
      ? sent.review
      : { ...sent.review, attempted: [...sent.review.attempted, sent.review.facts] },
});

const putBack = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  id: NeedsReviewItemId
) {
  if ((yield* deps.owner.registry) !== registry) return;

  yield* write(deps, registry, ({ sent, done }) => ({
    sent: sent.map((each) => (each.review.id === id ? afterFailure(each) : each)),
    done: Math.max(0, done - 1),
  }));
  yield* FiberHandle.run(deps.opening, openNext(deps, registry));
});

const send = (deps: Deps, registry: Registry, sent: SentReview): Effect.Effect<void> => {
  const { id } = sent.review;

  return Effect.gen(function* () {
    if (sent.status === "Undoable") {
      yield* Effect.sleep(undoWindow);
      yield* setStatus(deps, registry, { id, status: "Sending" });
    }

    const isApplied = yield* apply(deps, registry, sent);

    yield* settle(deps, registry, { sent, isApplied });
  }).pipe(
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The Needs Review item was not resolved", failureDiagnostic(failure)).pipe(
        Effect.andThen(putBack(deps, registry, id))
      )
    ),
    Effect.withSpan("NeedsReviewModel.send")
  );
};

const withFactsOf = (sent: SentReview, open: Option.Option<OpenedReview>): SentReview =>
  open.pipe(
    Option.filter(({ id }) => id === sent.review.id),
    Option.match({ onNone: () => sent, onSome: (review) => ({ ...sent, review }) })
  );

const submit = Effect.fnUntraced(function* (deps: Deps, registry: Registry, sent: SentReview) {
  const { id } = sent.review;

  yield* write(deps, registry, (queue) => ({
    sent: [...queue.sent.filter(({ review }) => review.id !== id), sent],
    open: Option.filter(queue.open, (review) => review.id !== id),
    openedFact: Option.none(),
    done: queue.done + 1,
    confirmations: queue.confirmations + (sent.action === "Confirm" ? 1 : 0),
    latestAction: Option.some(sent.action),
  }));
  yield* FiberMap.run(deps.sending, id, send(deps, registry, sent));
  yield* FiberHandle.run(deps.opening, openNext(deps, registry));
});

const resolveWith = (deps: Deps, action: SentReview["action"]): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const { open } = registry.get(reviewQueueAtom);

    if (Option.isNone(open)) return;

    const review = open.value;

    if (!canSend({ action, review })) return;

    yield* submit(deps, registry, {
      review,
      action,
      status: action === "Skip" ? "Undoable" : "Sending",
    });
  }).pipe(Effect.withSpan("NeedsReviewModel.resolve"));

const undoSkipWith = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const skipped = latestSent(registry.get(reviewQueueAtom), "Undoable");

    if (Option.isNone(skipped)) return;

    const { review } = skipped.value;

    yield* FiberMap.remove(deps.sending, review.id);
    yield* FiberHandle.clear(deps.opening);
    yield* write(deps, registry, ({ sent, done, open, ahead }) => ({
      sent: sent
        .filter((each) => each.review.id !== review.id)
        .map((each) => withFactsOf(each, open)),
      done: Math.max(0, done - 1),
      open: Option.some(review),
      ahead: Option.orElse(open, () => ahead),
      openedFact: Option.none(),
      opening: "Idle",
    }));
  }).pipe(Effect.withSpan("NeedsReviewModel.undoSkip"));

const retryWith = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const queue = registry.get(reviewQueueAtom);
    const failed = latestSent(queue, "Failed");

    if (Option.isNone(failed)) return;

    const { action } = failed.value;

    const review = queue.open.pipe(
      Option.filter(({ id }) => id === failed.value.review.id),
      Option.getOrElse(() => failed.value.review)
    );

    if (canSend({ action, review })) {
      yield* submit(deps, registry, { review, action, status: "Sending" });
    }
  }).pipe(Effect.withSpan("NeedsReviewModel.retry"));

const changeOpen = (
  deps: Deps,
  update: (queue: ReviewQueue) => Partial<ReviewQueue>
): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, (queue) => (Option.isSome(queue.open) ? update(queue) : {}))
  );

const editWith = Effect.fn("NeedsReviewModel.edit")(function* (deps: Deps, changes: FactChanges) {
  const now = yield* DateTime.now;

  yield* changeOpen(deps, ({ open }) => ({
    open: Option.map(open, (review) => ({
      ...review,
      facts: withChanges({ review, changes, now }),
    })),
  }));
});

const openFactWith = Effect.fn("NeedsReviewModel.openFact")(function* (
  deps: Deps,
  openedFact: Option.Option<ReviewFact>
) {
  yield* changeOpen(deps, () => ({ openedFact, currencySearch: "" }));

  if (Option.contains(openedFact, "category")) yield* deps.transactions.ensureLoaded;
});

const changeFailures = (
  deps: Deps,
  change: (sent: SentReview) => ReadonlyArray<SentReview>
): Effect.Effect<void> =>
  Effect.flatMap(deps.owner.registry, (registry) =>
    write(deps, registry, ({ sent }) => ({ sent: sent.flatMap(change) }))
  );

const hidden = (sent: SentReview): ReadonlyArray<SentReview> => {
  if (sent.status === "Gone") return [];

  return [sent.status === "Failed" ? { ...sent, status: "FailureHidden" } : sent];
};

const enterWith = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  const queue = registry.get(reviewQueueAtom);
  const wasRead = queue.loading === "Ready";

  if (wasRead && !canContinue(queue)) yield* write(deps, registry, () => ({ loading: "Idle" }));

  yield* ensureLoadedWith(deps);

  if (wasRead && canContinue(queue)) yield* readOn(deps, registry);
});

const followRouteWith = Effect.fn("NeedsReviewModel.followRoute")(function* (
  deps: Deps,
  route: AppRoute
) {
  const registry = yield* deps.owner.registry;

  yield* write(deps, registry, () => ({ done: 0 }));

  if (!Predicate.isTagged(route, "por-revisar")) {
    yield* FiberHandle.clear(deps.opening);
    yield* write(deps, registry, () => ({
      open: Option.none(),
      ahead: Option.none(),
      openedFact: Option.none(),
      opening: "Idle",
    }));
  }

  if (Predicate.isTagged(route, "inicio") || Predicate.isTagged(route, "movimientos")) {
    yield* FiberHandle.run(deps.loading, load(deps, registry));
  }

  if (Predicate.isTagged(route, "por-revisar")) yield* enterWith(deps, registry);
});

const leaveWith = Effect.fn("NeedsReviewModel.leave")(function* ({ navigator, owner }: Deps) {
  const tab = yield* navigator.tab;
  const { open } = (yield* owner.registry).get(noticesAtom);
  const fromNotices = open && Predicate.isTagged(tab, "asistente");

  yield* navigator.open(fromNotices ? tab : Movimientos.make({}));
});

export class NeedsReviewModel extends Context.Service<
  NeedsReviewModel,
  {
    readonly state: Effect.Effect<NeedsReviewState>;
    readonly ensureLoaded: Effect.Effect<void>;
    readonly refresh: Effect.Effect<boolean>;
    readonly reread: Effect.Effect<void>;
    readonly edit: (changes: FactChanges) => Effect.Effect<void>;
    readonly openFact: (fact: Option.Option<ReviewFact>) => Effect.Effect<void>;
    readonly searchCurrency: (text: string) => Effect.Effect<void>;
    readonly confirm: Effect.Effect<void>;
    readonly skip: Effect.Effect<void>;
    readonly undoSkip: Effect.Effect<void>;
    readonly retry: Effect.Effect<void>;
    readonly hideFailure: (id: NeedsReviewItemId) => Effect.Effect<void>;
    readonly revealFailures: Effect.Effect<void>;
    readonly followRoute: (route: AppRoute) => Effect.Effect<void>;
    readonly leave: Effect.Effect<void>;
  }
>()("@fidy/mobile/features/needs-review/model/NeedsReviewModel") {
  static readonly make = Effect.gen(function* () {
    const owner = yield* WebSessionOwner;

    const deps: Deps = {
      owner,
      navigator: yield* Navigator,
      transactions: yield* TransactionsModel,
      client: yield* makeLedgerClient,
      loading: yield* FiberHandle.make(),
      opening: yield* FiberHandle.make(),
      sending: yield* FiberMap.make<NeedsReviewItemId>(),
    };

    return NeedsReviewModel.of({
      state: owner.registry.pipe(
        Effect.map((registry) => registry.get(needsReviewAtom)),
        Effect.withSpan("NeedsReviewModel.state")
      ),
      ensureLoaded: ensureLoadedWith(deps),
      refresh: refreshWith(deps),
      reread: deps.owner.registry.pipe(
        Effect.flatMap((registry) => readOn(deps, registry)),
        Effect.withSpan("NeedsReviewModel.reread")
      ),
      edit: (changes) => editWith(deps, changes),
      openFact: (fact) => openFactWith(deps, fact),
      searchCurrency: (currencySearch) =>
        changeOpen(deps, () => ({ currencySearch })).pipe(
          Effect.withSpan("NeedsReviewModel.searchCurrency")
        ),
      confirm: resolveWith(deps, "Confirm"),
      skip: resolveWith(deps, "Skip"),
      undoSkip: undoSkipWith(deps),
      retry: retryWith(deps),
      hideFailure: (id) =>
        changeFailures(deps, (sent) => (sent.review.id === id ? hidden(sent) : [sent])),
      revealFailures: changeFailures(deps, (sent) => [
        sent.status === "FailureHidden" ? { ...sent, status: "Failed" } : sent,
      ]),
      followRoute: (route) => followRouteWith(deps, route),
      leave: leaveWith(deps),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
