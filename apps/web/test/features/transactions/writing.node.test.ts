import { it } from "@effect/vitest";
import { type Cause, DateTime, Deferred, Effect, Layer, Option, Predicate, Schema } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { CaptureDraft } from "@/features/transactions/capture-draft";
import {
  type TransactionCaptureTask,
  makeTransactionCapture,
} from "@/features/transactions/capture-task";
import {
  type TransactionCorrections,
  transactionCorrections,
} from "@/features/transactions/corrections";
import type { HistoryState } from "@/features/transactions/history";
import { deriveCurrentMonthPeriod } from "@/features/transactions/presentation";
import { transactionPageInitialValue } from "@/features/transactions/query";
import { transactionRouteHistory } from "@/features/transactions/route-history";
import { Category, type FidyClient, TransactionId, makeFidyClient } from "@/transport/client";
import { workspaceCategoriesQuery } from "@/transport/workspace-query";

const now = DateTime.makeUnsafe("2026-11-15T15:00:00.000Z");

const timeZone = "America/Bogota";

const uuid = (index: number): string =>
  `46000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const idOf = (index: number): TransactionId => TransactionId.make(uuid(index));

const groceries = Schema.decodeSync(Category)({ id: uuid(900), label: "Mercado" });

type Row = Readonly<{ id: string; revision: number; listed: boolean }>;

const dataJson = (data: string): string => `{"data":${data},"next":[]}`;

const factsJson = ({ id, revision }: Pick<Row, "id" | "revision">): string =>
  JSON.stringify({
    id,
    money: { amount: "1000", currency: "COP" },
    direction: "outflow",
    categoryId: groceries.id,
    occurredAt: "2026-11-10T12:00:00.000Z",
    createdAt: "2026-11-10T12:00:00.000Z",
    revision,
    presentation: { kind: "independent" },
    reconciliation: { kind: "independent" },
    sources: [],
  });

const userJson = JSON.stringify({
  data: {
    id: uuid(800),
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone,
    createdAt: "2026-08-01T00:00:00Z",
    trialPeriod: { startedAt: "2026-08-01T00:00:00Z", endsAt: "2026-08-08T00:00:00Z" },
  },
  categories: [groceries],
  next: [],
});

const refusals = { validation_failed: 400, not_found: 404, rate_limited: 429 } as const;

type Refusal = keyof typeof refusals;

type Answer = "ok" | "lost" | "garbled" | Refusal;

const responseJson = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

const answered = (body: string, answer: Answer): Response => {
  if (answer === "lost") return responseJson("{}", 503);

  if (answer === "garbled") return responseJson(dataJson("{}"));

  if (answer === "ok") return responseJson(body);

  return responseJson(
    JSON.stringify({ error: { code: answer, message: "Refused.", fields: [] }, next: [] }),
    refusals[answer]
  );
};

const Sent = Schema.fromJsonString(
  Schema.Struct({
    transactions: Schema.Struct({ id: Schema.String }).pipe(Schema.Array, Schema.optionalKey),
    changes: Schema.Struct({ occurredAt: Schema.optionalKey(Schema.String) }).pipe(
      Schema.optionalKey
    ),
  })
);

const pageSize = 2;

type Server = Readonly<{
  http: HttpClient.HttpClient;
  rows: Map<number, Row>;
  writes: Array<string>;
  reads: Array<string>;
  next: (request: string) => (answer?: Answer) => void;
}>;

const indexOf = (id: string): number => Number(id.slice(-12));

const named = (sent: string): string =>
  sent.replaceAll(/46000000[0-9-]{28}/gu, (id) => `t${indexOf(id)}`).trim();

const makeServer = (revisions: ReadonlyArray<number>): Server => {
  const rows = new Map(
    revisions.map((revision, index): [number, Row] => [
      index + 1,
      { id: uuid(index + 1), revision, listed: true },
    ])
  );

  const writes: Array<string> = [];
  const reads: Array<string> = [];
  const planned: Array<Readonly<{ request: string; answer: Deferred.Deferred<Answer> }>> = [];

  const nextAnswer = (request: string): Effect.Effect<Answer> => {
    const index = planned.findIndex((plan) => plan.request === request);

    return index < 0
      ? Effect.succeed("ok")
      : Effect.map(
          Effect.forEach(planned.splice(index, 1), ({ answer }) => Deferred.await(answer)),
          ([answer = "ok"]) => answer
        );
  };

  const pageJson = (query: URLSearchParams): string => {
    const page = Number(query.get("cursor")?.split("|").at(-1) ?? 1);
    const listed = [...rows.values()].filter((row) => row.listed);
    const shown = listed.slice((page - 1) * pageSize, page * pageSize);
    const instant = "2026-11-10T12:00:00.000Z";
    const cursor = `${instant}|${instant}|${uuid(page)}|${page + 1}`;

    const following = {
      tool: "transactions.listTransactions",
      args: { query: { from: query.get("from"), to: query.get("to"), cursor } },
      hint: "Read the next page.",
    };

    return `{"data":[${shown.map(factsJson).join()}],"next":${JSON.stringify(
      listed.length > page * pageSize ? [following] : []
    )}}`;
  };

  const nameOf = ({ pathname, searchParams }: URL): string => {
    if (pathname === "/user" || pathname === "/categories") return pathname.slice(1);

    return pathname === "/transactions"
      ? `page ${searchParams.get("cursor")?.split("|").at(-1) ?? 1}`
      : `Transaction ${indexOf(pathname)}`;
  };

  const readJson = ({ pathname, searchParams }: URL): Option.Option<string> => {
    if (pathname === "/user") return Option.some(userJson);

    if (pathname === "/categories") return Option.some(dataJson(JSON.stringify([groceries])));

    if (pathname === "/transactions") return Option.some(pageJson(searchParams));

    return Option.map(Option.fromUndefinedOr(rows.get(indexOf(pathname))), (row) =>
      dataJson(factsJson(row))
    );
  };

  const correct = (single: number, { transactions, changes }: typeof Sent.Type): string => {
    const corrected = (index: number): string => {
      const revision = (rows.get(index)?.revision ?? 0) + 1;
      const row = { id: uuid(index), revision, listed: changes?.occurredAt === undefined };
      rows.set(index, row);

      return factsJson(row);
    };

    if (transactions === undefined) return dataJson(corrected(single));

    for (const { id } of transactions) corrected(indexOf(id));

    return dataJson(`{"updated":${transactions.length}}`);
  };

  const apply = (method: string, path: string, body: string): string => {
    const index = indexOf(path);

    if (method === "DELETE") {
      rows.delete(index);

      return dataJson(`"${uuid(index)}"`);
    }

    return path === "/transactions"
      ? dataJson(factsJson({ id: uuid(700), revision: 0 }))
      : correct(index, Schema.decodeSync(Sent)(body));
  };

  const respond = (
    request: HttpClientRequest.HttpClientRequest,
    url: URL
  ): Effect.Effect<Response> => {
    if (request.method === "GET") {
      reads.push(nameOf(url));

      return Effect.map(nextAnswer(nameOf(url)), (answer) =>
        Option.match(readJson(url), {
          onNone: () => answered("", answer === "ok" ? "not_found" : answer),
          onSome: (body) => answered(body, answer),
        })
      );
    }

    const body = Predicate.isTagged(request.body, "Uint8Array")
      ? new TextDecoder().decode(request.body.body)
      : "";

    writes.push(named(`${request.method} ${url.pathname} ${body}`));

    return Effect.map(nextAnswer("write"), (answer) => {
      if (answer in refusals) return answered("", answer);
      const written = apply(request.method, url.pathname, body);

      return answer === "ok" && url.pathname === "/transactions"
        ? responseJson(written, 201)
        : answered(written, answer);
    });
  };

  return {
    rows,
    writes,
    reads,
    http: HttpClient.make((request, url) =>
      Effect.map(respond(request, url), (response) => HttpClientResponse.fromWeb(request, response))
    ),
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
});

afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Connection = Readonly<{
  client: FidyClient;
  registry: AtomRegistry.AtomRegistry;
  started: () => boolean;
}>;

const connect = (http: HttpClient.HttpClient): Connection => {
  const started = vi.fn((): HttpClient.HttpClient => http);
  const registry = AtomRegistry.make();
  cleanup.push(() => registry.dispose());

  return {
    registry,
    started: () => started.mock.calls.length > 0,
    client: makeFidyClient({
      apiOrigin: "https://api.test.fidyapp.com",
      httpClient: Layer.effect(HttpClient.HttpClient, Effect.sync(started)),
    }),
  };
};

const draft: CaptureDraft = {
  currency: "COP",
  amount: "12.500,50",
  counterparty: " Panadería Real ",
  notes: "",
  categoryId: groceries.id,
  occurredOn: "2026-11-10",
  direction: "outflow",
};

type Capture = Omit<Server, "http"> &
  Readonly<{
    task: () => TransactionCaptureTask;
    standing: () => ReadonlyArray<string>;
    submit: () => void;
    told: Array<string>;
  }>;

const openCapture = (initial: CaptureDraft): Capture => {
  const { http, ...server } = makeServer([]);
  const { client, registry } = connect(http);
  const resource = makeTransactionCapture({ client, initial, timeZone });
  const told: Array<string> = [];
  registry.mount(resource);
  const task = (): TransactionCaptureTask => registry.get(resource);
  const stored = (): string => (Option.isSome(task().created) ? "stored" : "missing");

  return {
    ...server,
    task,
    told,
    standing: (): ReadonlyArray<string> => {
      const { saving, uncertain, rejected, invalid, locked } = task();

      return Object.entries({ saving, uncertain, rejected, invalid, locked }).flatMap(
        ([name, holds]) => (holds ? [name] : [])
      );
    },
    submit: (): void =>
      task().submit({
        categories: [groceries],
        invalidate: () => {
          told.push(`other data: ${stored()}`);
          throw new Error("invalidation defect");
        },
        onCreated: ({ id }) => {
          told.push(`page: ${stored()} ${named(id)}`);
          throw new Error("page defect");
        },
      }),
  };
};

const created =
  'POST /transactions {"money":{"amount":"12500.5","currency":"COP"},"counterparty":"Panadería Real","direction":"outflow","categoryId":"t900","occurredAt":"2026-11-10T05:00:00.000Z"}';

it.live("keeps a created Transaction before telling anyone, whatever the listeners do", () =>
  Effect.gen(function* () {
    const capture = openCapture(draft);
    capture.submit();
    expect(capture.standing()).toEqual([]);
    cleanup.push(capture.task().mount());
    capture.submit();
    expect(capture.standing()).toEqual(["saving", "locked"]);
    yield* wait(0);
    capture.submit();
    yield* wait(0);
    expect(capture.told).toEqual(["other data: stored", "page: stored t700"]);
    expect(capture.standing()).toEqual(["locked"]);
    expect(capture.writes).toEqual([created]);
  })
);

it.live("closing during a create leaves its outcome uncertain for the next mount", () =>
  Effect.gen(function* () {
    const capture = openCapture(draft);
    const close = capture.task().mount();
    const answer = capture.next("write");
    capture.submit();
    yield* wait(0);
    close();
    cleanup.push(capture.task().mount());
    answer();
    yield* wait(0);
    capture.submit();
    yield* wait(0);
    expect(capture.told).toEqual([]);
    expect(capture.standing()).toEqual(["uncertain", "locked"]);
    expect(capture.task().draft).toEqual(draft);
    expect(capture.writes).toHaveLength(1);
  })
);

it.live.each([
  { flaw: "an amount of zero", wrong: { ...draft, amount: "0" } },
  { flaw: "a day that does not exist", wrong: { ...draft, occurredOn: "2026-02-30" } },
])("$flaw sends nothing until it is fixed, and then one create", ({ wrong }) =>
  Effect.gen(function* () {
    const capture = openCapture(wrong);
    cleanup.push(capture.task().mount());
    capture.submit();
    yield* wait(0);
    expect(capture.standing()).toEqual(["invalid"]);
    expect(capture.writes).toEqual([]);
    capture.task().change(draft);
    capture.submit();
    capture.submit();
    yield* wait(0);
    expect(capture.writes).toEqual([created]);
  })
);

const refusedWrites = ["validation_failed", "not_found", "rate_limited"] as const;

it.live.each(refusedWrites)("a create refused with %s keeps the draft for another try", (refusal) =>
  Effect.gen(function* () {
    const capture = openCapture({ ...draft, notes: "Pan" });
    cleanup.push(capture.task().mount());
    capture.next("write")(refusal);
    capture.submit();
    yield* wait(0);
    expect(capture.standing()).toEqual(["rejected"]);
    expect(capture.task().draft).toEqual({ ...draft, notes: "Pan" });
    capture.task().change(draft);
    capture.submit();
    yield* wait(0);
    expect(capture.writes).toHaveLength(2);
    expect(capture.writes[1]).toBe(created);
    expect(Option.isSome(capture.task().created)).toBe(true);
  })
);

it.live.each(["garbled", "lost"] as const)(
  "a create whose answer is %s stays uncertain",
  (answer) =>
    Effect.gen(function* () {
      const capture = openCapture(draft);
      cleanup.push(capture.task().mount());
      capture.next("write")(answer);
      capture.submit();
      yield* wait(0);
      capture.task().change({ ...draft, amount: "1" });
      capture.submit();
      yield* wait(0);
      expect(capture.standing()).toEqual(["uncertain", "locked"]);
      expect(capture.task().draft).toEqual(draft);
      expect(capture.task().attempt).toEqual(Option.some(draft));
      expect(capture.told).toEqual([]);
      expect(capture.writes).toHaveLength(1);
    })
);

type Ledger = Omit<Server, "http"> &
  Readonly<{
    started: () => boolean;
    refresh: (query: "history" | "categories") => void;
    view: () => TransactionCorrections;
    history: () => HistoryState;
    shown: () => ReadonlyArray<string>;
    more: () => void;
    statuses: Array<string>;
    saved: Array<string>;
    correct: (target: Target, view?: TransactionCorrections) => void;
  }>;

type Target = Readonly<{
  records: ReadonlyArray<readonly [index: number, revision: number]>;
  origin: "inline" | "editor" | "bulk";
  changes: Parameters<TransactionCorrections["submit"]>[0]["changes"];
}>;

const renamed: Target = {
  records: [[1, 2]],
  origin: "editor",
  changes: { counterparty: "Nueva" },
};

const month = deriveCurrentMonthPeriod({ now, timeZone });

const openLedger = Effect.fnUntraced(function* (...revisions: ReadonlyArray<number>) {
  const { http, ...server } = makeServer(revisions);
  const { client, registry, started } = connect(http);
  const categories = workspaceCategoriesQuery(client).view;

  if (revisions.length === 0) {
    const page = { ...month, page: { data: [], next: [] } };

    const [slot, value] = transactionPageInitialValue({
      client,
      page,
      timestamp: DateTime.toEpochMillis(now),
    });

    registry.set(slot, value);
  } else registry.mount(categories);

  const route = transactionRouteHistory({ client, search: {}, timeZone, now, initialPages: 1 });
  const statuses: Array<string> = [];
  const saved: Array<string> = [];

  const reference = ({ id, revision }: Readonly<{ id: string; revision: number }>): string =>
    `${named(id)}@${revision}`;

  const corrections = transactionCorrections({
    client,
    firstPage: route.firstPage,
    categories,
    history: route.state,
    historyAction: route.action,
    saved: (transactions) => saved.push(transactions.map(reference).join(" ")),
  });

  registry.mount(route.state);
  registry.mount(route.action);
  registry.subscribe(corrections, ({ status }) => {
    if (status !== (statuses.at(-1) ?? "idle")) statuses.push(status);
  });
  const view = (): TransactionCorrections => registry.get(corrections);
  const history = (): HistoryState => registry.get(route.state);

  const ledger: Ledger = {
    ...server,
    started,
    refresh: (query) =>
      query === "history" ? registry.set(route.action, "refresh") : registry.refresh(categories),
    view,
    history,
    statuses,
    saved,
    shown: () => {
      const { query } = history();

      return Predicate.isTagged(query, "Ready") ? query.value.data.map(reference) : [];
    },
    more: () => registry.set(route.action, history().more),
    correct: ({ records, origin, changes }, from = view()): void => {
      const transactions = records.map(([index, revision]) => ({ id: idOf(index), revision }));
      const [transaction = { id: idOf(0), revision: 0 }] = transactions;
      from.submit(
        origin === "bulk"
          ? { kind: "bulk", transactions, changes }
          : { kind: "single", origin, transaction, changes }
      );
    },
  };

  yield* wait(0);

  return ledger;
});

const openMounted = (
  ...revisions: ReadonlyArray<number>
): Effect.Effect<Ledger, Cause.UnknownError> =>
  Effect.tap(openLedger(...revisions), (ledger) => {
    cleanup.push(ledger.view().mount());

    return Effect.void;
  });

const renamedOnce =
  'PUT /transactions/t1 {"expectedRevision":2,"changes":{"counterparty":"Nueva"}}';

it.live.each([
  { origin: "inline" as const, identified: Option.some(idOf(1)) },
  { origin: "editor" as const, identified: Option.none() },
])("a Correction from $origin is sent once, reread and reported", ({ origin, identified }) =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5);
    const answer = ledger.next("write");
    ledger.correct({ ...renamed, origin });
    ledger.correct({ ...renamed, origin });
    ledger.correct({ ...renamed, records: [[2, 5]] });
    yield* wait(0);
    expect(ledger.view()).toMatchObject({ status: "saving", locked: true });
    expect(ledger.view().inlineTransaction).toEqual(identified);
    ledger.reads.length = 0;
    answer();
    yield* wait(0);
    expect(ledger.writes).toEqual([renamedOnce]);
    expect(ledger.statuses).toEqual(["saving", "recovering", "idle"]);
    expect(ledger.saved).toEqual(["t1@3"]);
    expect(ledger.reads.toSorted()).toEqual(["categories", "page 1", "user"]);
    expect(ledger.shown()).toEqual(["t1@3", "t2@5"]);
    expect(ledger.view().locked).toBe(false);
  })
);

it.live("closing without an action never starts the transport", () =>
  Effect.gen(function* () {
    const ledger = yield* openLedger();
    const close = ledger.view().mount();
    yield* wait(0);
    close();
    yield* wait(0);
    expect(ledger.history().continuation).toBe("complete");
    expect(ledger.history().loadedPages).toBe(1);
    expect(ledger.started()).toBe(false);
  })
);

it.live.each(refusedWrites)("a Correction refused with %s rereads every loaded page", (refusal) =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5, 1, 4, 3);
    ledger.more();
    yield* wait(0);
    ledger.next("write")(refusal);
    const answerSecondPage = ledger.next("page 2");
    ledger.correct(renamed);
    yield* wait(0);
    ledger.correct(renamed);
    expect(ledger.view()).toMatchObject({ status: "refreshing", locked: true });
    expect(ledger.shown()).toEqual(["t1@2", "t2@5", "t3@1", "t4@4"]);
    answerSecondPage("lost");
    yield* wait(0);
    expect(ledger.view()).toMatchObject({ status: "rejected", locked: true });
    ledger.view().recover();
    yield* wait(0);
    expect(ledger.statuses).toEqual([
      "saving",
      "refreshing",
      "rejected",
      "refreshing",
      "recovered",
    ]);
    expect(ledger.view().locked).toBe(false);
    expect(ledger.shown()).toHaveLength(4);
    expect(ledger.saved).toEqual([]);
    expect(ledger.writes).toEqual([renamedOnce]);
  })
);

it.live.each(["lost", "garbled"] as const)(
  "a Correction whose answer is %s locks all of them until everything is reread",
  (answer) =>
    Effect.gen(function* () {
      const ledger = yield* openMounted(2, 5);
      ledger.next("write")(answer);
      ledger.correct(renamed);
      yield* wait(0);

      yield* Effect.forEach(["page 1", "user", "categories"], (request) => {
        ledger.next(request)("lost");
        ledger.view().recover();
        ledger.view().recover();
        expect(ledger.view()).toMatchObject({ status: "recovering", locked: true });

        return Effect.map(wait(0), () => {
          ledger.correct({ ...renamed, records: [[2, 5]] });
          expect(ledger.view()).toMatchObject({ status: "uncertain", locked: true });
        });
      });

      ledger.view().recover();
      yield* wait(0);
      expect(ledger.view()).toMatchObject({ status: "idle", locked: false });
      expect(ledger.shown()).toEqual(["t1@3", "t2@5"]);
      expect(ledger.saved).toEqual([]);
      expect(ledger.writes).toEqual([renamedOnce]);
    })
);

it.live("a bulk Correction goes in one request with every observed revision", () =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5, 1, 4);
    ledger.more();
    yield* wait(0);
    ledger.correct({
      records: [
        [1, 2],
        [2, 5],
        [3, 1],
      ],
      origin: "bulk",
      changes: { notes: "Viaje" },
    });
    yield* wait(0);
    expect(ledger.writes).toEqual([
      'POST /transactions/corrections {"transactions":[{"id":"t1","expectedRevision":2},{"id":"t2","expectedRevision":5},{"id":"t3","expectedRevision":1}],"changes":{"notes":"Viaje"}}',
    ]);
    expect(ledger.saved).toEqual(["t1@3 t2@6 t3@2"]);
    expect(ledger.view()).toMatchObject({ status: "idle", inlineTransaction: Option.none() });
  })
);

const unsendable: ReadonlyArray<Partial<Target> & Readonly<{ flaw: string }>> = [
  {
    flaw: "a repeated Transaction",
    origin: "bulk",
    records: [
      [1, 2],
      [1, 2],
    ],
  },
  {
    flaw: "one stale revision among others",
    origin: "bulk",
    records: [
      [2, 5],
      [1, 1],
    ],
  },
  { flaw: "a stale revision", records: [[1, 1]] },
  { flaw: "no Transaction", origin: "bulk", records: [] },
  { flaw: "no change", changes: {} },
];

it.live.each(unsendable)("a Correction with $flaw rereads instead of sending", ({ ...target }) =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5);
    ledger.correct({ ...renamed, ...target });
    yield* wait(0);
    expect(ledger.statuses).toEqual(["refreshing", "recovered"]);
    expect(ledger.writes).toEqual([]);
    ledger.correct(renamed);
    yield* wait(0);
    expect(ledger.writes).toEqual([renamedOnce]);
  })
);

it.live.each([
  { query: "history", request: "page 1" },
  { query: "categories", request: "user" },
] as const)("a Correction over $query still being read is not sent", ({ query, request }) =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5);
    const answer = ledger.next(request);
    ledger.refresh(query);
    yield* wait(0);
    ledger.correct(renamed);
    answer();
    yield* wait(0);
    expect(ledger.view().status).toBe("recovered");
    expect(ledger.writes).toEqual([]);
  })
);

it.live.each(["Correction", "deletion"])("closing ignores the answer to a %s in flight", (write) =>
  Effect.gen(function* () {
    const ledger = yield* openLedger(2, 5);
    const close = ledger.view().mount();
    const deleted = vi.fn<() => void>();
    const answer = ledger.next("write");

    if (write === "deletion") {
      ledger.view().reviewDeletion(idOf(1));
      ledger.view().confirmDeletion(idOf(1), deleted);
    } else ledger.correct(renamed);

    yield* wait(0);
    const earlier = ledger.view();
    ledger.reads.length = 0;
    close();
    answer();
    yield* wait(0);
    ledger.correct(renamed, earlier);
    earlier.recover();
    yield* wait(0);
    expect(ledger.writes).toHaveLength(1);
    expect(ledger.reads).toEqual([]);
    expect(ledger.saved).toEqual([]);
    expect(deleted).not.toHaveBeenCalled();
  })
);

it.live("a reviewed deletion blocks Corrections and is sent once", () =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5);
    const deleted = vi.fn<() => void>();
    expect(ledger.view().reviewDeletion(idOf(1))).toBe(true);
    expect(ledger.view().reviewDeletion(idOf(2))).toBe(false);
    expect(ledger.view()).toMatchObject({
      locked: true,
      reviewingDeletion: Option.some(idOf(1)),
    });
    ledger.correct(renamed);
    const review = ledger.view();
    review.confirmDeletion(idOf(2), deleted);
    expect(ledger.view().status).toBe("idle");
    review.confirmDeletion(idOf(1), deleted);
    review.confirmDeletion(idOf(1), deleted);
    ledger.view().confirmDeletion(idOf(1), deleted);
    yield* wait(0);
    expect(ledger.writes).toEqual(["DELETE /transactions/t1"]);
    expect(deleted).toHaveBeenCalledOnce();
    expect(ledger.statuses).toEqual(["saving", "recovering", "idle"]);
    expect(ledger.shown()).toEqual(["t2@5"]);
    expect(ledger.view().locked).toBe(false);
  })
);

it.live("a deletion with a lost answer stays locked until a lookup says it is gone", () =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5);
    const deleted = vi.fn<() => void>();
    ledger.next("write")("lost");
    ledger.view().reviewDeletion(idOf(1));
    ledger.view().confirmDeletion(idOf(1), deleted);
    yield* wait(0);
    ledger.view().cancelDeletion();
    expect(ledger.view()).toMatchObject({ status: "uncertain", locked: true });
    expect(ledger.view().reviewDeletion(idOf(2))).toBe(false);
    ledger.correct({ ...renamed, records: [[2, 5]] });
    ledger.next("Transaction 1")("lost");
    ledger.view().recover();
    yield* wait(0);
    expect(ledger.view().status).toBe("uncertain");
    ledger.rows.set(1, { id: uuid(2), revision: 2, listed: false });
    ledger.view().recover();
    yield* wait(0);
    expect(ledger.view().status).toBe("uncertain");
    ledger.rows.delete(1);
    ledger.view().recover();
    yield* wait(0);
    expect(ledger.view()).toMatchObject({ status: "idle", locked: false });
    expect(ledger.writes).toHaveLength(1);
    expect(deleted).not.toHaveBeenCalled();
  })
);

it.live("a cancelled review sends nothing, even through a confirmation kept from it", () =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5);
    const deleted = vi.fn<() => void>();
    ledger.view().reviewDeletion(idOf(1));
    const kept = ledger.view();
    kept.cancelDeletion();
    ledger.view().reviewDeletion(idOf(1));
    kept.confirmDeletion(idOf(1), deleted);
    ledger.view().cancelDeletion();
    yield* wait(0);
    expect(ledger.writes).toEqual([]);
    ledger.correct(renamed);
    yield* wait(0);
    expect(ledger.writes).toEqual([renamedOnce]);
    expect(deleted).not.toHaveBeenCalled();
  })
);

it.live("Transactions that left the page are each looked up before unlocking", () =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5, 1);
    const earlier = ledger.view();
    const answerFirst = ledger.next("Transaction 1");
    ledger.reads.length = 0;
    ledger.correct({
      records: [
        [1, 2],
        [2, 5],
      ],
      origin: "bulk",
      changes: { occurredAt: DateTime.makeUnsafe("2026-10-10T12:00:00.000Z") },
    });
    yield* wait(0);
    expect(ledger.shown()).toEqual(["t3@1"]);
    expect(ledger.reads.at(-1)).toBe("Transaction 1");
    expect(ledger.view()).toMatchObject({ status: "recovering", locked: true });
    answerFirst("lost");
    yield* wait(0);
    expect(ledger.view().status).toBe("uncertain");
    ledger.next("Transaction 2")("lost");
    ledger.view().recover();
    yield* wait(0);
    expect(ledger.view().status).toBe("uncertain");
    ledger.view().recover();
    yield* wait(0);
    expect(ledger.view()).toMatchObject({ status: "idle", locked: false });
    ledger.correct({ ...renamed, records: [[3, 1]] }, earlier);
    yield* wait(0);
    expect(ledger.writes).toHaveLength(1);
  })
);

it.live("a reset disarms earlier views but does not unlock an uncertain Correction", () =>
  Effect.gen(function* () {
    const ledger = yield* openMounted(2, 5);
    const earlier = ledger.view();
    earlier.resetWorkspace();
    ledger.correct(renamed, earlier);
    expect(ledger.view().status).toBe("idle");
    ledger.next("write")("lost");
    ledger.correct({ ...renamed, origin: "inline" });
    yield* wait(0);
    ledger.view().resetWorkspace();
    ledger.correct(renamed);
    yield* wait(0);
    expect(ledger.view().inlineTransaction).toEqual(Option.some(idOf(1)));
    expect(ledger.view()).toMatchObject({ status: "uncertain", locked: true });
    expect(ledger.writes).toEqual([renamedOnce]);
  })
);
