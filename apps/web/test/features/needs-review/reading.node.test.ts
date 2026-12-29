import { it } from "@effect/vitest";
import { type Cause, Deferred, Effect, Layer, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { ReviewWorkspaceQuery } from "@/features/needs-review/decisions";
import { reviewNavigationQuery } from "@/features/needs-review/navigation-query";
import { reviewWorkspaceQueries } from "@/features/needs-review/query";
import { reviewPageContextQuery } from "@/features/needs-review/source-context";
import { type FidyClient, makeFidyClient } from "@/transport/client";

const cleanup: Array<() => void> = [];

const wait = (milliseconds: number): Effect.Effect<void, Cause.UnknownError> =>
  Effect.asVoid(Effect.tryPromise(() => vi.advanceTimersByTimeAsync(milliseconds)));

const tab = { visibilityState: "visible" };

const pageReturns = (event: "focus" | "visibilitychange"): void => {
  window.dispatchEvent(new Event(event));
};

beforeEach(() => {
  vi.useFakeTimers({ now: 1_794_000_000_000 });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { Uint8Array }));
  vi.stubGlobal("document", tab);
  tab.visibilityState = "visible";
});

afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Reader = Readonly<{
  client: FidyClient;
  registry: AtomRegistry.AtomRegistry;
  requests: Array<string>;
  holdNext: () => () => void;
}>;

const makeReader = (): Reader => {
  const requests: Array<string> = [];
  const held: Array<Deferred.Deferred<void>> = [];
  const registry = AtomRegistry.make();
  cleanup.push(() => registry.dispose());

  const http = HttpClient.make((request, url) => {
    requests.push(`${url.pathname}${url.search}`);

    const data = url.pathname.endsWith("/context")
      ? { items: [] }
      : { pendingCount: 7, total: 9, items: [] };

    return Effect.forEach(held.splice(0), Deferred.await).pipe(
      Effect.as(HttpClientResponse.fromWeb(request, Response.json({ data, next: [] })))
    );
  });

  return {
    registry,
    requests,
    client: makeFidyClient({
      apiOrigin: "https://api.test.fidyapp.com",
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    }),
    holdNext: () => {
      const answer = Deferred.makeUnsafe<void>();
      held.push(answer);

      return () => Deferred.doneUnsafe(answer, Effect.void);
    },
  };
};

const workspace = "/ingestion/review-workspace";

const openPage = (client: FidyClient): ReviewWorkspaceQuery =>
  reviewWorkspaceQueries({ client, filter: "history", page: 50 }).active;

const pendingCount = (client: FidyClient): ReviewWorkspaceQuery =>
  reviewNavigationQuery({ client, selection: Option.none() });

it.live.each([
  {
    reading: "a workspace page",
    query: openPage,
    request: `${workspace}?status=history&offset=50`,
  },
  {
    reading: "the pending count",
    query: pendingCount,
    request: `${workspace}?limit=0&status=pending`,
  },
])("readers of $reading share one request, together or in succession", ({ query, request }) =>
  Effect.gen(function* () {
    const { client, registry, requests } = makeReader();
    const leave = [registry.mount(query(client)), registry.mount(query(client))];
    yield* wait(0);

    for (const unmount of leave) unmount();

    yield* wait(100);
    registry.mount(query(client));
    yield* wait(100);
    expect(requests).toEqual([request]);
  })
);

it.live("returning to the page rereads it unless a read is already in flight", () =>
  Effect.gen(function* () {
    const { client, registry, requests, holdNext } = makeReader();
    registry.mount(openPage(client));
    yield* wait(0);
    const answer = holdNext();
    pageReturns("focus");
    yield* wait(0);
    expect(requests).toHaveLength(2);
    pageReturns("focus");
    pageReturns("visibilitychange");
    yield* wait(0);
    expect(requests).toHaveLength(2);
    answer();
    yield* wait(0);
    expect(requests).toHaveLength(2);
    tab.visibilityState = "hidden";
    pageReturns("visibilitychange");
    yield* wait(0);
    expect(requests).toHaveLength(2);
    tab.visibilityState = "visible";
    pageReturns("visibilitychange");
    yield* wait(0);
    expect(requests).toHaveLength(3);
  })
);

it.live(
  "the pending count updates each minute while the page is visible and its registry lives",
  () =>
    Effect.gen(function* () {
      const { client, registry, requests } = makeReader();
      registry.mount(pendingCount(client));
      yield* wait(59_999);
      expect(requests).toHaveLength(1);
      yield* wait(1);
      expect(requests).toHaveLength(2);
      tab.visibilityState = "hidden";
      yield* wait(120_000);
      expect(requests).toHaveLength(2);
      tab.visibilityState = "visible";
      yield* wait(60_000);
      expect(requests).toHaveLength(3);
      registry.dispose();
      pageReturns("focus");
      yield* wait(120_000);
      expect(requests).toHaveLength(3);
    })
);

it.live("source context is requested once, and only for a page with items", () =>
  Effect.gen(function* () {
    const { client, registry, requests } = makeReader();

    const context = (ids: ReadonlyArray<string>): ReturnType<typeof reviewPageContextQuery> =>
      reviewPageContextQuery({ client, filter: "pending", page: 0, ids });

    registry.mount(context([]));
    yield* wait(0);
    expect(requests).toEqual([]);
    registry.mount(context(["one", "two"]));
    registry.mount(context(["one", "two"]));
    yield* wait(0);
    expect(requests).toEqual([`${workspace}/context?status=pending`]);
  })
);

it.live("navigation counts from the workspace page already open", () =>
  Effect.gen(function* () {
    const { client, registry, requests } = makeReader();
    registry.mount(openPage(client));
    yield* wait(0);

    const navigation = reviewNavigationQuery({
      client,
      selection: Option.some({ filter: "history", page: 50 }),
    });

    registry.mount(navigation);
    yield* wait(100);

    const { data } = registry.get(navigation).pipe(AsyncResult.value, Option.getOrThrow);

    expect(data.pendingCount).toBe(7);
    expect(requests).toHaveLength(1);
  })
);
