import { resolveDashboardPeriod } from "@fidy/server/client";
import {
  Context,
  DateTime,
  Effect,
  Equal,
  Fiber,
  FiberHandle,
  Layer,
  Match,
  Option,
  Predicate,
} from "effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { DashboardModel } from "@/features/dashboard/model";
import type { SignedInUser } from "@/session/contract";
import {
  type HistorySelection,
  type LedgerClient,
  makeLedgerClient,
  nextCursor,
  readHistoryPage,
  withPage,
} from "@/session/ledger-client";
import {
  WebSessionOwner,
  isUnauthenticatedError,
  isUserUnavailable,
  sessionAtom,
  signedIn,
} from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { retryLimited } from "@/transport/limits";
import {
  HistoryFailed,
  HistoryLoading,
  HistoryReady,
  HistorySignedOut,
  type HistoryState,
} from "./contract";
import { type Replacement, withReplacement } from "./correction";
import {
  type FilterChanges,
  type HistoryFilters,
  type HistoryPanel,
  appliedFilters,
  historyFiltersAtom,
  historyPanelAtom,
  noFilters,
  searched,
} from "./filters";

export const historyAtom = Atom.make<HistoryState>(HistorySignedOut.make({})).pipe(Atom.keepAlive);

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  client: LedgerClient;
  loading: FiberHandle.FiberHandle;
}>;

const typingPause = "300 millis";

const ready = (state: HistoryState): Option.Option<typeof HistoryReady.Type> =>
  Match.value(state).pipe(
    Match.tag("Ready", (loaded) => Option.some(loaded)),
    Match.orElse(() => Option.none())
  );

const loadedFilters = (state: HistoryState): Option.Option<HistoryFilters> =>
  Match.value(state).pipe(
    Match.tag("SignedOut", () => Option.none()),
    Match.orElse(({ filters }) => Option.some(filters))
  );

const selectionOf = (
  { period, direction, category, ...text }: HistoryFilters,
  { timeZone, now }: Readonly<{ timeZone: SignedInUser["timeZone"]; now: DateTime.Utc }>
): HistorySelection => ({
  text: searched(text),
  filter: {
    ...Option.match(period, {
      onNone: () => ({}),
      onSome: (chosen) => {
        const { from, toExclusive } = resolveDashboardPeriod({ now, period: chosen, timeZone });

        return { from, to: toExclusive };
      },
    }),
    ...Option.match(direction, {
      onNone: () => ({}),
      onSome: (chosen) => ({ direction: chosen }),
    }),
    ...Option.match(category, {
      onNone: () => ({}),
      onSome: (categoryId) => ({ categoryId }),
    }),
  },
});

const readFirstPage = Effect.fnUntraced(function* (
  { client, owner }: Deps,
  registry: Registry,
  { filters, timeZone }: Readonly<{ filters: HistoryFilters }> & Pick<SignedInUser, "timeZone">
) {
  const now = yield* DateTime.now;
  const { data: categories } = yield* retryLimited(client.categories.listCategories());

  const page = yield* readHistoryPage({
    client,
    session: { owner, registry },
    cursor: Option.none(),
    selection: selectionOf(filters, { timeZone, now }),
  });

  return HistoryReady.make({
    filters,
    transactions: page.data,
    categories,
    cursor: nextCursor(page),
    reloading: false,
    refreshFailed: false,
  });
});

const afterFailure = (before: HistoryState, filters: HistoryFilters): HistoryState =>
  ready(before).pipe(
    Option.filter((loaded) => Equal.equals(loaded.filters, filters)),
    Option.match({
      onNone: () => HistoryFailed.make({ filters }),
      onSome: (loaded) => HistoryReady.make({ ...loaded, reloading: false, refreshFailed: true }),
    })
  );

const load = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  Effect.gen(function* () {
    const project = (next: HistoryState): Effect.Effect<void> =>
      deps.owner.writeIfCurrent(registry, historyAtom, next);

    const filters = appliedFilters(registry.get(historyFiltersAtom));
    const user = signedIn(registry);

    if (Option.isNone(user)) {
      return yield* project(
        isUserUnavailable(registry) ? HistoryFailed.make({ filters }) : HistorySignedOut.make({})
      );
    }

    const before = registry.get(historyAtom);

    yield* project(
      ready(before).pipe(
        Option.match({
          onNone: () => HistoryLoading.make({ filters }),
          onSome: (loaded) => HistoryReady.make({ ...loaded, reloading: true }),
        })
      )
    );

    yield* readFirstPage(deps, registry, { filters, timeZone: user.value.timeZone }).pipe(
      Effect.flatMap(project),
      Effect.catchIf(isUnauthenticatedError, () =>
        Effect.asVoid(deps.owner.endIfCurrent(registry))
      ),
      Effect.catch((failure) =>
        Effect.logWarning("The history was not read", failureDiagnostic(failure)).pipe(
          Effect.andThen(project(afterFailure(before, filters)))
        )
      )
    );
  }).pipe(Effect.withSpan("TransactionsModel.load"));

const inTurn = (
  { loading }: Deps,
  effect: Effect.Effect<void>,
  options: Readonly<{ onlyIfMissing: boolean }>
): Effect.Effect<void> =>
  FiberHandle.run(loading, effect, options).pipe(Effect.flatMap(Fiber.await), Effect.asVoid);

const isLoaded = (state: HistoryState, filters: HistoryFilters): boolean =>
  !Predicate.isTagged(state, "Failed") &&
  Option.exists(loadedFilters(state), (loaded) => Equal.equals(loaded, filters)) &&
  !Option.exists(ready(state), ({ reloading }) => reloading);

const ensureLoaded = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;
    const state = registry.get(historyAtom);
    const filters = appliedFilters(registry.get(historyFiltersAtom));

    if (isLoaded(state, filters)) return;

    const typing = Option.exists(loadedFilters(state), ({ text }) => text !== filters.text);

    yield* inTurn(
      deps,
      typing ? Effect.delay(load(deps, registry), typingPause) : load(deps, registry),
      { onlyIfMissing: false }
    );
  });

const refresh = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    if (isUserUnavailable(registry)) yield* deps.owner.state;

    yield* inTurn(deps, load(deps, registry), { onlyIfMissing: false });
  });

type ReadPage = (cursor: Option.Option<string>) => ReturnType<typeof readHistoryPage>;

const readPast = Effect.fn("TransactionsModel.readPast")(function* ({
  page: first,
  count,
  read,
}: Readonly<{
  page: Effect.Success<ReturnType<ReadPage>>;
  count: number;
  read: ReadPage;
}>) {
  let page = first;
  let rows = withPage({ transactions: [], page });

  while (rows.length <= count && Option.isSome(nextCursor(page))) {
    page = yield* read(nextCursor(page));
    rows = withPage({ transactions: rows, page });
  }

  return { page, rows };
});

const appendPage = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  Effect.gen(function* () {
    const user = signedIn(registry);
    const loaded = ready(registry.get(historyAtom));

    if (Option.isNone(user) || Option.isNone(loaded) || Option.isNone(loaded.value.cursor)) return;

    const { filters, cursor, transactions } = loaded.value;
    const now = yield* DateTime.now;
    const selection = selectionOf(filters, { timeZone: user.value.timeZone, now });

    const read: ReadPage = (from) =>
      readHistoryPage({
        client: deps.client,
        session: { owner: deps.owner, registry },
        cursor: from,
        selection,
      });

    const first = yield* read(cursor);
    const restarted = first.restarted === true;

    const { page, rows } = yield* restarted
      ? readPast({ page: first, count: transactions.length, read })
      : Effect.succeed({ page: first, rows: withPage({ transactions, page: first }) });

    const latest = Option.getOrElse(ready(registry.get(historyAtom)), () => loaded.value);
    const changedMeanwhile = latest.transactions !== transactions;

    if (restarted && changedMeanwhile) return yield* appendPage(deps, registry);

    yield* deps.owner.writeIfCurrent(
      registry,
      historyAtom,
      HistoryReady.make({
        ...latest,
        transactions: changedMeanwhile
          ? withPage({ transactions: latest.transactions, page })
          : rows,
        cursor: nextCursor(page),
      })
    );
  }).pipe(
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("Older Transactions were not read", failureDiagnostic(failure))
    ),
    Effect.withSpan("TransactionsModel.loadMore")
  );

const replace = Effect.fn("TransactionsModel.replace")(function* (
  deps: Deps,
  registry: Registry,
  replacement: Replacement
) {
  if ((yield* deps.owner.registry) !== registry) return;

  const state = registry.get(historyAtom);

  if (Predicate.isTagged(state, "SignedOut")) return;

  const loaded = Option.filter(ready(state), ({ transactions }) =>
    transactions.some(({ id }) => id === replacement.id)
  );

  if (Option.isSome(loaded)) {
    yield* deps.owner.writeIfCurrent(
      registry,
      historyAtom,
      HistoryReady.make({
        ...loaded.value,
        transactions: withReplacement({ transactions: loaded.value.transactions, replacement }),
      })
    );
  }

  const isSettled = Option.exists(
    loaded,
    ({ reloading, filters }) => !reloading && filters.text === noFilters.text
  );

  if (!isSettled) yield* FiberHandle.run(deps.loading, load(deps, registry));
});

const changeFilters = Effect.fn("TransactionsModel.changeFilters")(function* (
  deps: Deps,
  changes: FilterChanges
) {
  const registry = yield* deps.owner.registry;

  if (Predicate.isTagged(registry.get(sessionAtom), "SignedOut")) return;

  yield* deps.owner.writeIfCurrent(registry, historyFiltersAtom, {
    ...registry.get(historyFiltersAtom),
    ...changes,
  });
});

const openPanel = Effect.fn("TransactionsModel.openPanel")(function* (
  deps: Deps,
  panel: Option.Option<HistoryPanel>
) {
  const registry = yield* deps.owner.registry;

  if (Predicate.isTagged(registry.get(sessionAtom), "SignedOut")) return;

  yield* deps.owner.writeIfCurrent(registry, historyPanelAtom, panel);

  if (!Option.contains(panel, "filters")) return;

  if (Predicate.isTagged(registry.get(historyAtom), "Failed")) yield* refresh(deps);
});

export class TransactionsModel extends Context.Service<
  TransactionsModel,
  {
    readonly state: Effect.Effect<HistoryState>;
    readonly filters: Effect.Effect<HistoryFilters>;
    readonly panel: Effect.Effect<Option.Option<HistoryPanel>>;
    readonly ensureLoaded: Effect.Effect<void>;
    readonly refresh: Effect.Effect<void>;
    readonly loadMore: Effect.Effect<void>;
    readonly changeFilters: (changes: FilterChanges) => Effect.Effect<void>;
    readonly clearFilters: Effect.Effect<void>;
    readonly openPanel: (panel: Option.Option<HistoryPanel>) => Effect.Effect<void>;
    readonly replace: (registry: Registry, replacement: Replacement) => Effect.Effect<void>;
    readonly reloadRecords: Effect.Effect<void>;
  }
>()("@fidy/mobile/features/transactions/history-model/TransactionsModel") {
  static readonly make = Effect.gen(function* () {
    const owner = yield* WebSessionOwner;
    const dashboard = yield* DashboardModel;

    const deps: Deps = {
      owner,
      client: yield* makeLedgerClient,
      loading: yield* FiberHandle.make(),
    };

    const read = <A>(atom: Atom.Atom<A>): Effect.Effect<A> =>
      Effect.map(owner.registry, (registry) => registry.get(atom));

    const reloadHistory = historyAtom.pipe(
      read,
      Effect.flatMap((state) =>
        Predicate.isTagged(state, "SignedOut") ? Effect.void : refresh(deps)
      )
    );

    return TransactionsModel.of({
      state: read(historyAtom),
      filters: read(historyFiltersAtom),
      panel: read(historyPanelAtom),
      ensureLoaded: ensureLoaded(deps),
      refresh: refresh(deps),
      loadMore: Effect.flatMap(owner.registry, (registry) =>
        inTurn(deps, appendPage(deps, registry), { onlyIfMissing: true })
      ),
      changeFilters: (changes) => changeFilters(deps, changes),
      clearFilters: changeFilters(deps, noFilters),
      openPanel: (panel) => openPanel(deps, panel),
      replace: (registry, replacement) =>
        Effect.andThen(
          dashboard.replace(registry, replacement),
          replace(deps, registry, replacement)
        ),
      reloadRecords: Effect.all([dashboard.reload, reloadHistory], {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.withSpan("TransactionsModel.reloadRecords")),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
