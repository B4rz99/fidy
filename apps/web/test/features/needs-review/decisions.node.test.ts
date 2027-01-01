import { it } from "@effect/vitest";
import { NeedsReviewItemId } from "@fidy/server/client";
import {
  BigDecimal,
  type Cause,
  DateTime,
  Deferred,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { type ReviewDecisions, createReviewDecisions } from "@/features/needs-review/decisions";
import type { Command, Detail, Draft } from "@/features/needs-review/model";
import { reviewWorkspaceQueries } from "@/features/needs-review/query";
import {
  Currency,
  IanaTimeZone,
  ReviewCommand,
  ReviewDraft,
  TransactionId,
  makeFidyClient,
} from "@/transport/client";

const start = DateTime.makeUnsafe("2026-11-15T15:00:00.000Z");

const uuid = (name: string): string =>
  `66000000-0000-4000-8000-${String(name.charCodeAt(0)).padStart(12, "0")}`;

const nameOf = (id: string): string => String.fromCharCode(Number(id.slice(-12)));

const draftOf = (amount: string, currency = "COP"): Draft => ({
  amount,
  currency: Schema.decodeUnknownOption(Currency)(currency),
  direction: Option.some("outflow"),
  counterparty: "Panadería Real",
  occurredAt: "2026-11-10T12:00:00.000Z",
  categoryId: Option.none(),
  userProvidedFields: ["money"],
});

type Known = Readonly<{
  status: Detail["item"]["status"];
  revision: number;
  expiresIn: number;
  draft: Detail["draft"];
  suggestions: Detail["suggestions"];
}>;

const review = (name: string, known: Partial<Known> = {}): Detail => {
  const { status = "pending", revision = 3, expiresIn = 3_600_000 } = known;

  const metadata = {
    id: NeedsReviewItemId.make(uuid(name)),
    preview: Option.none(),
    revision,
    source: "email",
    timeZone: IanaTimeZone.make("America/Bogota"),
    reason: "missing-required-fact",
    createdAt: DateTime.subtract(start, { days: 1 }),
    expiresAt: DateTime.add(start, { milliseconds: expiresIn }),
  } as const;

  return {
    item:
      status === "created"
        ? { ...metadata, status, transactionId: TransactionId.make(uuid("t")) }
        : { ...metadata, status, transactionId: Option.none() },
    revision,
    draft: known.draft ?? Option.none(),
    suggestions: known.suggestions ?? Option.none(),
  };
};

const changed = (detail: Detail, known: Partial<Known>): Detail =>
  review(nameOf(detail.item.id), {
    status: detail.item.status,
    revision: detail.revision + 1,
    expiresIn: DateTime.toEpochMillis(detail.item.expiresAt) - DateTime.toEpochMillis(start),
    draft: detail.draft,
    ...known,
  });

const itemJson = (item: Detail["item"]): string =>
  JSON.stringify({
    ...item,
    preview: undefined,
    transactionId: item.status === "created" ? item.transactionId : undefined,
  });

const detailJson = ({ item, revision, draft }: Detail): string => {
  const saved = Option.map(draft, (known) => Schema.encodeSync(ReviewDraft)(known));

  return `{"item":${itemJson(item)},"revision":${revision}${Option.match(saved, {
    onNone: () => "",
    onSome: (known) => `,"draft":${JSON.stringify(known)}`,
  })}}`;
};

const reference = ({ id, revision }: Readonly<{ id: string; revision: number }>): string =>
  `${nameOf(id)}@${revision}`;

const described = (command: Command): string =>
  Match.value(command).pipe(
    Match.tagsExhaustive({
      SaveDraft: (sent) => `Save ${reference(sent)} ${sent.draft.amount}`,
      Create: (sent) => {
        const { amount, currency } = sent.extraction.money;

        return `Create ${reference(sent)} ${BigDecimal.format(amount)} ${currency}`;
      },
      Skip: ({ items }) => `Skip ${items.map(reference).join(" ")}`,
      Restore: ({ items }) => `Restore ${items.map(reference).join(" ")}`,
    })
  );

const outcomeOf = (command: Command): Partial<Known> =>
  Match.value(command).pipe(
    Match.tagsExhaustive({
      SaveDraft: ({ draft }) => ({ draft: Option.some(draft) }),
      Create: () => ({ status: "created" as const }),
      Skip: () => ({ status: "skipped" as const }),
      Restore: () => ({ status: "pending" as const }),
    })
  );

type Answer = "ok" | "lost" | "refused" | ReadonlyArray<Detail>;

type Kind = "write" | "item" | "workspace";

const decodeCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(ReviewCommand))
);

const responseJson = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

const refusal = `{"error":{"code":"validation_failed","message":"Refused.","fields":[]},"next":[]}`;

const answered = (kind: Kind, details: ReadonlyArray<Detail>, answer: Answer): Response => {
  if (answer === "lost") return responseJson("{}", 503);

  if (answer === "refused") return responseJson(refusal, 400);
  const told = answer === "ok" ? details : answer;
  const items = told.map(({ item }) => itemJson(item)).join();

  const data = {
    write: `[${told.map(detailJson).join()}]`,
    item: told.map(detailJson).join(),
    workspace: `{"pendingCount":${told.length},"total":${told.length},"items":[${items}]}`,
  };

  return responseJson(`{"data":${data[kind]},"next":[]}`);
};

type Server = Readonly<{
  http: HttpClient.HttpClient;
  items: Map<string, Detail>;
  writes: Array<string>;
  writtenAt: Array<number>;
  reads: Array<string>;
  next: (kind: Kind) => (answer?: Answer) => void;
}>;

const makeServer = (known: ReadonlyArray<Detail>): Server => {
  const items = new Map<string, Detail>(known.map((detail) => [detail.item.id, detail]));
  const writes: Array<string> = [];
  const writtenAt: Array<number> = [];
  const reads: Array<string> = [];
  const planned: Array<Readonly<{ kind: Kind; answer: Deferred.Deferred<Answer> }>> = [];

  const nextAnswer = (kind: Kind): Effect.Effect<Answer> => {
    const index = planned.findIndex((plan) => plan.kind === kind);

    return index < 0
      ? Effect.succeed("ok")
      : Effect.forEach(planned.splice(index, 1), ({ answer }) => Deferred.await(answer)).pipe(
          Effect.map(([answer = "ok"]) => answer)
        );
  };

  const apply = (command: Command): ReadonlyArray<Detail> =>
    ("items" in command ? command.items : [command]).flatMap(({ id }) =>
      Option.match(Option.fromUndefinedOr(items.get(id)), {
        onNone: () => [],
        onSome: (detail) => {
          const next = changed(detail, outcomeOf(command));
          items.set(id, next);

          return [next];
        },
      })
    );

  const write = (body: Uint8Array): Effect.Effect<Response> => {
    const command = decodeCommand(new TextDecoder().decode(body));
    writes.push(described(command));
    writtenAt.push(DateTime.toEpochMillis(DateTime.nowUnsafe()));

    return Effect.map(nextAnswer("write"), (answer) =>
      answered("write", answer === "refused" ? [] : apply(command), answer)
    );
  };

  const read = (request: HttpClientRequest.HttpClientRequest): Effect.Effect<Response> => {
    const id = new URL(request.url).pathname.split("/").at(-1) ?? "";
    const kind = id === "review-workspace" ? "workspace" : "item";
    reads.push(kind === "item" ? nameOf(id) : kind);

    return Effect.map(nextAnswer(kind), (answer) =>
      answered(
        kind,
        [...items.values()].filter(({ item }) => kind === "workspace" || item.id === id),
        answer
      )
    );
  };

  return {
    http: HttpClient.make((request) =>
      (Predicate.isTagged(request.body, "Uint8Array")
        ? write(request.body.body)
        : read(request)
      ).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response)))
    ),
    items,
    writes,
    writtenAt,
    reads,
    next: (kind) => {
      const answer = Deferred.makeUnsafe<Answer>();
      planned.push({ kind, answer });

      return (told = "ok") => Deferred.doneUnsafe(answer, Effect.succeed(told));
    },
  };
};

const cleanup: Array<() => void> = [];

const wait = (milliseconds: number): Effect.Effect<void, Cause.UnknownError> =>
  Effect.asVoid(Effect.tryPromise(() => vi.advanceTimersByTimeAsync(milliseconds)));

beforeEach(() => {
  vi.useFakeTimers({ now: DateTime.toEpochMillis(start) });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Page = Omit<Server, "http"> &
  Readonly<{
    view: () => ReviewDecisions;
    editor: (detail: Detail) => string;
    edit: (detail: Detail, amount: string) => void;
    itemReads: () => ReadonlyArray<string>;
    refresh: () => void;
    mount: () => () => void;
    created: () => void;
  }>;

const open = Effect.fnUntraced(function* (...details: ReadonlyArray<Detail>) {
  const { http, ...server } = makeServer(details);
  const registry = AtomRegistry.make();
  cleanup.push(() => registry.dispose());

  const client = makeFidyClient({
    apiOrigin: "https://api.test.fidyapp.com",
    httpClient: Layer.succeed(HttpClient.HttpClient, http),
  });

  const query = reviewWorkspaceQueries({ client, filter: "pending", page: 0 }).source;
  const created = vi.fn<() => void>();
  const decisions = createReviewDecisions({ client, query, created });
  registry.mount(query);
  registry.mount(decisions);
  const view = (): ReviewDecisions => registry.get(decisions);

  const page: Page = {
    ...server,
    view,
    created,
    editor: (detail) => {
      const { feedback, locked, detail: shown, draft } = view().editor(detail);

      return `${feedback} ${locked ? "locked" : "open"} @${shown.revision} ${draft.amount}`;
    },
    edit: (detail, amount) => view().editor(detail).change(draftOf(amount)),
    itemReads: () => server.reads.filter((read) => read !== "workspace"),
    refresh: () => registry.refresh(query),
    mount: () => view().mount(),
  };

  yield* wait(0);

  return page;
});

const openMounted = (...details: ReadonlyArray<Detail>): Effect.Effect<Page, Cause.UnknownError> =>
  Effect.tap(open(...details), (page) => {
    cleanup.push(page.mount());

    return wait(0);
  });

it.live("saves the latest draft within 250 ms and later drafts at least a second apart", () =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item, review("b"));
    page.edit(item, "1");
    yield* wait(100);
    page.edit(item, "12");
    expect(page.editor(item)).toBe("unsaved open @3 12");
    expect(page.writes).toEqual([]);
    yield* wait(250);
    expect(page.writes).toEqual(["Save a@3 12"]);
    expect(page.editor(item)).toBe("saved open @4 12");
    expect(page.reads).toEqual(["workspace", "workspace"]);
    page.edit(item, "123");
    yield* wait(500);
    page.edit(item, "1234");
    yield* wait(1250);
    expect(page.writes).toEqual(["Save a@3 12", "Save a@4 1234"]);
    const [first = 0, second = 0] = page.writtenAt;
    expect(second - first).toBeGreaterThanOrEqual(1000);
    expect(second - first).toBeLessThanOrEqual(1250);
    expect(page.editor(item)).toBe("saved open @5 1234");
  })
);

type Decision = (page: Page, ...details: ReadonlyArray<Detail>) => void;

const skipOne: Decision = (page, ...details) => {
  for (const detail of details) page.view().decide(detail, "Skip");
};

const skipSelected: Decision = (page, ...details) =>
  page.view().bulk(
    false,
    details.map(({ item }) => item)
  );

const uncertainWorkspace = "No pudimos confirmar el cambio. Actualiza antes de continuar.";

it.live.each([
  { decision: "an individual skip", skip: skipOne },
  { decision: "a bulk skip", skip: skipSelected },
])("$decision waits for the save in flight and the pending draft", ({ skip }) =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    const answerSave = page.next("write");
    page.edit(item, "10");
    yield* wait(250);
    page.edit(item, "20");
    skip(page, item);
    skip(page, item);
    page.edit(item, "30");
    yield* wait(100);
    expect(page.writes).toEqual(["Save a@3 10"]);
    answerSave();
    yield* wait(0);
    expect(page.writes).toEqual(["Save a@3 10", "Save a@4 20", "Skip a@5"]);
    expect(Option.getOrThrow(page.view().completed).ids).toEqual([item.item.id]);
    expect(page.view().undoCount).toBe(1);
    yield* wait(2000);
    expect(page.writes).toHaveLength(3);
  })
);

it.live("one undo restores a bulk skip with its saved draft until the item expires", () =>
  Effect.gen(function* () {
    const item = review("a", { expiresIn: 60_000 });
    const page = yield* openMounted(item, review("b"));
    page.edit(item, "10");
    skipSelected(page, item);
    yield* wait(0);
    expect(page.view().undoCount).toBe(1);
    page.view().undoSkip();
    page.view().undoSkip();
    yield* wait(0);
    expect(page.writes).toEqual(["Save a@3 10", "Skip a@4", "Restore a@5"]);
    expect(page.view().feedback).toBe("1 elemento restaurado en Pendientes.");
    expect(page.created).not.toHaveBeenCalled();
    expect(page.view().undoCount).toBe(0);
    expect(page.editor(item)).toBe("saved open @6 10");
    skipSelected(page, item);
    yield* wait(0);
    expect(page.view().undoCount).toBe(1);
    yield* wait(60_000);
    expect(page.view().undoCount).toBe(0);
  })
);

it.live("undo is withdrawn when the page shows the item restored elsewhere", () =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    skipOne(page, item);
    yield* wait(0);
    expect(page.view().undoCount).toBe(1);
    page.items.set(item.item.id, item);
    page.refresh();
    yield* wait(0);
    expect(page.view().undoCount).toBe(1);
    page.items.set(item.item.id, review("a", { revision: 5 }));
    page.refresh();
    yield* wait(0);
    expect(page.view().undoCount).toBe(0);
    page.view().undoSkip();
    yield* wait(0);
    expect(page.writes).toEqual(["Skip a@3"]);
  })
);

const later = 7_200_000;

const distrust = Effect.fnUntraced(function* (page: Page, item: Detail, answer: Answer) {
  page.next("item")(answer);
  page.view().editor(item).recover();
  page.view().editor(item).recover();
  expect(page.view().editor(item).recovering).toBe(true);
  yield* wait(0);
  expect(page.editor(item)).toBe("uncertain locked @3 10");
});

it.live("a lost save locks only its item until a trustworthy reread, without a second write", () =>
  Effect.gen(function* () {
    const item = review("a");
    const other = review("b");
    const page = yield* openMounted(item, other);
    page.next("write")("lost");
    page.edit(item, "10");
    yield* wait(250);
    expect(page.editor(item)).toBe("uncertain locked @3 10");
    skipOne(page, item);
    page.edit(item, "20");
    page.edit(other, "7");
    yield* wait(250);
    expect(page.editor(other)).toBe("saved open @4 7");

    const distrusted: ReadonlyArray<Answer> = [
      "lost",
      [review("b", { revision: 4 })],
      [review("a", { revision: 2 })],
      [{ ...review("a", { revision: 5 }), revision: 4 }],
      [review("a", { revision: 4, expiresIn: later })],
    ];

    yield* Effect.forEach(distrusted, (answer) => distrust(page, item, answer));
    expect(page.itemReads()).toEqual(["a", "a", "a", "a", "a"]);
    page.items.set(item.item.id, review("a", { revision: 6, draft: Option.some(draftOf("77")) }));
    page.view().editor(item).recover();
    yield* wait(2000);
    expect(page.editor(item)).toBe("saved open @6 77");
    expect(page.writes).toEqual(["Save a@3 10", "Save b@3 7"]);
  })
);

const savedAs = (known: Partial<Known>, name = "a"): Detail =>
  review(name, { revision: 4, draft: Option.some(draftOf("10")), ...known });

it.live.each<Readonly<{ answer: string; told: Answer; feedback: string }>>([
  { answer: "without the item", told: [], feedback: "uncertain" },
  { answer: "with the item twice", told: [savedAs({}), savedAs({})], feedback: "uncertain" },
  { answer: "about another item", told: [savedAs({}, "b")], feedback: "uncertain" },
  { answer: "with a skipped revision", told: [savedAs({ revision: 5 })], feedback: "uncertain" },
  {
    answer: "with two revisions",
    told: [{ ...savedAs({ revision: 5 }), revision: 4 }],
    feedback: "uncertain",
  },
  { answer: "with another status", told: [savedAs({ status: "skipped" })], feedback: "uncertain" },
  { answer: "with another expiry", told: [savedAs({ expiresIn: later })], feedback: "uncertain" },
  {
    answer: "with another draft",
    told: [savedAs({ draft: Option.some(draftOf("11")) })],
    feedback: "uncertain",
  },
  { answer: "that refuses it", told: "refused", feedback: "failed" },
])("a save answer $answer keeps the next draft and sends no more", ({ told, feedback }) =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    const answerSave = page.next("write");
    page.edit(item, "10");
    yield* wait(250);
    expect(page.editor(item)).toBe("saving open @3 10");
    page.edit(item, "20");
    skipOne(page, item);
    answerSave(told);
    yield* wait(3000);
    expect(page.editor(item)).toBe(`${feedback} locked @3 20`);
    skipSelected(page, item);
    yield* wait(0);
    expect(page.writes).toEqual(["Save a@3 10"]);
  })
);

it.live("a failed refresh of the workspace locks nothing and says nothing", () =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    page.next("workspace")("lost");
    page.refresh();
    yield* wait(0);
    expect(page.reads).toEqual(["workspace", "workspace"]);
    expect(page.view()).toMatchObject({ locked: false, feedback: "" });
    expect(page.editor(item)).toBe("saved open @3 ");
  })
);

const skippedPair = [
  review("a", { status: "skipped", revision: 4 }),
  review("b", { status: "skipped", revision: 4 }),
] as const;

it.live.each<Readonly<{ answer: string; told: Answer }>>([
  { answer: "is lost", told: "lost" },
  { answer: "refuses it", told: "refused" },
  { answer: "lacks one item", told: [skippedPair[0]] },
  { answer: "repeats one item", told: [skippedPair[0], skippedPair[0]] },
])("a bulk skip whose answer $answer locks the workspace until it is reread", ({ told }) =>
  Effect.gen(function* () {
    const item = review("a");
    const other = review("b");
    const page = yield* openMounted(item, other);
    page.next("write")(told);
    skipSelected(page, item, other);
    yield* wait(0);
    const failed = { locked: true, feedback: uncertainWorkspace, undoCount: 0 };
    expect(page.view()).toMatchObject(failed);
    skipSelected(page, item, other);
    skipOne(page, item);
    page.edit(item, "10");
    page.view().editor(item).recover();
    page.next("workspace")("lost");
    page.view().recover();
    page.view().recover();
    yield* wait(1000);
    expect(page.view()).toMatchObject(failed);
    page.view().recover();
    yield* wait(0);
    expect(page.view()).toMatchObject({ locked: false, feedback: "" });
    expect(page.reads).toEqual(["workspace", "workspace", "workspace"]);
    expect(page.writes).toEqual(["Skip a@3 b@3"]);
  })
);

it.live.each([
  { selection: "nothing", items: [], restore: false, locked: false },
  { selection: "an item twice", items: [review("a"), review("a")], restore: false, locked: true },
  {
    selection: "an item already skipped",
    items: [review("b"), skippedPair[0]],
    restore: false,
    locked: true,
  },
  { selection: "a pending item to restore", items: [review("a")], restore: true, locked: true },
])("a bulk decision on $selection sends nothing", ({ items, restore, locked }) =>
  Effect.gen(function* () {
    const page = yield* openMounted(review("a"), review("b"));
    page.view().bulk(
      restore,
      items.map(({ item }) => item)
    );
    yield* wait(0);
    expect(page.view().locked).toBe(locked);
    expect(page.writes).toEqual([]);
  })
);

it.live.each([
  { decision: "an individual skip", skip: skipOne, locked: false },
  { decision: "a bulk skip", skip: skipSelected, locked: true },
])("$decision of a revision older than the page shows sends nothing", ({ skip, locked }) =>
  Effect.gen(function* () {
    const page = yield* openMounted(review("a"));
    skip(page, review("a", { revision: 2 }));
    yield* wait(0);
    expect(page.view().locked).toBe(locked);
    expect(page.writes).toEqual([]);
  })
);

it.live.each<Readonly<{ answer: string; told: Answer; feedback: string }>>([
  { answer: "is lost", told: "lost", feedback: "uncertain" },
  { answer: "refuses it", told: "refused", feedback: "failed" },
  { answer: "lacks the item", told: [], feedback: "uncertain" },
])("an individual skip whose answer $answer locks only its item", ({ told, feedback }) =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    page.next("write")(told);
    skipOne(page, item);
    yield* wait(0);
    skipOne(page, item);
    yield* wait(0);
    expect(page.editor(item)).toBe(`${feedback} locked @3 `);
    expect(page.view()).toMatchObject({ locked: false, undoCount: 0, completed: Option.none() });
    expect(page.writes).toEqual(["Skip a@3"]);
  })
);

it.live("an item being skipped is neither reread nor taken into a bulk decision", () =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item, review("b"));
    page.next("write");
    skipOne(page, item);
    page.view().editor(item).recover();
    skipSelected(page, review("b"), item);
    yield* wait(0);
    expect(page.itemReads()).toEqual([]);
    expect(page.view()).toMatchObject({ locked: true, feedback: uncertainWorkspace });
    expect(page.writes).toEqual(["Skip a@3"]);
  })
);

it.live("closing drops unsent work and late answers, and disarms callbacks for good", () =>
  Effect.gen(function* () {
    const item = review("a");
    const other = review("b");
    const untouched = review("d");
    const page = yield* open(item, other, review("c"), untouched);
    page.edit(item, "1");
    skipSelected(page, other);
    yield* wait(1000);
    expect(page.writes).toEqual([]);
    const close = page.mount();
    skipOne(page, review("c"));
    yield* wait(0);
    const answerSave = page.next("write");
    page.edit(item, "10");
    yield* wait(250);
    skipOne(page, item);
    page.edit(other, "20");
    page.reads.length = 0;
    const before = page.view();
    const editors = [before.editor(other), before.editor(untouched)];
    close();
    answerSave();
    yield* wait(1000);
    cleanup.push(page.mount());

    for (const editor of editors) {
      editor.change(draftOf("30"));
      editor.recover();
    }

    before.decide(other, "Skip");
    before.bulk(false, [other.item]);
    before.undoSkip();
    before.recover();
    yield* wait(1000);
    expect(page.writes).toEqual(["Skip c@3", "Save a@3 10"]);
    expect(page.reads).toEqual([]);
    expect(page.view()).toMatchObject({ locked: false, completed: Option.none() });
    expect(page.editor(other)).toBe("saved open @3 ");
    page.edit(other, "40");
    yield* wait(250);
    expect(page.writes).toEqual(["Skip c@3", "Save a@3 10", "Save b@3 40"]);
  })
);

const editTooLate: Decision = (page, item) => {
  vi.setSystemTime(DateTime.toEpochMillis(start) + 900);
  page.edit(item, "10");
};

const editThenSkip: Decision = (page, item) => {
  page.edit(item, "10");
  skipOne(page, item);
};

const editThenSkipSelected: Decision = (page, item) => {
  page.edit(item, "10");
  skipSelected(page, item);
};

it.live.each([
  { work: "a pending automatic save", begin: editTooLate, sent: [], locked: false },
  {
    work: "a decision queued behind a save",
    begin: editThenSkip,
    sent: ["Save a@3 10"],
    locked: false,
  },
  {
    work: "a bulk decision queued behind a save",
    begin: editThenSkipSelected,
    sent: ["Save a@3 10"],
    locked: true,
  },
  { work: "a late answer to a skip", begin: skipOne, sent: ["Skip a@3"], locked: false },
  { work: "a late answer to a bulk skip", begin: skipSelected, sent: ["Skip a@3"], locked: true },
])("an item that expires stops $work", ({ begin, sent, locked }) =>
  Effect.gen(function* () {
    const item = review("a", { expiresIn: 1000 });
    const page = yield* openMounted(item, review("b"));
    const answer = page.next("write");
    begin(page, item);
    yield* wait(1000);
    answer();
    yield* wait(2000);
    expect(page.writes).toEqual(sent);
    expect(page.view()).toMatchObject({ locked, undoCount: 0, completed: Option.none() });
    expect(page.view().editor(item).locked).toBe(true);
    expect(page.view().editor(item).detail.revision).toBe(3);
  })
);

it.live("an item that expires behind a save is not reread", () =>
  Effect.gen(function* () {
    const item = review("a", { expiresIn: 1000 });
    const page = yield* openMounted(item);
    const answerSave = page.next("write");
    page.edit(item, "10");
    yield* wait(250);
    page.view().editor(item).recover();
    yield* wait(1000);
    answerSave();
    yield* wait(1000);
    page.view().editor(item).recover();
    yield* wait(0);
    expect(page.itemReads()).toEqual([]);
    expect(page.view().editor(item).locked).toBe(true);
  })
);

it.live("a later expiry from a reread does not extend the first one", () =>
  Effect.gen(function* () {
    const item = review("a", { expiresIn: 1000 });
    const extended = review("a", { expiresIn: later });
    const page = yield* openMounted(item);
    page.edit(item, "10");
    yield* wait(250);
    page.items.set(item.item.id, extended);
    page.refresh();
    yield* wait(0);
    expect(page.view().editor(extended).locked).toBe(false);
    yield* wait(750);
    expect(page.view().editor(extended).locked).toBe(true);
    page.edit(extended, "20");
    skipOne(page, extended);
    yield* wait(1000);
    expect(page.view().locked).toBe(false);
    skipSelected(page, extended);
    yield* wait(0);
    expect(page.view().locked).toBe(true);
    expect(page.writes).toEqual(["Save a@3 10"]);
  })
);

it.live.each([
  { order: "before", names: ["a", "b"] },
  { order: "after", names: ["b", "a"] },
])("a bulk decision sends nothing if an item listed $order the wait expired", ({ names }) =>
  Effect.gen(function* () {
    const known = new Map([
      ["a", review("a", { expiresIn: 1000 })],
      ["b", review("b")],
    ]);

    const selected = names.flatMap((name) => known.get(name) ?? []);
    const page = yield* openMounted(...known.values());
    const answerSave = page.next("write");
    page.edit(review("b"), "10");
    skipSelected(page, ...selected);
    yield* wait(1000);
    expect(page.writes).toEqual(["Save b@3 10"]);
    answerSave();
    yield* wait(0);
    expect(page.writes).toEqual(["Save b@3 10"]);
    expect(page.view()).toMatchObject({ locked: true, feedback: uncertainWorkspace });
  })
);

it.live("a newer server draft replaces only a draft without unsaved changes", () =>
  Effect.gen(function* () {
    const item = review("a", { draft: Option.some(draftOf("5")) });
    const newer = review("a", { revision: 4, draft: Option.some(draftOf("99")) });
    const page = yield* openMounted(item);
    page.edit(item, "10");
    yield* wait(250);
    const newest = review("a", { revision: 5, draft: Option.some(draftOf("99")) });
    expect(page.editor(newer)).toBe("saved open @4 10");
    expect(page.editor(newest)).toBe("saved open @5 99");
    page.edit(item, "20");
    expect(page.editor(newest)).toBe("failed locked @4 20");
    page.edit(newest, "30");
    skipOne(page, newest);
    expect(page.editor(newest)).toBe("failed locked @4 20");
  })
);

it.live("a newer server draft does not unlock an item being reread or skipped", () =>
  Effect.gen(function* () {
    const item = review("a");
    const newer = review("a", { revision: 4 });
    const page = yield* openMounted(item);
    const answerRead = page.next("item");
    page.view().editor(item).recover();
    yield* wait(0);
    expect(page.view().editor(newer).locked).toBe(true);
    answerRead();
    yield* wait(0);
    page.next("write");
    skipOne(page, item);
    yield* wait(0);
    expect(page.view().editor(newer).locked).toBe(true);
  })
);

it.live("a bulk decision in flight holds the workspace until its own answer", () =>
  Effect.gen(function* () {
    const item = review("a");
    const other = review("b");
    const page = yield* openMounted(item, other, review("c"));
    const answerOther = page.next("write");
    const answerBulk = page.next("write");
    skipOne(page, other);
    skipSelected(page, item);
    yield* wait(0);
    answerOther();
    yield* wait(0);
    expect(Option.getOrThrow(page.view().completed).ids).toEqual([other.item.id]);
    const waiting = { locked: true, feedback: "", undoCount: 1 };
    expect(page.view()).toMatchObject(waiting);
    page.view().recover();
    page.refresh();
    skipSelected(page, review("c"));
    page.view().undoSkip();
    page.view().editor(item).recover();
    page.view().editor(review("c")).recover();
    page.edit(review("c"), "10");
    yield* wait(1000);
    expect(page.view()).toMatchObject(waiting);
    expect(page.itemReads()).toEqual([]);
    expect(page.writes).toEqual(["Skip b@3", "Skip a@3"]);
    answerBulk();
    yield* wait(0);
    expect(page.view()).toMatchObject({ locked: false, undoCount: 1 });
  })
);

it.live("a suggested draft opens with its amount in local form", () =>
  Effect.gen(function* () {
    const item = review("a", { suggestions: Option.some(draftOf("12.5")) });
    const page = yield* openMounted(item);
    expect(page.editor(item)).toBe("saved open @3 12,5");
  })
);

it.live.each([
  { amount: "", currency: "COP", creates: [] },
  { amount: "0", currency: "COP", creates: [] },
  { amount: "-12", currency: "COP", creates: [] },
  { amount: "12.50", currency: "COP", creates: [] },
  { amount: "12,501", currency: "COP", creates: [] },
  { amount: "12", currency: "", creates: [] },
  { amount: "12,501", currency: "KWD", creates: ["Create a@4 12.501 KWD"] },
  { amount: "12.500,50", currency: "COP", creates: ["Create a@4 12500.5 COP"] },
])("creating from $amount $currency sends $creates", ({ amount, currency, creates }) =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    page.view().editor(item).change(draftOf(amount, currency));
    expect(page.view().editor(item).canCreate).toBe(creates.length > 0);
    page.view().decide(item, "Create");
    yield* wait(0);
    expect(page.writes).toEqual([`Save a@3 ${amount}`, ...creates]);
    expect(page.created).toHaveBeenCalledTimes(creates.length);
    expect(page.view().undoCount).toBe(0);
    expect(page.view().editor(item).locked).toBe(false);
  })
);

it.live("a save that waited behind another is dropped for a newer edit", () =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    const answerSave = page.next("write");
    page.edit(item, "1");
    yield* wait(250);
    page.edit(item, "2");
    yield* wait(1150);
    page.edit(item, "3");
    answerSave();
    yield* wait(100);
    expect(page.writes).toEqual(["Save a@3 1"]);
    expect(page.editor(item)).toBe("unsaved open @4 3");
    yield* wait(150);
    expect(page.writes).toEqual(["Save a@3 1", "Save a@4 3"]);
  })
);

it.live("a reread retires the editor it came from", () =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item);
    const before = page.view().editor(item);
    before.recover();
    expect(page.editor(item)).toBe("saved locked @3 ");
    yield* wait(0);
    before.change(draftOf("10"));
    before.recover();
    yield* wait(250);
    expect(page.itemReads()).toEqual(["a"]);
    expect(page.writes).toEqual([]);
    expect(page.editor(item)).toBe("saved open @3 ");
  })
);

it.live("a pending save survives a longer bulk decision on another item", () =>
  Effect.gen(function* () {
    const item = review("a");
    const page = yield* openMounted(item, review("b"));
    const answerBulk = page.next("write");
    page.edit(item, "10");
    skipSelected(page, review("b"));
    yield* wait(1000);
    answerBulk();
    yield* wait(250);
    expect([...page.writes].sort()).toEqual(["Save a@3 10", "Skip b@3"]);
    expect(page.editor(item)).toBe("saved open @4 10");
  })
);
