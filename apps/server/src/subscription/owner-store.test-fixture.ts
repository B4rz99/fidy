import { type Context, Effect, Layer, Predicate, type Scope } from "effect";
import { openSqliteStore, sqliteStoreLayer } from "~/runtime/sqlite/sqlite";
import type { BaselinedStoreHistory, StoreHistory } from "~/runtime/sqlite/sqlite-contract";
import { pricingHistory } from "~/subscription/pricing/pricing-history";
import {
  InProcessStorage,
  asDurableObjectStorage,
} from "~/test-support/in-process-storage.test-fixture";
import { userStoreHistory } from "~/user-store/user-store";

type StoreServices = Layer.Success<ReturnType<typeof sqliteStoreLayer>>;

type OwnerStorage = InProcessStorage & DurableObjectStorage;

export type OwnerStore = Readonly<{
  storage: OwnerStorage;
  run: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, StoreServices>>;
  restart: Effect.Effect<OwnerStore, never, Scope.Scope>;
}>;

const defaultCeilingBytes = 10_000_000_000;

const openStore = Effect.fnUntraced(function* (
  storage: OwnerStorage,
  history: StoreHistory | BaselinedStoreHistory,
  ceilingBytes: number
): Effect.fn.Return<OwnerStore, never, Scope.Scope> {
  const context: Context.Context<StoreServices> = yield* Layer.build(
    sqliteStoreLayer({ storage, owner: history.owner, ceilingBytes: String(ceilingBytes) })
  );

  yield* openSqliteStore(history, "fixture").pipe(Effect.provideContext(context), Effect.orDie);

  return {
    storage,
    run: (work) => Effect.provideContext(work, context),
    restart: Effect.suspend(() => openStore(storage, history, ceilingBytes)),
  };
});

const newStorage = Effect.acquireRelease(
  Effect.sync(() => asDurableObjectStorage(new InProcessStorage())),
  (storage) => Effect.sync(() => storage.database.close())
);

export const userStore = (
  ceilingBytes = defaultCeilingBytes
): Effect.Effect<OwnerStore, never, Scope.Scope> =>
  Effect.flatMap(newStorage, (storage) => openStore(storage, userStoreHistory, ceilingBytes));

export const pricingStore = (
  ceilingBytes = defaultCeilingBytes
): Effect.Effect<OwnerStore, never, Scope.Scope> =>
  Effect.flatMap(newStorage, (storage) => openStore(storage, pricingHistory, ceilingBytes));

type Owners = Readonly<{
  getByName: (
    name: string
  ) => Readonly<{ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }>;
}>;

const isNamespace = (owners: Owners): owners is Owners & DurableObjectNamespace =>
  Predicate.hasProperty(owners.getByName("probe"), "fetch");

export const namespaceOf = <E, R>(
  answer: (name: string, request: Request) => Effect.Effect<Response, E, R>
): Effect.Effect<Owners & DurableObjectNamespace, never, R> =>
  Effect.gen(function* () {
    const run = Effect.runPromiseWith(yield* Effect.context<R>());

    const owners: Owners = {
      getByName: (name) => ({
        fetch: (input, init) => run(answer(name, new Request(input, init))),
      }),
    };

    if (!isNamespace(owners)) throw new TypeError("incomplete Durable Object namespace");

    return owners;
  });
