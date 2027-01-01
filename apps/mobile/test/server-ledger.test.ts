import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import { type Transaction, categoryIds } from "@fidy/server/client";
import { Effect, FileSystem, Layer, Option, Path, Redacted, Schema, Stream } from "effect";
import { Headers, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type AppState, Login, State } from "@/commands/catalog";
import { postToFixture } from "@/commands/login-approval.fixture";
import { BudgetsSignedOut } from "@/features/budgets/contract";
import { RecurringSignedOut } from "@/features/recurring/contract";
import { noRecurringEditing } from "@/features/recurring/state";
import { noBudgetEditing } from "@/features/budgets/state";
import { choosingLogin } from "@/features/authentication/contract";
import {
  DashboardSignedOut,
  FeedSignedOut,
  MoreTransactions,
  RefreshDashboard,
  SelectPeriod,
} from "@/features/dashboard/contract";
import {
  type DraftChanges,
  EditDraft,
  Editing,
  RecordDraft,
  RetryRecording,
  emptyDraft,
} from "@/features/quick-record/contract";
import { HistorySignedOut, noCorrections, noFilters } from "@/features/transactions/contract";
import { MovementsLoading } from "@/features/upload/contract";
import { routeNamed } from "@/navigation/routes";
import { nativeHttpClient } from "@/runtime";
import { signedOut } from "@/session/contract";
import { CommandReply } from "../cli/host";
import { namesOf } from "./fixtures";
import type { Observed } from "./local-app";
import { LocalServerProcess, localServer } from "./local-server";
import { goTo } from "./moves";
import { type Answer, lostAnswer, normally, unavailable } from "./network";
import { openServedApp } from "./open-app";

const sending = "POST /transactions";

const record = RecordDraft.make({});

const openAsAlice = Effect.fnUntraced(function* (ledger: Option.Option<string> = Option.none()) {
  const server = yield* localServer;

  if (Option.isSome(ledger)) {
    yield* postToFixture({
      client: yield* HttpClient.HttpClient,
      url: new URL("/seed", server.fixtures),
      body: { as: "alice", ledger: ledger.value },
    });
  }

  const app = yield* openServedApp(server);
  const opened = yield* app.run(Login.make({ as: "alice" }));

  yield* app.run(goTo("registrar"));

  return {
    ...app,
    server,
    opened,
    recordWith: (changes: DraftChanges): ReturnType<typeof app.run> =>
      Effect.andThen(app.run(EditDraft.make({ changes })), app.run(record)),
    stored: Effect.map(app.memory.read, (session) => Option.getOrThrow(session).outbox),
  };
});

const transactionsIn = ({ feed }: Pick<Observed, "feed">): ReadonlyArray<Transaction> =>
  "transactions" in feed ? feed.transactions : [];

const savedAll =
  (count: number) =>
  (state: Observed): boolean =>
    state.quickRecord.pending.length === 0 && transactionsIn(state).length === count;

const hasFailed = ({ quickRecord }: Observed): boolean =>
  quickRecord.pending.some(({ status }) => status === "Failed");

const keepingKeys =
  (keys: Set<string>, answer: Answer): Answer =>
  (exchange) => {
    keys.add(Option.getOrThrow(Headers.get(exchange.request.headers, "fidy-retry-key")));

    return answer(exchange);
  };

const signedOutState: AppState = {
  session: signedOut,
  authentication: choosingLogin,
  lock: {
    screen: "App",
    covered: false,
    asking: false,
    kind: "face-id",
    protection: "Unavailable",
    loggingOut: false,
  },
  route: routeNamed("inicio"),
  dashboard: DashboardSignedOut.make({}),
  feed: FeedSignedOut.make({}),
  focusedBars: {},
  quickRecord: {
    draft: emptyDraft,
    opened: Option.none(),
    progress: Editing.make({}),
    confirmations: 0,
    pending: [],
    hiddenFailures: [],
    categories: [],
    categoriesFailed: false,
  },
  history: HistorySignedOut.make({}),
  historyFilters: noFilters,
  historyPanel: Option.none(),
  historyRows: [],
  feedRows: [],
  dayHeadings: [],
  corrections: noCorrections,
  budgets: BudgetsSignedOut.make({}),
  budgetView: Option.none(),
  budgetEditorView: Option.none(),
  budgetGroupDraftView: Option.none(),
  recurring: RecurringSignedOut.make({}),
  recurringView: Option.none(),
  recurringFormView: Option.none(),
  recurringWindowView: Option.none(),
  assistant: {
    loading: "Idle",
    conversations: [],
    more: false,
    moreFailed: false,
    listsAll: false,
    open: Option.none(),
    draft: "",
    limited: Option.none(),
    refreshFailed: false,
    toForget: Option.none(),
    notForgotten: [],
    addressCopies: 0,
    addressNotCopied: false,
  },
  recurringEditing: noRecurringEditing,
  budgetEditing: noBudgetEditing,
  needsReview: {
    loading: "Idle",
    opening: "Idle",
    pendingCount: 0,
    done: 0,
    open: Option.none(),
    openedFact: Option.none(),
    currencySearch: "",
    sent: [],
    confirmations: 0,
    latestAction: Option.none(),
  },
  upload: {
    window: Option.none(),
    movements: MovementsLoading.make({}),
    uploads: [],
    arrivals: 0,
    latestArrival: Option.none(),
    unseenFailures: [],
  },
  assistantView: Option.none(),
  notices: { loading: "Idle", notices: [], refreshFailed: false, open: false, newIds: [] },
  noticesView: Option.none(),
  account: {
    account: { loading: "Idle", value: Option.none() },
    consent: { loading: "Idle", value: Option.none() },
    window: Option.none(),
    ticked: false,
    withdrawal: "Idle",
    login: Option.none(),
    failure: Option.none(),
    erased: false,
  },
  accountView: {
    logins: [],
    entersWith: "",
    proof: "Para saber que eres tú, te pedimos entrar otra vez. Elige cómo.",
    trial: Option.none(),
    createdOn: Option.none(),
    acceptedOn: Option.none(),
    paused: Option.none(),
    progress: Option.none(),
    failure: Option.none(),
    withdrawalFailure: Option.none(),
    codeValidity: Option.none(),
  },
  openedPage: Option.none(),
};

const decodeReply = Schema.decodeEffect(Schema.fromJsonString(CommandReply));

const startHost = Effect.gen(function* () {
  const server = yield* localServer;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const files = yield* FileSystem.FileSystem;
  const directory = yield* files.makeTempDirectoryScoped({ prefix: "fidy-app-test-" });
  const socket = path.join(directory, "app.sock");

  const spawn = (args: ReadonlyArray<string>): ReturnType<typeof spawner.spawn> =>
    spawner.spawn(
      ChildProcess.make(process.execPath, ["cli/main.ts", ...args, "--socket", socket], {
        cwd: path.resolve(import.meta.dirname, ".."),
        env: { FIDY_APP_API_ORIGIN: server.api, FIDY_APP_FIXTURE_ORIGIN: server.fixtures },
        extendEnv: true,
        forceKillAfter: "5 seconds",
      })
    );

  const host = yield* spawn(["host"]);

  yield* host.stderr.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);

  const execute = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const command = yield* spawn(args);

    const [output, errors, exitCode] = yield* Effect.all(
      [
        command.stdout.pipe(Stream.decodeText(), Stream.mkString),
        command.stderr.pipe(Stream.decodeText(), Stream.mkString),
        command.exitCode,
      ],
      { concurrency: "unbounded" }
    );

    return { output, errors, exitCode: Number(exitCode) };
  }, Effect.scoped);

  const run = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const { output, exitCode } = yield* execute(args);

    return { exitCode, reply: yield* decodeReply(output) };
  });

  return { server, execute, run };
});

it.layer(
  LocalServerProcess.layer.pipe(
    Layer.provideMerge(Layer.merge(BunServices.layer, nativeHttpClient))
  ),
  { excludeTestServices: true }
)("the ledger of the real local server", (it) => {
  it.effect("reads in Inicio, and keeps every detail of what is recorded", () =>
    Effect.gen(function* () {
      const { run, until, opened, recordWith, stored } = yield* openAsAlice(Option.some("full"));

      expect(namesOf(opened.feedRows)).toStrictEqual([
        "Acme S.A.",
        "El Corral",
        "Crepes & Waffles",
        "Éxito",
        "Cabify",
        "Arriendo",
        "Claro",
        "Cine Colombia",
      ]);

      const { dashboard } = yield* run(SelectPeriod.make({ period: "last-30-days" }));

      expect(dashboard).toMatchObject({
        summary: {
          currencies: [
            {
              currency: "COP",
              spent: "COP 2.219.700,00",
              inflow: "COP 4.800.000,00",
              bars: [
                { category: { id: categoryIds.vivienda }, amount: "COP 1.650.000,00" },
                { category: { id: categoryIds.mercado }, amount: "COP 236.400,00" },
                { category: { id: categoryIds.restaurantes }, amount: "COP 140.500,00" },
                { category: { id: categoryIds.servicios }, amount: "COP 128.900,00" },
                { category: { id: categoryIds.entretenimiento }, amount: "COP 45.900,00" },
                { category: { id: categoryIds.transporte }, amount: "COP 18.000,00" },
              ],
            },
          ],
        },
      });

      const confirmed = yield* recordWith({
        amount: "1234567,5",
        day: Option.some("2026-01-15"),
        category: Option.some(categoryIds.viajes),
        counterparty: "Tiquetes",
        notes: "Cartagena",
      });

      expect(confirmed.route).toStrictEqual(routeNamed("registrar"));
      expect(confirmed.quickRecord).toMatchObject({ draft: emptyDraft, confirmations: 1 });

      yield* until(savedAll(9));
      yield* recordWith({
        direction: "inflow",
        amount: "2000",
        day: Option.some("2026-01-14"),
        counterparty: " ",
      });

      const settled = yield* until(savedAll(10));

      expect(settled.feedRows.slice(-2)).toMatchObject([
        {
          amount: "COP 1.234.567,50",
          direction: "outflow",
          day: "2026-01-15",
          categoryId: categoryIds.viajes,
          counterparty: Option.some("Tiquetes"),
        },
        {
          amount: "COP 2.000,00",
          direction: "inflow",
          day: "2026-01-14",
          categoryId: categoryIds.ingresos,
          counterparty: Option.none(),
        },
      ]);
      expect(transactionsIn(settled).at(-2)?.notes).toStrictEqual(Option.some("Cartagena"));
      expect(yield* stored).toStrictEqual([]);
    })
  );

  it.effect("pages older Transactions of Inicio until the end", () =>
    Effect.gen(function* () {
      const { run, network, opened } = yield* openAsAlice(Option.some("history"));
      const names = Array.from({ length: 70 }, (_, index) => `Comercio ${index + 1}`);

      expect(namesOf(opened.feedRows)).toStrictEqual(names.slice(0, 50));

      const older = yield* run(MoreTransactions.make({}));
      const asked = network.sent("GET /transactions");

      expect(namesOf(older.feedRows)).toStrictEqual(names);
      expect((yield* run(MoreTransactions.make({}))).feed).toStrictEqual(older.feed);
      expect(network.sent("GET /transactions")).toBe(asked);
    })
  );

  it.effect("records once what is sent again, and twice what is recorded twice", () =>
    Effect.gen(function* () {
      const { until, network, recordWith } = yield* openAsAlice();

      network.answerNext(sending, lostAnswer);
      yield* recordWith({ amount: "5000" });
      yield* until(savedAll(1));

      expect(network.sent(sending)).toBe(2);

      yield* recordWith({ amount: "5000" });

      const twice = yield* until(savedAll(2));

      expect(twice.feedRows.map(({ amount }) => amount)).toStrictEqual([
        "COP 5.000,00",
        "COP 5.000,00",
      ]);
    })
  );

  it.effect("records once a failed recording retried from another time zone", () =>
    Effect.gen(function* () {
      const app = yield* openAsAlice();
      const { client, server, memory, network, until, recordWith, reopen, stored } = app;
      const { bearer } = Option.getOrThrow(yield* memory.read);
      const keys = new Set<string>();

      network.answerNext(sending, keepingKeys(keys, lostAnswer));
      network.answerAll(sending, unavailable);
      yield* recordWith({ amount: "7000", day: Option.some("2026-01-15") });
      yield* until(hasFailed);

      const moved = yield* HttpClientRequest.patch(new URL("/user/preferences", server.api)).pipe(
        HttpClientRequest.bearerToken(Redacted.value(bearer)),
        HttpClientRequest.bodyJsonUnsafe({ locale: "es-CO", timeZone: "Asia/Tokyo" }),
        client.execute
      );

      expect(moved.status).toBe(200);

      const reopened = yield* reopen;
      const signedIn = yield* reopened.run(State.make({}));

      expect(signedIn.session).toMatchObject({ user: { timeZone: "Asia/Tokyo" } });

      const failed = yield* reopened.until(hasFailed);

      expect(transactionsIn(failed)).toHaveLength(1);
      expect(network.sent(sending)).toBe(4);

      network.answerAll(sending, keepingKeys(keys, normally));
      yield* reopened.run(RetryRecording.make({}));
      yield* reopened.until(savedAll(1));

      const refreshed = yield* reopened.run(RefreshDashboard.make({}));

      expect(keys.size).toBe(1);
      expect(network.sent(sending)).toBe(5);
      expect(refreshed.feedRows).toMatchObject([{ amount: "COP 7.000,00", day: "2026-01-15" }]);
      expect(yield* stored).toStrictEqual([]);
    })
  );

  it.effect("is shared by separate commands of one running host", () =>
    Effect.gen(function* () {
      const { server, execute, run } = yield* startHost;

      expect(yield* run(["state"])).toStrictEqual({ exitCode: 0, reply: signedOutState });
      expect(yield* run(["login", "--as", "nobody"])).toStrictEqual({
        exitCode: 1,
        reply: { error: "ApprovalRefused" },
      });
      expect(yield* run(["login", "--as", "alice"])).toMatchObject({
        exitCode: 0,
        reply: { session: { user: { id: server.users.alice } } },
      });

      const chosen = {
        direction: "inflow",
        amount: "45.000,5",
        day: Option.some("2026-01-15"),
        category: Option.some(categoryIds.viajes),
        counterparty: "",
        notes: "Reembolso del hotel",
      };

      const drafted = yield* run([
        "draft",
        "--direction",
        "inflow",
        "--amount",
        "45000,5",
        "--day",
        "2026-01-15",
        "--category",
        categoryIds.viajes,
        "--notes",
        "Reembolso del hotel",
      ]);

      expect(drafted).toMatchObject({ reply: { quickRecord: { draft: chosen } } });

      const refusals = yield* Effect.forEach(
        [
          ["detail", "color"],
          ["draft", "--color", "red"],
          ["draft", "--amount", "45.00"],
        ],
        (args) => execute(args),
        { concurrency: "unbounded" }
      );

      expect(refusals.map(({ exitCode, output }) => [exitCode, output])).toStrictEqual([
        [2, ""],
        [2, ""],
        [2, ""],
      ]);
      expect(refusals[0]?.errors).toContain("Usage:");

      const reset = yield* run(["draft", "--day", "today", "--category", "automatic"]);

      expect(reset).toMatchObject({
        reply: {
          quickRecord: { draft: { ...chosen, day: Option.none(), category: Option.none() } },
        },
      });

      yield* run(["record"]);

      expect(yield* run(["recover"])).toMatchObject({
        exitCode: 0,
        reply: {
          session: { user: { id: server.users.alice } },
          quickRecord: { draft: emptyDraft, confirmations: 1 },
          openedPage: Option.some("https://app.fidyapp.com/login"),
        },
      });

      yield* run(["logout"]);

      expect(yield* run(["state"])).toStrictEqual({
        exitCode: 0,
        reply: { ...signedOutState, openedPage: Option.some("https://app.fidyapp.com/login") },
      });
    })
  );
});
