import { it } from "@effect/vitest";
import { Cause, Data, Deferred, Effect, Exit, Fiber, Layer, Option, type Scope } from "effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  type CanonicalQueryFailure,
  type CanonicalQueryState,
  presentCanonicalQuery,
} from "@/transport/canonical-query";
import { makeFidyClient } from "@/transport/client";
import { freshQuery, readFreshQuery } from "@/transport/fresh-query";
import { retireQueryLifetime } from "@/transport/query-lifetime";
import { prepareQuery } from "@/transport/query-preparation";
import {
  retainPreparedWorkspaceMetadata,
  revalidateWorkspaceQuery,
  workspaceCategoriesQuery,
  workspaceMetadataInitialValue,
  workspaceProfileQuery,
} from "@/transport/workspace-query";
import { atomReaches, makeTally, scheduledAtomWork } from "../support/transitions";
import { apiOrigin, standInNetwork } from "./stand-in-http";

const readAt = 1_700_000_000_000;

const page = Object.assign(new EventTarget(), { visibilityState: "visible" });

beforeEach(() => {
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { Uint8Array }));
  vi.spyOn(Date, "now").mockReturnValue(readAt);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const openRegistry = (
  options: Parameters<typeof AtomRegistry.make>[0] = {}
): Effect.Effect<AtomRegistry.AtomRegistry, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make(options)),
    (registry) => Effect.sync(() => registry.dispose())
  );

const standInQuery = Effect.map(makeTally, (loads) => {
  const replies: Array<Deferred.Deferred<string, string>> = [];

  const load = Effect.suspend(() => {
    const reply = Deferred.makeUnsafe<string, string>();
    replies.push(reply);

    return Effect.andThen(loads.add, Deferred.await(reply));
  });

  const answer = (index: number, exit: Exit.Exit<string, string>): Effect.Effect<void> =>
    Effect.suspend(() => {
      const reply = replies[index - 1];

      return reply === undefined
        ? Effect.die(new Error(`Load ${index} did not start`))
        : reply.pipe(Deferred.done(exit), Effect.asVoid);
    });

  const answerNext = (index: number, exit: Exit.Exit<string, string>): Effect.Effect<void> =>
    Effect.andThen(loads.reaches(index), answer(index, exit));

  const query = freshQuery({
    runtime: Atom.runtime(Layer.empty),
    load,
    decorate: Atom.keepAlive,
  });

  return { loads, answer, answerNext, query };
});

const facts = Exit.succeed("facts");

const { Initial, Ready, Failure } = Data.taggedEnum<CanonicalQueryState<string, string>>();

const { DeclaredFailure, BoundaryFailure, Interrupted } =
  Data.taggedEnum<CanonicalQueryFailure<string>>();

it.effect.each([
  { own: "succeeds with equal facts", exit: facts, outcome: true },
  { own: "fails", exit: Exit.fail("unavailable"), outcome: false },
])("a strict fresh read ignores an older pending load when its own $own", ({ exit, outcome }) =>
  Effect.gen(function* () {
    const { loads, answer, answerNext, query } = yield* standInQuery;
    const registry = yield* openRegistry();
    registry.mount(query);
    yield* loads.reaches(1);
    const read = yield* Effect.forkChild(readFreshQuery({ registry, query }));
    yield* loads.reaches(2);
    yield* answer(1, facts);
    yield* answerNext(2, exit);
    expect(yield* Fiber.join(read)).toBe(outcome);
    expect(loads.current()).toBe(2);
  })
);

it.effect("each strict fresh read of an unmounted query reports how its own load ended", () =>
  Effect.gen(function* () {
    const { answerNext, query } = yield* standInQuery;
    const registry = yield* openRegistry();

    const outcomes = yield* Effect.forEach(
      [facts, facts, Exit.fail("unavailable"), facts, Exit.interrupt()],
      (exit, index) =>
        Effect.gen(function* () {
          const read = yield* Effect.forkChild(readFreshQuery({ registry, query }));
          yield* answerNext(index + 1, exit);

          return yield* Fiber.join(read);
        })
    );

    expect(outcomes).toStrictEqual([true, true, false, true, false]);
    expect(AsyncResult.value(registry.get(query))).toStrictEqual(Option.some("facts"));
  })
);

it.effect(
  "a strict fresh read ends as false when a refresh or another strict read replaces it",
  () =>
    Effect.gen(function* () {
      const { loads, answerNext, query } = yield* standInQuery;
      const registry = yield* openRegistry();
      const refreshed = yield* Effect.forkChild(readFreshQuery({ registry, query }));
      yield* loads.reaches(1);
      registry.refresh(query);
      expect(yield* Fiber.join(refreshed)).toBe(false);

      const replaced = yield* Effect.forkChild(readFreshQuery({ registry, query }));
      yield* loads.reaches(3);
      const latest = yield* Effect.forkChild(readFreshQuery({ registry, query }));
      expect(yield* Fiber.join(replaced)).toBe(false);
      yield* answerNext(4, facts);
      expect(yield* Fiber.join(latest)).toBe(true);
    })
);

it.effect("a strict fresh read ends as false with its query lifetime or registry", () =>
  Effect.gen(function* () {
    const { loads, answerNext, query } = yield* standInQuery;
    const retired = yield* openRegistry();
    const whenRetired = yield* Effect.forkChild(readFreshQuery({ registry: retired, query }));
    yield* loads.reaches(1);
    retireQueryLifetime(retired);
    expect(yield* Fiber.join(whenRetired)).toBe(false);
    expect(yield* readFreshQuery({ registry: retired, query })).toBe(false);
    expect(loads.current()).toBe(1);

    const disposed = AtomRegistry.make();
    const whenDisposed = yield* Effect.forkChild(readFreshQuery({ registry: disposed, query }));
    yield* loads.reaches(2);
    yield* scheduledAtomWork(disposed);
    disposed.dispose();
    expect(yield* Fiber.join(whenDisposed)).toBe(false);

    const registry = yield* openRegistry();
    const read = yield* Effect.forkChild(readFreshQuery({ registry, query }));
    yield* answerNext(3, facts);
    expect(yield* Fiber.join(read)).toBe(true);
  })
);

it.effect("a strict fresh read ends as false when its runtime cannot be built", () =>
  Effect.gen(function* () {
    const loads = yield* makeTally;
    const registry = yield* openRegistry();

    const query = freshQuery({
      runtime: Atom.runtime(Effect.fail("no runtime").pipe(Layer.effectDiscard)),
      load: loads.add,
    });

    expect(yield* readFreshQuery({ registry, query })).toBe(false);
    expect(loads.current()).toBe(0);
  })
);

it.effect("prepares a query once, rereads it on request and leaves a failure in the query", () =>
  Effect.gen(function* () {
    const report = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { loads, answer, answerNext, query } = yield* standInQuery;
    const registry = yield* openRegistry();

    const prepare = (
      mode: Parameters<typeof prepareQuery>[0]["options"]["mode"]
    ): Effect.Effect<void, Cause.UnknownError> =>
      Effect.tryPromise(() =>
        prepareQuery({ registry, query, options: { mode, signal: Option.none() } })
      );

    const shown = (): CanonicalQueryState<string, string> =>
      presentCanonicalQuery(registry.get(query));

    const settled = { waiting: false, refreshFailure: Option.none() };
    const first = yield* Effect.forkChild(prepare("cached"));
    yield* answerNext(1, facts);
    yield* Fiber.join(first);
    yield* prepare("cached");
    yield* prepare("display");
    expect(loads.current()).toBe(1);

    const fresh = yield* Effect.forkChild(prepare("fresh"));
    yield* answerNext(2, Exit.succeed("reread"));
    yield* Fiber.join(fresh);
    expect(shown()).toStrictEqual(Ready({ ...settled, value: "reread" }));

    yield* prepare("refresh-display");
    yield* loads.reaches(3);
    expect(shown()).toStrictEqual(Ready({ ...settled, value: "reread", waiting: true }));
    yield* answer(3, Exit.succeed("replaced"));
    const replaced = yield* atomReaches(registry, query, (result) => !result.waiting);
    expect(AsyncResult.value(replaced)).toStrictEqual(Option.some("replaced"));
    expect(report).not.toHaveBeenCalled();

    const failing = yield* Effect.forkChild(prepare("fresh"));
    yield* answerNext(4, Exit.fail("unavailable"));
    yield* Fiber.join(failing);
    expect(shown()).toStrictEqual(
      Ready({
        value: "replaced",
        waiting: false,
        refreshFailure: Option.some(DeclaredFailure({ error: "unavailable" })),
      })
    );
    expect(report).toHaveBeenCalledTimes(1);
  })
);

const defect = Cause.die(new Error("defect"));

const interruptedDefect = Cause.combine(Cause.interrupt(1), defect);

const earlier = Option.some(AsyncResult.success<string, string>("earlier"));

it.each<
  readonly [string, AsyncResult.AsyncResult<string, string>, CanonicalQueryState<string, string>]
>([
  ["an idle query", AsyncResult.initial(), Initial({ waiting: false })],
  ["a first read", AsyncResult.initial(true), Initial({ waiting: true })],
  [
    "a reread value",
    AsyncResult.success("facts", { waiting: true }),
    Ready({ value: "facts", waiting: true, refreshFailure: Option.none() }),
  ],
  [
    "a failed reread",
    AsyncResult.failure(Cause.fail("refused"), { previousSuccess: earlier, waiting: true }),
    Ready({
      value: "earlier",
      waiting: true,
      refreshFailure: Option.some(DeclaredFailure({ error: "refused" })),
    }),
  ],
  [
    "a declared error",
    AsyncResult.failure(Cause.fail("refused")),
    Failure({ failure: DeclaredFailure({ error: "refused" }), waiting: false }),
  ],
  [
    "a defect",
    AsyncResult.failure(defect, { waiting: true }),
    Failure({ failure: BoundaryFailure(), waiting: true }),
  ],
  [
    "an interruption",
    AsyncResult.failure(Cause.interrupt(1)),
    Failure({ failure: Interrupted(), waiting: false }),
  ],
  [
    "an interruption with a defect",
    AsyncResult.failure(interruptedDefect),
    Failure({ failure: BoundaryFailure(), waiting: false }),
  ],
  [
    "an interruption with a defect after a value",
    AsyncResult.failure(interruptedDefect, { previousSuccess: earlier }),
    Ready({
      value: "earlier",
      waiting: false,
      refreshFailure: Option.some(BoundaryFailure()),
    }),
  ],
])("presents %s", (_situation, result, state) => {
  expect(presentCanonicalQuery(result)).toStrictEqual(state);
});

it.effect("rereads a workspace query for a new display or focus only once it is stale", () =>
  Effect.gen(function* () {
    const loads = yield* makeTally;
    const registry = yield* openRegistry();
    const query = Atom.make(loads.add);

    const display = (): ReturnType<typeof revalidateWorkspaceQuery<number, never>> => {
      const view = revalidateWorkspaceQuery(query);
      registry.mount(view);

      return view;
    };

    const focus = Effect.suspend(() => {
      window.dispatchEvent(new Event("visibilitychange"));

      return scheduledAtomWork(registry);
    });

    const first = display();
    yield* loads.reaches(1);
    vi.mocked(Date.now).mockReturnValue(readAt + 4_999);
    display();
    yield* scheduledAtomWork(registry);
    yield* focus;
    expect(loads.current()).toBe(1);
    registry.refresh(first);
    yield* loads.reaches(2);

    vi.mocked(Date.now).mockReturnValue(readAt + 4_999 + 5_000);
    display();
    yield* loads.reaches(3);
    vi.mocked(Date.now).mockReturnValue(readAt + 4_999 + 10_000);
    yield* focus;
    expect(loads.current()).toBe(4);
  })
);

type StoredCategory = Readonly<{ id: string; label: string }>;

const category = (label: string): StoredCategory => ({
  id: "20000000-0000-4000-8000-000000000003",
  label,
});

const userReply = (
  timeZone: string,
  inline: Partial<Readonly<{ categories: ReadonlyArray<StoredCategory> }>> = {}
): Response =>
  Response.json({
    data: {
      id: "20000000-0000-4000-8000-000000000004",
      serviceMarket: "CO",
      locale: "es-CO",
      timeZone,
      trialPeriod: { startedAt: "2026-11-01T00:00:00.000Z", endsAt: "2026-11-08T00:00:00.000Z" },
      createdAt: "2026-11-01T00:00:00.000Z",
    },
    next: [],
    ...inline,
  });

const api = {
  reply: (_path: string): Effect.Effect<Response> => Effect.die(new Error("No reply arranged")),
};

const network = standInNetwork(({ request }) => api.reply(new URL(request.url).pathname));

const client = makeFidyClient({ apiOrigin, httpClient: network.layer });

const requestedPaths = (): ReadonlyArray<string> =>
  network.requests.map((request) => new URL(request.url).pathname);

const arrange = (reply: typeof api.reply): void => {
  network.requests.length = 0;
  api.reply = reply;
};

const hasSettled = (result: AsyncResult.AsyncResult<unknown, unknown>): boolean =>
  !AsyncResult.isInitial(result) && !result.waiting;

const labels = (
  result: Atom.Type<ReturnType<typeof workspaceCategoriesQuery>["view"]>
): ReadonlyArray<string> => AsyncResult.getOrThrow(result).data.map(({ label }) => label);

const timeZone = (result: Atom.Type<ReturnType<typeof workspaceProfileQuery>>): string =>
  AsyncResult.getOrThrow(result).data.timeZone;

it.effect("shows the profile and its inline Categories from one read of the User", () =>
  Effect.gen(function* () {
    arrange(() =>
      Effect.sync(() =>
        userReply("America/Bogota", {
          categories: [category(network.requests.length === 1 ? "Mercado" : "Compras")],
        })
      )
    );
    const registry = yield* openRegistry();
    const { source, view } = workspaceCategoriesQuery(client);
    registry.mount(workspaceProfileQuery(client));
    registry.mount(view);
    expect(labels(yield* atomReaches(registry, view, hasSettled))).toStrictEqual(["Mercado"]);
    expect(timeZone(registry.get(workspaceProfileQuery(client)))).toBe("America/Bogota");
    expect(requestedPaths()).toStrictEqual(["/user"]);

    registry.refresh(source);
    expect(labels(yield* atomReaches(registry, view, hasSettled))).toStrictEqual(["Compras"]);
    expect(requestedPaths()).toStrictEqual(["/user", "/user"]);
  })
);

it.effect("keeps prepared profile facts on screen until an explicit refresh has reread them", () =>
  Effect.gen(function* () {
    const asked = yield* makeTally;
    const reread = yield* Deferred.make<Response>();
    arrange(() => Effect.succeed(userReply("America/Bogota")));
    const profile = workspaceProfileQuery(client);
    const earlierVisit = yield* openRegistry();
    const value = yield* AtomRegistry.getResult(earlierVisit, profile);

    arrange(() => Effect.andThen(asked.add, Deferred.await(reread)));

    const registry = yield* openRegistry({
      initialValues: [workspaceMetadataInitialValue({ client, value, timestamp: readAt })],
    });

    retainPreparedWorkspaceMetadata({ client, registry });
    registry.mount(profile);
    yield* scheduledAtomWork(registry);
    expect(registry.get(profile)).toStrictEqual(AsyncResult.success(value, { timestamp: readAt }));
    expect(requestedPaths()).toStrictEqual([]);

    registry.refresh(profile);
    yield* asked.reaches(1);
    const refreshing = registry.get(profile);
    expect(timeZone(refreshing)).toBe("America/Bogota");
    expect(refreshing.waiting).toBe(true);
    yield* Deferred.succeed(reread, userReply("Asia/Tokyo"));
    expect(timeZone(yield* atomReaches(registry, profile, hasSettled))).toBe("Asia/Tokyo");
    expect(requestedPaths()).toStrictEqual(["/user"]);
  })
);

it.effect("rereads the User and then the Categories for a strict fresh read", () =>
  Effect.gen(function* () {
    const exchanges: Array<string> = [];
    arrange((path) =>
      Effect.gen(function* () {
        exchanges.push(`asked ${path}`);
        yield* Effect.yieldNow;
        exchanges.push(`answered ${path}`);

        return path === "/user"
          ? userReply("America/Bogota")
          : Response.json({ data: [category("Mercado")], next: [] });
      })
    );
    const registry = yield* openRegistry();
    const { view } = workspaceCategoriesQuery(client);
    registry.mount(view);
    expect(labels(yield* atomReaches(registry, view, hasSettled))).toStrictEqual(["Mercado"]);
    exchanges.length = 0;

    expect(yield* readFreshQuery({ registry, query: view })).toBe(true);
    expect(exchanges).toStrictEqual([
      "asked /user",
      "answered /user",
      "asked /categories",
      "answered /categories",
    ]);
  })
);

it.effect("keeps one pair of Categories queries per client while they are mounted", () =>
  Effect.gen(function* () {
    arrange(() =>
      Effect.succeed(userReply("America/Bogota", { categories: [category("Mercado")] }))
    );
    const registry = yield* openRegistry();
    const unheld = Atom.family((_key: string) => Atom.make(0));

    const mounted = yield* Effect.sync(() => {
      const { source, view } = workspaceCategoriesQuery(client);
      registry.mount(view);

      return {
        source: new WeakRef(source),
        view: new WeakRef(view),
        unheld: new WeakRef(unheld("key")),
      };
    });

    yield* atomReaches(registry, workspaceProfileQuery(client), hasSettled);
    yield* scheduledAtomWork(registry);
    Bun.gc(true);
    expect(mounted.unheld.deref()).toBeUndefined();
    const again = workspaceCategoriesQuery(client);
    expect(again.source === mounted.source.deref()).toBe(true);
    expect(again.view === mounted.view.deref()).toBe(true);

    vi.mocked(Date.now).mockReturnValue(readAt + 6_000);
    registry.mount(again.view);
    yield* scheduledAtomWork(registry);
    expect(labels(registry.get(again.view))).toStrictEqual(["Mercado"]);
    expect(requestedPaths()).toStrictEqual(["/user"]);
  })
);
