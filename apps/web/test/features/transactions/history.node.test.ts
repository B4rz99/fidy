import { it } from "@effect/vitest";
import {
  type Cause,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { HistoryCommand } from "@/features/transactions/history";
import {
  deriveCurrentMonthPeriod,
  presentTransactionRows,
} from "@/features/transactions/presentation";
import { transactionFirstPage, transactionPageInitialValue } from "@/features/transactions/query";
import { transactionRouteHistory } from "@/features/transactions/route-history";
import { observeContinuation } from "@/features/transactions/scroll-continuation";
import { type FidyClient, Transaction, TransactionId, makeFidyClient } from "@/transport/client";
import { readFreshQuery } from "@/transport/fresh-query";

const now = DateTime.makeUnsafe("2026-11-15T15:00:00.000Z");

const timeZone = "America/Bogota";

const uuid = (index: number): string =>
  `46000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const indexOf = (id: string): number => Number(id.slice(-12));

type Row = Readonly<{ index: number; occurredAt: string }>;

const rowIn = (index: number, month = "2026-11"): Row => ({
  index,
  occurredAt: `${month}-10T12:00:00.000Z`,
});

const facts = ({ index, occurredAt }: Row): typeof Transaction.Encoded => ({
  id: uuid(index),
  money: { amount: "12500.5", currency: "COP" },
  direction: "outflow",
  categoryId: uuid(900),
  occurredAt,
  createdAt: occurredAt,
  revision: 0,
});

type Answer = "ok" | "lost" | "missing" | "restarted";

type Server = Readonly<{
  http: HttpClient.HttpClient;
  rows: Array<Row>;
  lookups: Map<number, Row>;
  reads: Array<string>;
  next: (request: string) => (answer?: Answer) => void;
}>;

const makeServer = (known: ReadonlyArray<Row>, pageSize: number): Server => {
  const rows = [...known];
  const lookups = new Map(known.map((row) => [row.index, row]));
  const reads: Array<string> = [];
  const planned: Array<Readonly<{ request: string; answer: Deferred.Deferred<Answer> }>> = [];

  const pageOf = (query: URLSearchParams): number =>
    indexOf(query.get("cursor")?.split("|")[2] ?? uuid(1));

  const nameOf = ({ pathname, searchParams }: URL): string =>
    pathname === "/transactions"
      ? `${searchParams.get("from")?.slice(0, 7)} page ${pageOf(searchParams)}`
      : `Transaction ${indexOf(pathname)}`;

  const pageBody = (query: URLSearchParams, restarted: boolean): string => {
    const page = restarted ? 1 : pageOf(query);
    const from = query.get("from") ?? "";
    const to = query.get("to") ?? "";
    const month = rows.filter(({ occurredAt }) => occurredAt >= from && occurredAt < to);
    const cursor = `${from}|${from}|${uuid(page + 1)}|${rows.length}`;

    const following = {
      tool: "transactions.listTransactions",
      args: { query: { from, to, cursor } },
      hint: "Read the next page.",
    };

    return JSON.stringify({
      data: month.slice((page - 1) * pageSize, page * pageSize).map(facts),
      next: month.length > page * pageSize ? [following] : [],
      restarted: restarted || undefined,
    });
  };

  const lookupBody = (index: number): Option.Option<string> =>
    Option.map(Option.fromUndefinedOr(lookups.get(index)), (row) =>
      JSON.stringify({
        data: {
          ...facts(row),
          presentation: { kind: "independent" },
          reconciliation: { kind: "independent" },
          sources: [],
        },
        next: [],
      })
    );

  const respond = (url: URL, answer: Answer): Response => {
    if (answer === "lost") return Response.json({}, { status: 503 });

    const body =
      url.pathname === "/transactions"
        ? Option.some(pageBody(url.searchParams, answer === "restarted"))
        : lookupBody(indexOf(url.pathname));

    return Option.match(answer === "missing" ? Option.none() : body, {
      onNone: () =>
        Response.json(
          { error: { code: "not_found", message: "Missing." }, next: [] },
          { status: 404 }
        ),
      onSome: (json) => new Response(json, { headers: { "content-type": "application/json" } }),
    });
  };

  return {
    rows,
    lookups,
    reads,
    http: HttpClient.make((request, url) => {
      const name = nameOf(url);
      const index = planned.findIndex((plan) => plan.request === name);
      reads.push(name);

      return Effect.forEach(index < 0 ? [] : planned.splice(index, 1), (plan) =>
        Deferred.await(plan.answer)
      ).pipe(
        Effect.map(([answer = "ok"]) => HttpClientResponse.fromWeb(request, respond(url, answer)))
      );
    }),
    next: (request) => {
      const answer = Deferred.makeUnsafe<Answer>();
      planned.push({ request, answer });

      return (told = "ok") => Deferred.doneUnsafe(answer, Effect.succeed(told));
    },
  };
};

const cleanup: Array<() => void> = [];

const wait = (milliseconds: number): Effect.Effect<void, Cause.UnknownError> =>
  Effect.asVoid(Effect.tryPromise(() => vi.advanceTimersByTimeAsync(milliseconds)));

beforeEach(() => {
  vi.useFakeTimers({ now: DateTime.toEpochMillis(now) });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { Uint8Array }));
  vi.stubGlobal("document", { visibilityState: "visible" });
});

afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const makeRegistry = (): AtomRegistry.AtomRegistry => {
  const registry = AtomRegistry.make();
  cleanup.push(() => registry.dispose());

  return registry;
};

const clientOf = ({ http }: Server): FidyClient =>
  makeFidyClient({
    apiOrigin: "https://api.test.fidyapp.com",
    httpClient: Layer.succeed(HttpClient.HttpClient, http),
  });

const shownIn = (
  query: Readonly<{ data: ReadonlyArray<Readonly<{ id: string }>> }>
): ReadonlyArray<number> => query.data.map(({ id }) => indexOf(id));

const november = (): ReturnType<typeof deriveCurrentMonthPeriod> =>
  deriveCurrentMonthPeriod({ now: DateTime.makeUnsafe("2026-11-20T00:00:00Z"), timeZone });

it.live("a first page handed over at startup serves its client and month until refreshed", () =>
  Effect.gen(function* () {
    const server = makeServer([rowIn(1), rowIn(2, "2026-10")], 25);
    const client = clientOf(server);
    const registry = makeRegistry();
    const data = [yield* Schema.decodeEffect(Transaction)(facts(rowIn(7)))];
    const page = { ...november(), page: { data, next: [] } };

    const [slot, value] = transactionPageInitialValue({
      client,
      page,
      timestamp: DateTime.toEpochMillis(now),
    });

    registry.set(slot, value);
    yield* wait(450);
    const query = transactionFirstPage({ client, period: november() });
    registry.mount(query);
    yield* wait(0);
    expect(shownIn(yield* AtomRegistry.getResult(registry, query))).toEqual([7]);
    expect(server.reads).toEqual([]);

    const october = deriveCurrentMonthPeriod({
      now: DateTime.makeUnsafe("2026-10-20T00:00:00Z"),
      timeZone,
    });

    const others = [
      transactionFirstPage({ client, period: october }),
      transactionFirstPage({ client: clientOf(server), period: november() }),
    ];

    for (const other of others) registry.mount(other);
    yield* wait(0);

    const shown = yield* Effect.forEach(others, (other) => AtomRegistry.getResult(registry, other));

    expect(shown.map(shownIn)).toEqual([[2], [1]]);
    registry.refresh(query);
    yield* wait(0);
    expect(shownIn(yield* AtomRegistry.getResult(registry, query))).toEqual([1]);
    expect(server.reads).toEqual(["2026-10 page 1", "2026-11 page 1", "2026-11 page 1"]);
  })
);

type History = Omit<Server, "http"> &
  Readonly<{
    registry: AtomRegistry.AtomRegistry;
    route: ReturnType<typeof transactionRouteHistory>;
    act: (command: HistoryCommand) => void;
    state: () => Atom.Type<ReturnType<typeof transactionRouteHistory>["state"]>;
    shown: () => ReadonlyArray<number>;
    refreshFailed: () => boolean;
  }>;

const openHistory = (server: Server, transaction = 0): History => {
  const registry = makeRegistry();

  const route = transactionRouteHistory({
    client: clientOf(server),
    search: transaction === 0 ? {} : { transaction: TransactionId.make(uuid(transaction)) },
    timeZone,
    now,
    initialPages: 1,
  });

  registry.mount(route.state);
  registry.mount(route.action);
  const state = (): ReturnType<History["state"]> => registry.get(route.state);

  return {
    ...server,
    registry,
    route,
    state,
    act: (command) => registry.set(route.action, command),
    shown: (): ReadonlyArray<number> => {
      const { query } = state();

      return Predicate.isTagged(query, "Ready") ? shownIn(query.value) : [];
    },
    refreshFailed: (): boolean => {
      const { query } = state();

      return Predicate.isTagged(query, "Ready") && Option.isSome(query.refreshFailure);
    },
  };
};

const november23 = Array.from({ length: 23 }, (_, index) => rowIn(index + 1));

it.live.each([
  { target: 20, location: "Located" },
  { target: 21, location: "BoundReached" },
])("looking for the Transaction on page $target by itself ends $location", ({ target, location }) =>
  Effect.gen(function* () {
    const history = openHistory(makeServer(november23, 1), target);
    yield* wait(0);
    expect(history.state()).toMatchObject({ location, loadedPages: 20, continuation: "available" });
    history.act(history.state().more);
    yield* wait(0);
    expect(history.state()).toMatchObject({ location: "Located", loadedPages: 21 });
    expect(history.reads).toHaveLength(22);
    expect(history.reads.at(-1)).toBe("2026-11 page 21");
  })
);

it.live("a request for more loads one page, and a failed page can be retried once", () =>
  Effect.gen(function* () {
    const history = openHistory(makeServer(november23.slice(0, 5), 1), 1);
    yield* wait(0);
    history.reads.length = 0;
    const { more } = history.state();
    history.act(more);
    history.act(more);
    yield* wait(0);
    history.act(more);
    yield* wait(0);
    expect(history.reads).toEqual(["2026-11 page 2"]);
    history.next("2026-11 page 3")("lost");
    history.act(history.state().more);
    yield* wait(0);
    expect(history.state()).toMatchObject({ continuation: "failure", location: "Located" });
    expect(history.shown()).toEqual([1, 2]);
    const { retry } = history.state();
    history.act(retry);
    history.act(retry);
    yield* wait(0);
    expect(history.shown()).toEqual([1, 2, 3]);
    expect(history.reads).toEqual(["2026-11 page 2", "2026-11 page 3", "2026-11 page 3"]);
  })
);

it.live("an opened Transaction is looked up before its month in the User's time zone", () =>
  Effect.gen(function* () {
    const lateOnTheLastDay = { index: 1, occurredAt: "2026-10-01T04:30:00.000Z" };
    const server = makeServer([lateOnTheLastDay], 1);
    const answer = server.next("Transaction 1");
    const history = openHistory(server, 1);
    yield* wait(0);
    expect(history.reads).toEqual(["Transaction 1"]);
    answer();
    yield* wait(0);
    expect(history.reads).toEqual(["Transaction 1", "2026-09 page 1"]);
    expect(history.state().location).toBe("Located");
    expect(DateTime.formatIso(history.state().period.to)).toBe("2026-10-01T05:00:00.000Z");
  })
);

it.live("a reset follows the Transaction to its new identity and month", () =>
  Effect.gen(function* () {
    const history = openHistory(makeServer([rowIn(1), rowIn(2, "2026-10")], 1), 1);
    yield* wait(0);
    expect(history.state().location).toBe("Located");
    history.reads.length = 0;
    history.lookups.set(1, rowIn(2, "2026-10"));
    const answer = history.next("Transaction 1");
    history.act("reset");
    yield* wait(0);
    expect(history.state().location).toBe("Locating");
    expect(history.shown()).toEqual([1]);
    answer();
    yield* wait(0);
    expect(history.state().location).toBe("Located");
    expect(history.state().locate).toEqual(Option.some(uuid(2)));
    expect(history.shown()).toEqual([2]);
    expect(history.reads).toEqual(["Transaction 1", "2026-10 page 1"]);
  })
);

it.live.each(["lost", "missing"] as const)(
  "a lookup that ends %s is a failure to retry",
  (answer) =>
    Effect.gen(function* () {
      const server = makeServer([rowIn(1), rowIn(2)], 2);
      server.next("Transaction 2")(answer);
      const history = openHistory(server, 2);
      yield* wait(0);
      expect(history.state().location).toBe("LookupFailed");
      history.act(history.state().retry);
      yield* wait(0);
      expect(history.state().location).toBe("Located");
      history.next("Transaction 2")(answer);
      history.act("reset");
      yield* wait(0);
      expect(history.state().location).toBe("LookupFailed");
      expect(history.shown()).toEqual([1, 2]);
      expect(history.refreshFailed()).toBe(true);
      history.reads.length = 0;
      history.act(history.state().retry);
      yield* wait(0);
      expect(history.state().location).toBe("Located");
      expect(history.refreshFailed()).toBe(false);
      expect(history.reads).toEqual(["Transaction 2", "2026-11 page 1"]);
    })
);

it.live("after a reset, returning to the page rereads only data over five seconds old", () =>
  Effect.gen(function* () {
    const history = openHistory(makeServer([rowIn(1)], 1));
    yield* wait(0);
    history.act("reset");
    yield* wait(4900);
    history.reads.length = 0;
    window.dispatchEvent(new Event("visibilitychange"));
    yield* wait(200);
    expect(history.reads).toEqual([]);
    window.dispatchEvent(new Event("visibilitychange"));
    yield* wait(0);
    expect(history.reads).toEqual(["2026-11 page 1"]);
  })
);

it.live("a strict reread waits for its own read, also after pages were refreshed or reset", () =>
  Effect.gen(function* () {
    const history = openHistory(makeServer(november23.slice(0, 5), 1));

    const strictReread = Effect.fnUntraced(function* (answer: Answer) {
      history.reads.length = 0;
      const tell = history.next("2026-11 page 1");

      const reread = yield* Effect.forkChild(
        readFreshQuery({ registry: history.registry, query: history.route.firstPage })
      );

      yield* wait(0);
      expect(history.reads).toEqual(["2026-11 page 1"]);
      expect(reread.pollUnsafe()).toBeUndefined();
      tell(answer);
      yield* wait(0);

      return yield* Fiber.join(reread);
    });

    yield* wait(0);
    expect(yield* strictReread("ok")).toBe(true);
    history.act(history.state().more);
    yield* wait(0);
    history.reads.length = 0;
    history.act("refresh-pages");
    yield* wait(0);
    expect(history.reads).toEqual(["2026-11 page 2"]);
    expect(yield* strictReread("ok")).toBe(true);
    history.reads.length = 0;
    const answerRefresh = history.next("2026-11 page 1");
    history.act("refresh");
    yield* wait(1);
    answerRefresh();
    yield* wait(0);
    expect(history.reads).toEqual(["2026-11 page 1", "2026-11 page 2"]);
    history.reads.length = 0;
    history.act("reset");
    yield* wait(0);
    expect(history.reads).toEqual(["2026-11 page 1"]);
    expect(yield* strictReread("ok")).toBe(true);
    expect(yield* strictReread("lost")).toBe(false);
  })
);

it.live("a restarted history stays in view until as many pages were read again", () =>
  Effect.gen(function* () {
    const history = openHistory(makeServer(november23.slice(0, 6), 2));
    yield* wait(0);
    history.act(history.state().more);
    yield* wait(0);
    expect(history.shown()).toEqual([1, 2, 3, 4]);
    history.rows.splice(0, 6, rowIn(7), rowIn(1), rowIn(8));
    history.next("2026-11 page 3")("restarted");
    const answer = history.next("2026-11 page 2");
    history.act(history.state().more);
    yield* wait(0);
    expect(history.shown()).toEqual([1, 2, 3, 4]);
    answer();
    yield* wait(0);
    expect(history.shown()).toEqual([7, 1, 8]);
    expect(history.state().continuation).toBe("complete");
  })
);

it.each([
  {
    moment: "during a daylight saving change",
    zone: "America/New_York",
    at: "2026-03-20T12:00:00Z",
    from: "2026-03-01T05:00:00.000Z",
    to: "2026-04-01T04:00:00.000Z",
  },
  {
    moment: "in the last local minute of the year",
    zone: timeZone,
    at: "2027-01-01T04:59:00Z",
    from: "2026-12-01T05:00:00.000Z",
    to: "2027-01-01T05:00:00.000Z",
  },
])("the current month runs between local midnights $moment", ({ zone, at, from, to }) => {
  const period = deriveCurrentMonthPeriod({ now: DateTime.makeUnsafe(at), timeZone: zone });
  expect([period.from, period.to].map(DateTime.formatIso)).toEqual([from, to]);
});

it("a row shows its Category, Counterparty, signed Money and local date", () => {
  const spent = { ...facts(rowIn(1)), occurredAt: "2026-07-21T03:00:00.000Z" };

  const transactions = [
    { ...spent, counterparty: "Panadería Real" },
    {
      ...spent,
      direction: "inflow" as const,
      money: { amount: "1.234", currency: "KWD" as const },
    },
  ].map((encoded) => Schema.decodeSync(Transaction)(encoded));

  const rows = presentTransactionRows({
    transactions,
    categories: [
      { id: uuid(901), label: "Transporte" },
      { id: uuid(900), label: "Mercado" },
    ],
    counterpartyFallback: "Sin contraparte",
    locale: "es-CO",
    timeZone,
  });

  const shared = {
    categoryLabel: "Mercado",
    dateLabel: "20 de julio de 2026",
    occurredOnText: "20-07-2026",
  };

  const amountAndCode = (text: string): string =>
    `${text.replaceAll(/[^\d.,-]/gu, "")} ${text.replaceAll(/[^A-Z]/gu, "")}`;

  expect(rows.map((row) => ({ ...row, moneyText: amountAndCode(row.moneyText) }))).toMatchObject([
    {
      ...shared,
      counterpartyLabel: "Panadería Real",
      transactionTypeLabel: "Gasto",
      moneyText: "-12.500,50 COP",
    },
    {
      ...shared,
      counterpartyLabel: "Sin contraparte",
      transactionTypeLabel: "Ingreso",
      moneyText: "1,234 KWD",
    },
  ]);
});

type Sight = ReadonlyArray<Readonly<{ isIntersecting: boolean }>>;

type Watch = Readonly<{
  see: (...visible: ReadonlyArray<boolean>) => void;
  watched: Set<HTMLElement>;
  onMore: () => void;
  close: () => void;
  element: HTMLElement;
}>;

const watchEnd = (): Watch => {
  const watched = new Set<HTMLElement>();
  const callbacks: Array<(entries: Sight) => void> = [];

  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Sight) => void) {
        callbacks.push(callback);
      }

      readonly observe = (element: HTMLElement): void => {
        watched.add(element);
      };

      readonly disconnect = (): void => watched.clear();
    }
  );

  vi.stubGlobal("HTMLElement", class {});
  const element = new HTMLElement();
  const onMore = vi.fn<() => void>();

  return {
    watched,
    onMore,
    element,
    close: observeContinuation({ element, onMore }),
    see: (...visible): void => {
      for (const callback of callbacks) {
        callback(visible.map((isIntersecting) => ({ isIntersecting })));
      }
    },
  };
};

it("reaching the end of the list asks for more once and stops observing", () => {
  const end = watchEnd();
  end.see();
  end.see(false, false);
  expect(end.onMore).not.toHaveBeenCalled();
  expect([...end.watched]).toEqual([end.element]);
  end.see(false, true, false);
  end.see(true);
  expect(end.onMore).toHaveBeenCalledOnce();
  expect(end.watched.size).toBe(0);
});

it("a closed list ignores a late observation", () => {
  const end = watchEnd();
  end.close();
  end.see(true);
  expect(end.onMore).not.toHaveBeenCalled();
  expect(end.watched.size).toBe(0);
});
