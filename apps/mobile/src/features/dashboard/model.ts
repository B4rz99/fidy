import { type CategoryId, type Currency, type DashboardPeriod } from "@fidy/server/client";
import {
  Array as Arr,
  Context,
  Effect,
  HashSet,
  Layer,
  Match,
  Option,
  Predicate,
  Semaphore,
} from "effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import {
  type FeedRow,
  type HistoryFilters,
  type Replacement,
  historyFiltersAtom,
  noFilters,
  presentFeedRows,
  sentCorrectionsAtom,
  withCorrections,
  withReplacement,
} from "@/features/transactions/contract";
import { Ajustes, Movimientos } from "@/navigation/routes";
import { Navigator } from "@/navigation/navigator";
import type { SessionFailure } from "@/session/contract";
import {
  type LedgerClient,
  allHistory,
  makeLedgerClient,
  nextCursor,
  readHistoryPage,
  withPage,
} from "@/session/ledger-client";
import {
  WebSessionOwner,
  isUnauthenticatedError,
  isUserUnavailable,
  opensFidy,
  sessionAtom,
  signedIn,
} from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { retryLimited } from "@/transport/limits";
import {
  type CurrencySummary,
  DashboardFailed,
  DashboardLoading,
  DashboardReady,
  DashboardSignedOut,
  type DashboardState,
  FeedFailed,
  FeedLoading,
  FeedReady,
  FeedSignedOut,
  type FeedState,
  type FocusedBar,
  type FocusedBars,
  type InicioSummary,
  type SpendingBar,
  currentPeriod,
  drawnBars,
} from "./contract";
import { presentSummary } from "./presentation";

export const dashboardAtom = Atom.make<DashboardState>(DashboardSignedOut.make({})).pipe(
  Atom.keepAlive
);

export const feedAtom = Atom.make<FeedState>(FeedSignedOut.make({})).pipe(Atom.keepAlive);

const deletedIdsAtom = Atom.make(HashSet.empty<Replacement["id"]>()).pipe(Atom.keepAlive);

export const feedRowsAtom = Atom.make((get): ReadonlyArray<FeedRow> => {
  const feed = get(feedAtom);
  const session = get(sessionAtom);

  if (!Predicate.isTagged(feed, "Ready") || !Predicate.isTagged(session, "SignedIn")) return [];

  const deleted = get(deletedIdsAtom);

  return presentFeedRows({
    transactions: withCorrections({
      transactions: feed.transactions.filter(({ id }) => !HashSet.has(deleted, id)),
      sent: get(sentCorrectionsAtom),
    }),
    categories: feed.categories,
    user: session.user,
  });
});

const replaceInFeed = (
  owner: WebSessionOwner["Service"],
  registry: AtomRegistry.AtomRegistry,
  replacement: Replacement
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if ((yield* owner.registry) !== registry) return;

    if (Option.isNone(replacement.by)) {
      yield* owner.writeIfCurrent(
        registry,
        deletedIdsAtom,
        HashSet.add(registry.get(deletedIdsAtom), replacement.id)
      );
    }

    const feed = registry.get(feedAtom);

    if (!Predicate.isTagged(feed, "Ready")) return;

    yield* owner.writeIfCurrent(
      registry,
      feedAtom,
      FeedReady.make({
        ...feed,
        transactions: withReplacement({ transactions: feed.transactions, replacement }),
      })
    );
  });

export const focusedBarsAtom = Atom.make<FocusedBars>({}).pipe(Atom.keepAlive);

const selectedPeriod = (state: DashboardState): DashboardPeriod =>
  Match.value(state).pipe(
    Match.tag("SignedOut", () => currentPeriod),
    Match.orElse(({ period }) => period)
  );

const loadedSummary = (state: DashboardState): Option.Option<InicioSummary> =>
  Match.value(state).pipe(
    Match.tag("Ready", ({ summary }) => Option.some(summary)),
    Match.tag("Loading", ({ previous }) => previous),
    Match.orElse(() => Option.none())
  );

const barsDrawn = (state: DashboardState, currency: Currency): ReadonlyArray<SpendingBar> =>
  loadedSummary(state).pipe(
    Option.flatMap(({ currencies }) =>
      Arr.findFirst(currencies, (card) => card.currency === currency)
    ),
    Option.match({ onNone: () => [], onSome: drawnBars })
  );

const toggleBar =
  ({ currency, category }: FocusedBar) =>
  (focused: FocusedBars, state: DashboardState): FocusedBars => {
    if (!barsDrawn(state, currency).some((bar) => bar.category.id === category)) return focused;

    const { [currency]: current, ...others } = focused;

    return current === category ? others : { ...others, [currency]: category };
  };

const keepDrawnCards = (focused: FocusedBars, state: DashboardState): FocusedBars =>
  loadedSummary(state).pipe(
    Option.map(({ currencies }) => currencies.filter((card) => card.bars.length > 0)),
    Option.getOrElse(() => []),
    Arr.reduce<FocusedBars, CurrencySummary>({}, (kept, { currency }) => {
      const category = focused[currency];

      return category === undefined ? kept : Object.assign(kept, { [currency]: category });
    })
  );

const changeFocus = (
  owner: WebSessionOwner["Service"],
  change: (focused: FocusedBars, state: DashboardState) => FocusedBars
): Effect.Effect<void> =>
  Effect.flatMap(owner.registry, (registry) =>
    owner.writeIfCurrent(
      registry,
      focusedBarsAtom,
      change(registry.get(focusedBarsAtom), registry.get(dashboardAtom))
    )
  );

const hasStarted = (state: DashboardState | FeedState): boolean =>
  !Predicate.isTagged(state, "SignedOut");

type Deps = Readonly<{ owner: WebSessionOwner["Service"]; client: LedgerClient }>;

const retire =
  ({ owner }: Deps, registry: AtomRegistry.AtomRegistry) =>
  (): Effect.Effect<void, SessionFailure> =>
    Effect.asVoid(owner.endIfCurrent(registry));

const loadSummary = (deps: Deps, period: DashboardPeriod): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    const project = (next: DashboardState): Effect.Effect<void> =>
      deps.owner.writeIfCurrent(registry, dashboardAtom, next);

    const user = signedIn(registry);

    if (Option.isNone(user)) {
      return yield* project(
        isUserUnavailable(registry) ? DashboardFailed.make({ period }) : DashboardSignedOut.make({})
      );
    }

    const previous = loadedSummary(registry.get(dashboardAtom));

    yield* project(DashboardLoading.make({ period, previous }));

    yield* retryLimited(deps.client.categories.listCategories()).pipe(
      Effect.flatMap(({ data: categories }) =>
        retryLimited(deps.client.transactions.summarizeTransactions({ query: { period } })).pipe(
          Effect.flatMap(({ data }) =>
            project(
              DashboardReady.make({
                period,
                summary: presentSummary({
                  currencies: data.currencies,
                  categories,
                  period: data.period,
                  locale: user.value.locale,
                }),
                refreshFailed: false,
              })
            )
          )
        )
      ),
      Effect.catchIf(isUnauthenticatedError, retire(deps, registry)),
      Effect.catch((failure) =>
        Effect.logWarning("Dashboard summary read failed", failureDiagnostic(failure)).pipe(
          Effect.andThen(
            previous.pipe(
              Option.match({
                onNone: () => DashboardFailed.make({ period }),
                onSome: (summary) =>
                  DashboardReady.make({ period: summary.requested, summary, refreshFailed: true }),
              }),
              project
            )
          )
        )
      )
    );
  }).pipe(
    Effect.andThen(changeFocus(deps.owner, keepDrawnCards)),
    Effect.withSpan("DashboardModel.summary")
  );

const loadMissingUser = ({ owner }: Deps, period: DashboardPeriod): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* owner.registry;

    if (!isUserUnavailable(registry)) return;

    yield* owner.writeIfCurrent(
      registry,
      dashboardAtom,
      DashboardLoading.make({ period, previous: Option.none() })
    );
    yield* owner.writeIfCurrent(registry, feedAtom, FeedLoading.make({}));
    yield* owner.state;
  });

const loadFeed = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    const project = (next: FeedState): Effect.Effect<void> =>
      deps.owner.writeIfCurrent(registry, feedAtom, next);

    const user = signedIn(registry);

    if (Option.isNone(user)) {
      return yield* project(
        isUserUnavailable(registry) ? FeedFailed.make({}) : FeedSignedOut.make({})
      );
    }

    if (!Predicate.isTagged(registry.get(feedAtom), "Ready")) yield* project(FeedLoading.make({}));

    const failed = Effect.gen(function* () {
      if ((yield* deps.owner.registry) !== registry) return;

      const latest = registry.get(feedAtom);

      yield* project(
        Predicate.isTagged(latest, "Ready")
          ? FeedReady.make({ ...latest, refreshFailed: true })
          : FeedFailed.make({})
      );
    });

    yield* retryLimited(deps.client.categories.listCategories()).pipe(
      Effect.flatMap(({ data: categories }) =>
        Effect.flatMap(
          readHistoryPage({
            client: deps.client,
            session: { owner: deps.owner, registry },
            cursor: Option.none(),
            selection: allHistory,
          }),
          (page) =>
            project(
              FeedReady.make({
                transactions: page.data,
                cursor: nextCursor(page),
                categories,
                refreshFailed: false,
              })
            )
        )
      ),
      Effect.catchIf(isUnauthenticatedError, retire(deps, registry)),
      Effect.catch((failure) =>
        Effect.logWarning("Transaction feed read failed", failureDiagnostic(failure)).pipe(
          Effect.andThen(failed)
        )
      )
    );
  }).pipe(Effect.withSpan("DashboardModel.loadFeed"));

type Continuation = Readonly<{
  registry: AtomRegistry.AtomRegistry;
  cursor: string;
}>;

const continues = (state: FeedState, cursor: string): Option.Option<typeof FeedReady.Type> =>
  Match.value(state).pipe(
    Match.tag("Ready", (ready) =>
      Option.getOrUndefined(ready.cursor) === cursor ? Option.some(ready) : Option.none()
    ),
    Match.orElse(() => Option.none())
  );

const appendPage = (deps: Deps, next: Continuation): Effect.Effect<void> =>
  readHistoryPage({
    client: deps.client,
    session: { owner: deps.owner, registry: next.registry },
    cursor: Option.some(next.cursor),
    selection: allHistory,
  }).pipe(
    Effect.flatMap((page) =>
      Option.match(continues(next.registry.get(feedAtom), next.cursor), {
        onNone: () => Effect.void,
        onSome: (ready) =>
          deps.owner.writeIfCurrent(
            next.registry,
            feedAtom,
            FeedReady.make({
              ...ready,
              transactions: withPage({ transactions: ready.transactions, page }),
              cursor: nextCursor(page),
            })
          ),
      })
    ),
    Effect.catchIf(isUnauthenticatedError, retire(deps, next.registry)),
    Effect.catch((failure) =>
      Effect.logWarning("Older transactions read failed", failureDiagnostic(failure))
    )
  );

const loadMore = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const current = registry.get(feedAtom);

    if (Option.isNone(signedIn(registry)) || !Predicate.isTagged(current, "Ready")) return;

    if (Option.isNone(current.cursor)) return;

    yield* appendPage(deps, { registry, cursor: current.cursor.value });
  }).pipe(Effect.withSpan("DashboardModel.loadMore"));

type Loads = Readonly<{
  summary: (period: DashboardPeriod) => Effect.Effect<void>;
  feed: Effect.Effect<void>;
  inicio: (period: DashboardPeriod) => Effect.Effect<void>;
  more: Effect.Effect<void>;
}>;

const makeLoads = (deps: Deps): Effect.Effect<Loads> =>
  Effect.gen(function* () {
    const summarySerial = Semaphore.withPermits(yield* Semaphore.make(1), 1);
    const feedSerial = Semaphore.withPermits(yield* Semaphore.make(1), 1);

    const summary = (period: DashboardPeriod): Effect.Effect<void> =>
      summarySerial(loadSummary(deps, period));

    const chosenSummary = deps.owner.registry.pipe(
      Effect.flatMap((registry) => loadSummary(deps, selectedPeriod(registry.get(dashboardAtom)))),
      summarySerial
    );

    const feed = feedSerial(loadFeed(deps));

    return {
      summary,
      feed,
      inicio: (period) =>
        Effect.andThen(
          loadMissingUser(deps, period),
          Effect.all([chosenSummary, feed], { concurrency: "unbounded", discard: true })
        ),
      more: feedSerial(loadMore(deps)),
    };
  });

export class DashboardModel extends Context.Service<
  DashboardModel,
  {
    readonly state: Effect.Effect<DashboardState>;
    readonly feed: Effect.Effect<FeedState>;
    readonly focusedBars: Effect.Effect<FocusedBars>;
    readonly ensureLoaded: Effect.Effect<void>;
    readonly reload: Effect.Effect<void>;
    readonly replace: (
      registry: AtomRegistry.AtomRegistry,
      replacement: Replacement
    ) => Effect.Effect<void>;
    readonly selectPeriod: (period: DashboardPeriod) => Effect.Effect<void>;
    readonly focusBar: (bar: FocusedBar) => Effect.Effect<void>;
    readonly clearFocus: Effect.Effect<void>;
    readonly loadMore: Effect.Effect<void>;
    readonly openCategory: (category: CategoryId) => Effect.Effect<void>;
    readonly openHistory: Effect.Effect<void>;
    readonly openSettings: Effect.Effect<void>;
  }
>()("@fidy/mobile/features/dashboard/model/DashboardModel") {
  static readonly make = Effect.gen(function* () {
    const owner = yield* WebSessionOwner;
    const navigator = yield* Navigator;

    const { summary, feed, inicio, more } = yield* makeLoads({
      owner,
      client: yield* makeLedgerClient,
    });

    const read = <A>(atom: Atom.Atom<A>): Effect.Effect<A> =>
      Effect.map(owner.registry, (registry) => registry.get(atom));

    const state = read(dashboardAtom);

    const openMovimientos = Effect.fnUntraced(function* (filters: HistoryFilters) {
      const registry = yield* owner.registry;

      if (!opensFidy(registry.get(sessionAtom))) return;

      yield* owner.writeIfCurrent(registry, historyFiltersAtom, filters);
      yield* navigator.open(Movimientos.make({}));
    });

    return DashboardModel.of({
      state,
      feed: read(feedAtom),
      focusedBars: read(focusedBarsAtom),
      ensureLoaded: Effect.gen(function* () {
        const current = yield* state;
        const transactions = yield* read(feedAtom);

        yield* Effect.all(
          [
            hasStarted(current) ? Effect.void : summary(selectedPeriod(current)),
            hasStarted(transactions) ? Effect.void : feed,
          ],
          { concurrency: "unbounded", discard: true }
        );
      }).pipe(Effect.withSpan("DashboardModel.ensureLoaded")),
      reload: Effect.flatMap(state, (current) => inicio(selectedPeriod(current))).pipe(
        Effect.withSpan("DashboardModel.reload")
      ),
      replace: (registry, replacement) =>
        replaceInFeed(owner, registry, replacement).pipe(Effect.withSpan("DashboardModel.replace")),
      selectPeriod: Effect.fn("DashboardModel.selectPeriod")(function* (period) {
        yield* isUserUnavailable(yield* owner.registry) ? inicio(period) : summary(period);
      }),
      focusBar: (bar) =>
        changeFocus(owner, toggleBar(bar)).pipe(Effect.withSpan("DashboardModel.focusBar")),
      clearFocus: changeFocus(owner, () => ({})),
      loadMore: more,
      openCategory: (category) =>
        Effect.flatMap(state, (current) =>
          openMovimientos({
            ...noFilters,
            category: Option.some(category),
            period: loadedSummary(current).pipe(
              Option.map(({ requested }) => requested),
              Option.orElseSome(() => selectedPeriod(current))
            ),
          })
        ).pipe(Effect.withSpan("DashboardModel.openCategory")),
      openHistory: openMovimientos(noFilters).pipe(Effect.withSpan("DashboardModel.openHistory")),
      openSettings: navigator
        .open(Ajustes.make({}))
        .pipe(Effect.withSpan("DashboardModel.openSettings")),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
