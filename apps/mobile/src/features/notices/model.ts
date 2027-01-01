import {
  Array as Arr,
  Context,
  Effect,
  Fiber,
  FiberHandle,
  Layer,
  Option,
  Predicate,
  Ref,
} from "effect";
import type { AtomRegistry } from "effect/reactivity";
import { ExternalPage } from "@/features/authentication/contract";
import { Navigator } from "@/navigation/navigator";
import { PorRevisar } from "@/navigation/routes";
import {
  type LedgerClient,
  ifStillCurrent,
  makeLedgerClient,
  retryUnanswered,
} from "@/session/ledger-client";
import { WebSessionOwner, isUnauthenticatedError, signedIn } from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { retryLimited } from "@/transport/limits";
import type { NoticeAction, NoticesState } from "./contract";
import { type UpdateNotices, noticesAtom, noticesRecordAtom, unseenIds } from "./state";

export { noticesAtom } from "./state";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  client: LedgerClient;
  navigator: Navigator["Service"];
  pages: ExternalPage["Service"];
  loading: FiberHandle.FiberHandle;
  marking: FiberHandle.FiberHandle;
  isAppVisible: Ref.Ref<boolean>;
}>;

const emailGuide = "https://docs.fidyapp.com/correo/gmail";

const destinations: Readonly<Record<NoticeAction, Option.Option<string>>> = {
  Review: Option.none(),
  GmailGuide: Option.some(emailGuide),
  SupportedBanks: Option.some(`${emailGuide}#2-crea-el-filtro-de-tus-bancos`),
};

const write = ({ owner }: Deps, registry: Registry, update: UpdateNotices): Effect.Effect<void> =>
  owner.writeIfCurrent(registry, noticesRecordAtom, update);

const mark = (deps: Deps, registry: Registry): Effect.Effect<void> => {
  const { notices, seen } = registry.get(noticesRecordAtom);

  const ids = notices.flatMap(({ id, seenAt }) =>
    Option.isNone(seenAt) && seen.includes(id) ? [id] : []
  );

  if (!Arr.isReadonlyArrayNonEmpty(ids)) return Effect.void;

  return ifStillCurrent({
    owner: deps.owner,
    registry,
    request: deps.client.notices.markNoticesSeen({ payload: { ids } }),
  }).pipe(
    retryUnanswered,
    Effect.asVoid,
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The Notices were not marked seen", failureDiagnostic(failure))
    ),
    Effect.withSpan("NoticesModel.markSeen"),
    FiberHandle.run(deps.marking),
    Effect.asVoid
  );
};

const isInView = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  return (
    registry.get(noticesRecordAtom).open &&
    (yield* Ref.get(deps.isAppVisible)) &&
    Predicate.isTagged(yield* deps.navigator.current, "asistente")
  );
});

const see = Effect.fnUntraced(function* (deps: Deps, registry: Registry) {
  if (yield* isInView(deps, registry)) {
    const record = registry.get(noticesRecordAtom);
    const unseen = unseenIds(record);

    yield* write(deps, registry, ({ newIds, seen }) => ({
      open: record.notices.length > 0,
      newIds: [...newIds, ...unseen],
      seen: [...seen, ...unseen],
    }));
  }

  yield* mark(deps, registry);
});

const load = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (Option.isNone(signedIn(registry))) return;

    yield* write(deps, registry, ({ loading }) => ({
      loading: loading === "Ready" ? loading : "Loading",
    }));

    const { data: notices } = yield* ifStillCurrent({
      owner: deps.owner,
      registry,
      request: deps.client.notices.listNotices(),
    }).pipe(retryLimited);

    yield* write(deps, registry, () => ({ loading: "Ready", refreshFailed: false, notices }));
    yield* see(deps, registry);
  }).pipe(
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The Notices were not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(
          write(deps, registry, ({ loading }) =>
            loading === "Ready" ? { refreshFailed: true } : { loading: "Failed" }
          )
        )
      )
    ),
    Effect.withSpan("NoticesModel.load")
  );

const refreshWith = Effect.fn("NoticesModel.refresh")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  yield* Fiber.await(yield* FiberHandle.run(deps.loading, load(deps, registry)));
});

const ensureLoadedWith = Effect.fn("NoticesModel.ensureLoaded")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;
  const { loading } = registry.get(noticesRecordAtom);

  if (loading !== "Ready") {
    yield* Fiber.await(
      yield* FiberHandle.run(deps.loading, load(deps, registry), { onlyIfMissing: true })
    );
  }
});

const openWith = Effect.fn("NoticesModel.open")(function* (deps: Deps, open: boolean) {
  const registry = yield* deps.owner.registry;

  yield* write(deps, registry, () => ({ open, newIds: [] }));

  if (open) yield* see(deps, registry);
});

const followWith = Effect.fn("NoticesModel.follow")(function* (deps: Deps, action: NoticeAction) {
  const page = destinations[action];

  if (Option.isNone(page)) return yield* deps.navigator.open(PorRevisar.make({}));

  yield* deps.pages
    .open(page.value)
    .pipe(
      Effect.catch((failure) =>
        Effect.logWarning("The guide was not opened", failureDiagnostic(failure))
      )
    );
});

const rereadWith = Effect.fn("NoticesModel.reread")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  yield* see(deps, registry);
  yield* FiberHandle.run(deps.loading, load(deps, registry));
});

const returnWith = Effect.fn("NoticesModel.returnToApp")(function* (deps: Deps) {
  yield* Ref.set(deps.isAppVisible, true);
  yield* rereadWith(deps);
});

export class NoticesModel extends Context.Service<
  NoticesModel,
  {
    readonly state: Effect.Effect<NoticesState>;
    readonly ensureLoaded: Effect.Effect<void>;
    readonly refresh: Effect.Effect<void>;
    readonly open: (open: boolean) => Effect.Effect<void>;
    readonly follow: (action: NoticeAction) => Effect.Effect<void>;
    readonly reread: Effect.Effect<void>;
    readonly leaveApp: Effect.Effect<void>;
    readonly returnToApp: Effect.Effect<void>;
  }
>()("@fidy/mobile/features/notices/model/NoticesModel") {
  static readonly make = Effect.gen(function* () {
    const deps: Deps = {
      owner: yield* WebSessionOwner,
      client: yield* makeLedgerClient,
      navigator: yield* Navigator,
      pages: yield* ExternalPage,
      loading: yield* FiberHandle.make(),
      marking: yield* FiberHandle.make(),
      isAppVisible: yield* Ref.make(true),
    };

    return NoticesModel.of({
      state: deps.owner.registry.pipe(
        Effect.map((registry) => registry.get(noticesAtom)),
        Effect.withSpan("NoticesModel.state")
      ),
      ensureLoaded: ensureLoadedWith(deps),
      refresh: refreshWith(deps),
      open: (open) => openWith(deps, open),
      follow: (action) => followWith(deps, action),
      reread: rereadWith(deps),
      leaveApp: Ref.set(deps.isAppVisible, false).pipe(Effect.withSpan("NoticesModel.leaveApp")),
      returnToApp: returnWith(deps),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
