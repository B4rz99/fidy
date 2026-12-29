import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import { type Transaction, type TransactionId, categoryIds } from "@fidy/server/client";
import { formatMoneyWithCode } from "@fidy/server/money";
import {
  Array as Arr,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Match,
  Option,
  Predicate,
  Schedule,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  type AppCommand,
  type AppServices,
  type AppState,
  Login,
  Logout,
  Open,
  State,
  runCommand,
} from "@/commands/catalog";
import { postToFixture } from "@/commands/login-approval.fixture";
import { ChangePresence } from "@/features/app-lock/contract";
import { MoreTransactions, OpenCategory, RefreshDashboard } from "@/features/dashboard/contract";
import { type DraftChanges, EditDraft, OpenDetail } from "@/features/quick-record/contract";
import {
  AnswerQuestion,
  AskDeletion,
  ChangeFilters,
  ClearFilters,
  HideCorrectionFailure,
  HistoryFailed,
  LeaveCorrection,
  OpenCorrection,
  OpenHistoryPanel,
  RetryCorrection,
  SaveCorrection,
  noFilters,
} from "@/features/transactions/contract";
import { Correccion, Inicio, Movimientos } from "@/navigation/routes";
import { nativeHttpClient } from "@/runtime";
import type { SessionFailure } from "@/session/contract";
import { historyPageSize } from "@/session/ledger-client";
import { CorrectionModel } from "@/features/transactions/model";
import { type Observed, impatientClock, localApp, observedOnce, storedBearer } from "./local-app";
import { LocalServerProcess, localServer } from "./local-server";
import {
  admitted,
  answeredLate,
  appliedYetUnavailable,
  heldUntil,
  limited,
  lostAnswer,
  missing,
  pairingProxy,
  refusedAsInvalid,
  unavailable,
} from "./pairing-proxy";

const searchPath = "/transactions/search";

const historyLength = 70;

const historyApp = Effect.fn(function* (ledger: string) {
  const server = yield* localServer;
  const proxy = yield* pairingProxy(server.api);

  yield* postToFixture({
    client: yield* HttpClient.HttpClient,
    url: new URL("/seed", server.fixtures),
    body: { as: "alice", ledger },
  });

  const inApp = yield* localApp({ api: proxy.api, fixtures: server.fixtures });

  const { live, impatient, waitsToRetry } = yield* impatientClock;

  const run = (command: AppCommand): Effect.Effect<AppState, SessionFailure> =>
    inApp<AppState, SessionFailure>(
      runCommand(command).pipe(
        Effect.provideService(Clock.Clock, Predicate.isTagged(command, "login") ? live : impatient)
      ) satisfies Effect.Effect<AppState, SessionFailure, AppServices>
    );

  const until = (reached: (state: Observed) => boolean): Effect.Effect<Observed> =>
    inApp(observedOnce(reached));

  const correct = (
    id: TransactionId,
    changes: DraftChanges
  ): Effect.Effect<AppState, SessionFailure> =>
    run(OpenCorrection.make({ id })).pipe(
      Effect.andThen(run(EditDraft.make({ changes }))),
      Effect.andThen(run(SaveCorrection.make({})))
    );

  yield* run(Login.make({ as: "alice" }));

  const sendElsewhere = Effect.fnUntraced(function* (
    path: string,
    body: Parameters<typeof HttpClientRequest.bodyJsonUnsafe>[1]
  ) {
    const bearer = Option.getOrThrow(yield* inApp(storedBearer));

    yield* (yield* HttpClient.HttpClient)
      .execute(
        HttpClientRequest.post(new URL(path, server.api)).pipe(
          HttpClientRequest.bearerToken(bearer),
          HttpClientRequest.bodyJsonUnsafe(body)
        )
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 20 })
      );
  });

  return {
    proxy,
    run,
    sendElsewhere,
    returnToMovimientos: inApp(
      CorrectionModel.pipe(Effect.flatMap((model) => model.followRoute(Movimientos.make({}))))
    ),
    until,
    correct,
    waitsToRetry,
    opened: yield* run(Open.make({ route: Movimientos.make({}) })),
  };
});

const loaded = ({ history }: Observed): ReadonlyArray<Transaction> =>
  Match.value(history).pipe(
    Match.tag("Ready", ({ transactions }) => transactions),
    Match.orElse(({ _tag }) => {
      throw new Error(`Expected a loaded history, got ${_tag}`);
    })
  );

const names = ({ historyRows }: Observed): ReadonlyArray<string> =>
  historyRows.flatMap(({ counterparty }) => Option.toArray(counterparty));

const inicioNames = ({ feedRows }: Observed): ReadonlyArray<string> =>
  feedRows.flatMap(({ counterparty }) => Option.toArray(counterparty));

const failures = ({ corrections }: Observed): number =>
  corrections.sent.filter(({ status }) => status === "Failed").length;

const failedKeys = ({ corrections }: Observed): ReadonlyArray<string> =>
  corrections.sent.flatMap(({ key, status }) => (status === "Failed" ? [key] : []));

const allSaved = ({ corrections }: Observed): boolean => corrections.sent.length === 0;

const named = (state: Observed, name: string): Transaction =>
  Option.getOrThrow(
    Arr.findFirst(loaded(state), ({ counterparty }) => Option.contains(counterparty, name))
  );

const pathOf = ({ id }: Transaction): string => `/transactions/${id}`;

const fourTimes = (answer: typeof unavailable): ReadonlyArray<typeof unavailable> =>
  Array.from({ length: 4 }, () => answer);

const appliedUnanswered = [unavailable, unavailable, appliedYetUnavailable, unavailable];

const correctedUnanswered = [admitted, ...appliedUnanswered];

const search = (text: string): AppCommand => ChangeFilters.make({ changes: { text } });

it.layer(
  LocalServerProcess.layer.pipe(
    Layer.provideMerge(Layer.merge(BunServices.layer, nativeHttpClient))
  ),
  { excludeTestServices: true }
)("the Transactions in Movimientos", (it) => {
  it.effect("narrows the history by text, kind, Category and period", () =>
    Effect.gen(function* () {
      const { run, opened } = yield* historyApp("full");

      expect(names(opened)).toHaveLength(8);
      expect(["Hoy", "Ayer"]).toContain(opened.dayHeadings[0]);
      expect(names(yield* run(search("exito")))).toEqual(["Éxito"]);
      expect(names(yield* run(search(" e ")))).toHaveLength(8);

      const incomes = ChangeFilters.make({ changes: { direction: Option.some("inflow") } });

      expect(names(yield* run(incomes))).toEqual(["Acme S.A."]);

      const restaurants = ChangeFilters.make({
        changes: { direction: Option.none(), category: Option.some(categoryIds.restaurantes) },
      });

      expect(names(yield* run(restaurants))).toEqual(["El Corral", "Crepes & Waffles"]);
      expect(names(yield* run(search("corral")))).toEqual(["El Corral"]);

      const lastMonth = ChangeFilters.make({ changes: { period: Option.some("last-month") } });

      const empty = yield* run(lastMonth);

      expect(names(empty)).toEqual([]);
      expect(empty.dayHeadings).toEqual([]);

      const cleared = yield* run(ClearFilters.make({}));

      expect(cleared.historyFilters).toEqual(noFilters);
      expect(names(cleared)).toEqual(names(opened));
    })
  );

  it.effect("pages older matches of a search until they end", () =>
    Effect.gen(function* () {
      const { run } = yield* historyApp("history");

      expect(names(yield* run(search("comercio")))).toHaveLength(historyPageSize);
      expect(names(yield* run(MoreTransactions.make({})))).toEqual(
        Array.from({ length: historyLength }, (_, index) => `Comercio ${index + 1}`)
      );
      expect(names(yield* run(MoreTransactions.make({})))).toHaveLength(historyLength);
    })
  );

  it.effect("shows the latest search when an earlier one answers late", () =>
    Effect.gen(function* () {
      const { proxy, run } = yield* historyApp("full");
      const released = yield* Deferred.make<void>();
      const first = yield* proxy.askedNext(searchPath, heldUntil(Deferred.await(released)));
      const late = yield* Effect.forkChild(run(search("cabify")));

      yield* first.asked;
      expect(names(yield* run(search("claro")))).toEqual(["Claro"]);

      yield* Deferred.succeed(released, undefined);
      yield* Fiber.await(late);
      expect(names(yield* run(Open.make({ route: Movimientos.make({}) })))).toEqual(["Claro"]);
    })
  );

  it.effect("never shows other Transactions as the result of a search that failed", () =>
    Effect.gen(function* () {
      const { proxy, run } = yield* historyApp("full");

      proxy.answerNext(searchPath, unavailable);
      expect((yield* run(search("claro"))).history).toEqual(
        HistoryFailed.make({ filters: { ...noFilters, text: "claro" } })
      );

      expect(names(yield* run(RefreshDashboard.make({})))).toEqual(["Claro"]);

      proxy.answerNext(searchPath, unavailable);
      const kept = yield* run(RefreshDashboard.make({}));

      expect(kept.history).toMatchObject({ refreshFailed: true, reloading: false });
      expect(names(kept)).toEqual(["Claro"]);
    })
  );

  it.effect("loads again what failed on returning to Movimientos", () =>
    Effect.gen(function* () {
      const { proxy, run, until, returnToMovimientos } = yield* historyApp("full");

      proxy.answerNext(searchPath, unavailable);
      yield* run(search("claro"));
      yield* run(Open.make({ route: Inicio.make({}) }));
      yield* returnToMovimientos;
      expect(names(yield* until(({ history }) => Predicate.isTagged(history, "Ready")))).toEqual([
        "Claro",
      ]);
    })
  );

  it.effect("arrives from an Inicio bar with its Category and period as the only filters", () =>
    Effect.gen(function* () {
      const { run } = yield* historyApp("full");

      expect((yield* run(search("zzz"))).dayHeadings).toEqual([]);

      const { dayHeadings } = yield* run(Open.make({ route: Inicio.make({}) }));

      expect(["Hoy", "Ayer"]).toContain(dayHeadings[0]);

      const opened = yield* run(OpenCategory.make({ category: categoryIds.mercado }));

      expect(opened.route).toEqual(Movimientos.make({}));
      expect(opened.historyFilters).toEqual({
        ...noFilters,
        category: Option.some(categoryIds.mercado),
        period: Option.some("this-month"),
      });
      expect(names(opened)).toEqual(["Éxito"]);
    })
  );

  it.effect("corrects every fact at once and keeps the original time when the day stays", () =>
    Effect.gen(function* () {
      const { proxy, run, until, opened } = yield* historyApp("full");
      const corral = named(opened, "El Corral");
      const editing = yield* run(OpenCorrection.make({ id: corral.id }));

      expect(editing.route).toEqual(Correccion.make({}));
      expect(editing.dayHeadings).toEqual([]);
      expect(editing.corrections.open).toMatchObject(
        Option.some({
          draft: {
            direction: "outflow",
            amount: "48.500",
            category: Option.some(categoryIds.restaurantes),
            counterparty: "El Corral",
            notes: "",
          },
        })
      );

      yield* run(
        EditDraft.make({
          changes: { amount: "52000,5", counterparty: "Corral Gourmet", notes: "Con Laura" },
        })
      );

      const released = yield* Deferred.make<void>();
      const sent = yield* proxy.askedNext(pathOf(corral), heldUntil(Deferred.await(released)));
      const saving = yield* run(SaveCorrection.make({}));

      yield* sent.asked;
      expect(saving.route).toEqual(Movimientos.make({}));
      expect(names(saving)).toContain("Corral Gourmet");
      expect(saving.corrections.confirmed).toEqual({ outcome: "Corrected", count: 1 });
      expect(names(saving)).not.toContain("El Corral");
      expect(inicioNames(saving)).toContain("Corral Gourmet");

      yield* Deferred.succeed(released, undefined);

      const settled = yield* until(allSaved);
      const saved = named(settled, "Corral Gourmet");

      expect(saved).toMatchObject({
        id: corral.id,
        revision: 1,
        occurredAt: corral.occurredAt,
        notes: Option.some("Con Laura"),
      });
      expect(formatMoneyWithCode({ money: saved.money, locale: "es-CO" })).toBe("COP 52.000,50");
      yield* until((state) => inicioNames(state).includes("Corral Gourmet"));
    })
  );

  it.effect(
    "clears a Counterparty, moves the day, also back to today, and leaves the rest alone",
    () =>
      Effect.gen(function* () {
        const { run, until, opened } = yield* historyApp("full");
        const cabify = named(opened, "Cabify");

        yield* run(OpenCorrection.make({ id: cabify.id }));
        yield* run(
          EditDraft.make({
            changes: { counterparty: " ", day: Option.some("2026-01-15") },
          })
        );
        yield* run(SaveCorrection.make({}));

        const settled = yield* until(allSaved);
        const saved = Arr.findFirst(loaded(settled), ({ id }) => id === cabify.id);

        expect(settled.historyRows.at(-1)?.id).toBe(cabify.id);
        expect(saved).toMatchObject(
          Option.some({
            counterparty: Option.none(),
            money: cabify.money,
            categoryId: cabify.categoryId,
          })
        );
        expect(DateTime.formatIso(Option.getOrThrow(saved).occurredAt)).toBe(
          "2026-01-15T05:00:00.000Z"
        );

        yield* run(OpenCorrection.make({ id: cabify.id }));

        const today = yield* run(
          EditDraft.make({ changes: { day: Option.none(), category: Option.none() } })
        );

        expect(today.corrections.open).toMatchObject(
          Option.some({
            draft: {
              day: Option.fromUndefinedOr(opened.historyRows[0]?.day),
              category: Option.some(cabify.categoryId),
            },
          })
        );
      })
  );

  it.effect("asks before leaving with changes and sends nothing without them", () =>
    Effect.gen(function* () {
      const { proxy, run, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(SaveCorrection.make({}));
      expect(proxy.requests(pathOf(claro))).toBe(0);

      expect((yield* run(LeaveCorrection.make({}))).route).toEqual(Movimientos.make({}));

      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(OpenDetail.make({ detail: Option.some("notes") }));
      yield* run(EditDraft.make({ changes: { notes: "Plan nuevo" } }));

      const asked = yield* run(LeaveCorrection.make({}));

      expect(asked.route).toEqual(Correccion.make({}));
      expect(asked.corrections.open).toMatchObject(
        Option.some({ question: Option.some("Discard") })
      );

      const kept = yield* run(AnswerQuestion.make({ accepted: false }));

      expect(kept.corrections.open).toMatchObject(
        Option.some({ question: Option.none(), draft: { notes: "Plan nuevo" } })
      );

      yield* run(LeaveCorrection.make({}));
      const left = yield* run(AnswerQuestion.make({ accepted: true }));

      expect(left.route).toEqual(Movimientos.make({}));
      expect(left.corrections.open).toEqual(Option.none());
      expect(proxy.requests(pathOf(claro))).toBe(0);
    })
  );

  it.effect("refuses an amount of zero", () =>
    Effect.gen(function* () {
      const { proxy, run, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(EditDraft.make({ changes: { amount: "0" } }));

      const refused = yield* run(SaveCorrection.make({}));

      expect(refused.route).toEqual(Correccion.make({}));
      expect(refused.corrections.open).toMatchObject(Option.some({ missingAmount: true }));
      expect(proxy.requests(pathOf(claro))).toBe(0);
    })
  );

  it.effect("saves once by itself when the answer is lost", () =>
    Effect.gen(function* () {
      const { proxy, run, until, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), admitted, lostAnswer);
      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(EditDraft.make({ changes: { notes: "Plan nuevo" } }));
      yield* run(SaveCorrection.make({}));

      const settled = yield* until(allSaved);

      expect(named(settled, "Claro")).toMatchObject({
        revision: 1,
        notes: Option.some("Plan nuevo"),
      });
    })
  );

  it.effect("shows the saved Transaction again when a correction fails, until it is retried", () =>
    Effect.gen(function* () {
      const { proxy, run, until, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...fourTimes(unavailable));
      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(EditDraft.make({ changes: { counterparty: "Movistar" } }));
      yield* run(SaveCorrection.make({}));

      const failed = yield* until((state) => failures(state) === 1);

      expect(names(failed)).toContain("Claro");
      expect(names(failed)).not.toContain("Movistar");
      expect(inicioNames(failed)).toContain("Claro");

      yield* run(HideCorrectionFailure.make({ key: failedKeys(failed)[0] ?? "" }));
      expect((yield* run(RetryCorrection.make({}))).corrections.sent).toMatchObject([
        { status: "FailureHidden" },
      ]);

      yield* run(ChangePresence.make({ presence: "background" }));
      yield* run(ChangePresence.make({ presence: "active" }));
      yield* run(RetryCorrection.make({}));

      const settled = yield* until(allSaved);

      expect(names(settled)).toContain("Movistar");
    })
  );

  it.effect("deletes only after confirming, once the server did it", () =>
    Effect.gen(function* () {
      const { proxy, run, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(AskDeletion.make({}));
      yield* run(AnswerQuestion.make({ accepted: false }));
      expect(proxy.requests(pathOf(claro))).toBe(0);

      proxy.answerNext(pathOf(claro), ...fourTimes(unavailable));
      yield* run(AskDeletion.make({}));

      const failed = yield* run(AnswerQuestion.make({ accepted: true }));

      expect(failed.route).toEqual(Correccion.make({}));
      expect(failed.corrections.open).toMatchObject(
        Option.some({ question: Option.some("DeletionFailed") })
      );

      const deleted = yield* run(AnswerQuestion.make({ accepted: true }));

      expect(deleted.route).toEqual(Movimientos.make({}));
      expect(names(deleted)).not.toContain("Claro");
      expect(deleted.corrections.confirmed).toEqual({ outcome: "Deleted", count: 1 });
      expect(names(deleted)).toHaveLength(7);
      expect(names(yield* run(RefreshDashboard.make({})))).toHaveLength(7);
    })
  );

  it.effect("keeps both changes when two quick corrections fail, hiding only the one swiped", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...fourTimes(unavailable), ...fourTimes(unavailable));
      yield* correct(claro.id, { counterparty: "Movistar" });
      yield* correct(claro.id, { notes: "Plan nuevo" });
      const failed = yield* until((state) => failures(state) === 2);
      const [first = ""] = failedKeys(failed);
      const hidden = yield* run(HideCorrectionFailure.make({ key: first }));

      expect(hidden.corrections.sent.map(({ status }) => status)).toEqual([
        "FailureHidden",
        "Failed",
      ]);

      yield* run(ChangePresence.make({ presence: "background" }));
      yield* run(ChangePresence.make({ presence: "active" }));
      yield* run(RetryCorrection.make({}));
      expect(names(yield* until(({ corrections }) => corrections.sent.length === 1))).toContain(
        "Movistar"
      );

      yield* run(RetryCorrection.make({}));
      expect(named(yield* until(allSaved), "Movistar")).toMatchObject({
        revision: 2,
        notes: Option.some("Plan nuevo"),
      });
    })
  );

  it.effect("never offers to retry a correction that a later one replaced", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...correctedUnanswered);
      yield* correct(claro.id, { notes: "primera" });
      yield* correct(claro.id, { notes: "segunda" });
      yield* until(allSaved);

      yield* run(RetryCorrection.make({}));
      expect(named(yield* run(RefreshDashboard.make({})), "Claro")).toMatchObject({
        revision: 2,
        notes: Option.some("segunda"),
      });
    })
  );

  it.effect("retries the latest value when two corrections of the same fact fail", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...correctedUnanswered, ...correctedUnanswered);
      yield* correct(claro.id, { notes: "primera" });
      yield* correct(claro.id, { notes: "segunda" });
      yield* until((state) => failures(state) === 1);

      yield* run(RetryCorrection.make({}));
      yield* until(allSaved);
      expect(named(yield* run(RefreshDashboard.make({})), "Claro")).toMatchObject({
        revision: 2,
        notes: Option.some("segunda"),
      });
    })
  );

  it.effect("sends the latest value when neither correction of a fact reached the server", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...fourTimes(unavailable), ...fourTimes(unavailable));
      yield* correct(claro.id, { notes: "primera", counterparty: "Movistar" });
      yield* correct(claro.id, { notes: "segunda" });
      yield* until((state) => failures(state) === 2);

      yield* run(RetryCorrection.make({}));

      const first = yield* until(({ corrections }) => corrections.sent.length === 1);

      expect(named(first, "Movistar").notes).toEqual(Option.none());
      yield* run(RetryCorrection.make({}));
      expect(named(yield* until(allSaved), "Movistar")).toMatchObject({
        notes: Option.some("segunda"),
      });
    })
  );

  it.effect("saves a correction opened while an earlier one is retried", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...fourTimes(unavailable));
      yield* correct(claro.id, { notes: "primera" });
      yield* until((state) => failures(state) === 1);
      yield* correct(claro.id, { counterparty: "Movistar" });
      yield* until(({ corrections }) => corrections.sent.length === 1);

      const released = yield* Deferred.make<void>();
      const reading = yield* proxy.askedNext(pathOf(claro), heldUntil(Deferred.await(released)));

      yield* run(RetryCorrection.make({}));
      yield* reading.asked;
      yield* correct(claro.id, { notes: "segunda" });
      yield* Deferred.succeed(released, undefined);
      expect(named(yield* until(allSaved), "Movistar")).toMatchObject({
        revision: 3,
        notes: Option.some("segunda"),
      });
    })
  );

  it.effect("saves the correction that follows one the server did not answer", () =>
    Effect.gen(function* () {
      const { proxy, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...fourTimes(unavailable));
      yield* correct(claro.id, { notes: "primera" });
      yield* correct(claro.id, { notes: "segunda" });
      expect(named(yield* until(allSaved), "Claro")).toMatchObject({
        revision: 1,
        notes: Option.some("segunda"),
      });
    })
  );

  it.effect("says that the Transaction of a correction was deleted elsewhere", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      yield* until((state) => inicioNames(state).includes("Claro"));
      proxy.answerNext(pathOf(claro), admitted, missing, missing);
      yield* correct(claro.id, { counterparty: "Movistar" });

      const gone = yield* until(({ corrections }) => corrections.sent[0]?.status === "Gone");

      expect(names(gone)).toHaveLength(names(opened).length - 1);
      expect(inicioNames(gone)).not.toContain("Claro");
      expect(inicioNames(yield* run(RefreshDashboard.make({})))).not.toContain("Claro");
      expect((yield* run(RetryCorrection.make({}))).corrections.sent).toHaveLength(1);

      const [{ key } = { key: "" }] = gone.corrections.sent;

      const dismissed = yield* run(HideCorrectionFailure.make({ key }));
      expect(allSaved(dismissed)).toBe(true);
      expect(inicioNames(dismissed)).not.toContain("Claro");
    })
  );

  it.effect("keeps every loaded page when a correction ends after its Transaction is deleted", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct } = yield* historyApp("history");
      const paged = yield* run(MoreTransactions.make({}));
      const older = named(paged, "Comercio 60");
      const processed = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();

      proxy.answerNext(pathOf(older), admitted, answeredLate({ processed, released }));
      yield* correct(older.id, { notes: "Plan nuevo" });
      yield* Deferred.await(processed);
      yield* run(OpenCorrection.make({ id: older.id }));
      yield* run(AskDeletion.make({}));
      yield* run(AnswerQuestion.make({ accepted: true }));
      yield* Deferred.succeed(released, undefined);
      yield* correct(named(paged, "Comercio 1").id, { counterparty: "Tienda" });

      const settled = yield* until(allSaved);

      expect(settled.history).toMatchObject({ reloading: false });
      expect(names(settled)).toHaveLength(historyLength - 1);
    })
  );

  it.effect(
    "opens the filters, loading again what failed, and closes them on leaving Movimientos",
    () =>
      Effect.gen(function* () {
        const { proxy, run } = yield* historyApp("full");

        proxy.answerNext(searchPath, unavailable);
        expect((yield* run(search("claro"))).history).toEqual(
          HistoryFailed.make({ filters: { ...noFilters, text: "claro" } })
        );

        const filtering = yield* run(OpenHistoryPanel.make({ panel: Option.some("filters") }));

        expect(filtering.historyPanel).toEqual(Option.some("filters"));
        expect(names(filtering)).toEqual(["Claro"]);

        yield* run(OpenHistoryPanel.make({ panel: Option.some("search") }));
        expect((yield* run(Open.make({ route: Inicio.make({}) }))).historyPanel).toEqual(
          Option.none()
        );
      })
  );

  it.effect("keeps an earlier failed change that a new correction does not touch", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...fourTimes(unavailable));
      yield* correct(claro.id, { notes: "Plan nuevo", counterparty: "Movistar" });
      yield* until((state) => failures(state) === 1);
      yield* correct(claro.id, { counterparty: "Tigo" });
      yield* until(({ corrections }) => corrections.sent.length === 1);

      yield* run(RetryCorrection.make({}));
      expect(named(yield* until(allSaved), "Tigo")).toMatchObject({
        notes: Option.some("Plan nuevo"),
      });
    })
  );

  it.effect("corrects the chosen Transaction after another client linked it to a second one", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, sendElsewhere } = yield* historyApp("full");

      yield* Effect.forEach(["Uno", "Dos"], (counterparty) =>
        sendElsewhere("/transactions", {
          money: { amount: "777", currency: "COP" },
          direction: "outflow",
          counterparty,
          categoryId: categoryIds.mercado,
          occurredAt: "2026-01-20T15:00:00.000Z",
        })
      );

      const both = yield* run(RefreshDashboard.make({}));
      const [uno, dos] = [named(both, "Uno"), named(both, "Dos")];

      yield* correct(uno.id, { notes: "Antes" });
      yield* until(allSaved);
      yield* sendElsewhere("/transactions/link", {
        firstTransactionId: uno.id,
        secondTransactionId: dos.id,
      });
      proxy.answerNext(pathOf(dos), ...correctedUnanswered);
      yield* correct(dos.id, { notes: "Después" });
      yield* until((state) => failures(state) === 1);
      yield* run(RetryCorrection.make({}));

      const settled = yield* until((state) => allSaved(state) || failures(state) === 1);

      expect(settled.corrections.sent).toEqual([]);

      const ids = settled.historyRows.map(({ id }) => id);

      expect(ids).toHaveLength(new Set(ids).size);
    })
  );

  it.effect("lists a moved Transaction once in Inicio when its answer was lost", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("history");
      const first = named(opened, "Comercio 1");

      yield* until((state) => inicioNames(state).includes("Comercio 1"));
      proxy.answerNext(pathOf(first), ...correctedUnanswered);
      yield* correct(first.id, { day: Option.some("2020-01-15") });
      yield* until((state) => failures(state) === 1);
      yield* run(Open.make({ route: Inicio.make({}) }));

      const restarted = yield* run(MoreTransactions.make({}));

      expect(inicioNames(restarted)).toHaveLength(historyPageSize);
      expect(inicioNames(restarted)).not.toContain("Comercio 1");

      const paged = yield* run(MoreTransactions.make({}));

      expect(inicioNames(paged).filter((name) => name === "Comercio 1")).toHaveLength(1);
    })
  );

  it.effect("keeps a saved correction in Inicio when the reloads around it fail", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const released = yield* Deferred.make<void>();

      yield* run(Open.make({ route: Inicio.make({}) }));

      const asked = yield* Deferred.make<void>();

      proxy.answerNext(
        "/transactions",
        (forwarded) =>
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(released)),
            Effect.andThen(unavailable(forwarded))
          ),
        unavailable
      );

      const refreshing = yield* Effect.forkChild(run(RefreshDashboard.make({})));

      yield* Deferred.await(asked);
      yield* correct(named(opened, "Claro").id, { counterparty: "Movistar" });
      yield* until(allSaved);
      yield* Deferred.succeed(released, undefined);
      yield* Fiber.await(refreshing);

      const kept = yield* until(
        ({ feed }) => Predicate.isTagged(feed, "Ready") && feed.refreshFailed
      );

      expect(inicioNames(kept)).toContain("Movistar");
    })
  );

  it.effect("keeps every loaded page after correcting an older Transaction", () =>
    Effect.gen(function* () {
      const { run, until, correct } = yield* historyApp("history");
      const paged = yield* run(MoreTransactions.make({}));

      yield* correct(named(paged, "Comercio 60").id, { counterparty: "Tienda" });

      const settled = yield* until(allSaved);

      expect(names(settled)).toHaveLength(historyLength);
      expect(names(settled)).toContain("Tienda");
    })
  );

  it.effect("hides a correction that leaves the filter at once", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const exito = named(opened, "Éxito");

      yield* run(ChangeFilters.make({ changes: { category: Option.some(categoryIds.mercado) } }));
      const released = yield* Deferred.make<void>();
      yield* proxy.askedNext(pathOf(exito), heldUntil(Deferred.await(released)));

      const saving = yield* correct(exito.id, {
        category: Option.some(categoryIds.restaurantes),
      });

      expect(names(saving)).toEqual([]);

      yield* Deferred.succeed(released, undefined);
      expect(names(yield* until(allSaved))).toEqual([]);
    })
  );

  it.effect("keeps a saved correction when the filter changes meanwhile", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");
      const released = yield* Deferred.make<void>();
      const processed = yield* Deferred.make<void>();
      const listed = yield* Deferred.make<void>();

      yield* proxy.askedNext(pathOf(claro), heldUntil(Deferred.await(released)));
      yield* correct(claro.id, { notes: "Plan nuevo" });
      proxy.answerNext("/transactions", answeredLate({ processed, released: listed }));

      const filtering = yield* Effect.forkChild(
        run(ChangeFilters.make({ changes: { direction: Option.some("outflow") } }))
      );

      yield* Deferred.await(processed);
      yield* Deferred.succeed(released, undefined);
      yield* until(allSaved);
      yield* Deferred.succeed(listed, undefined);
      yield* Fiber.await(filtering);

      expect(named(yield* run(State.make({})), "Claro")).toMatchObject({
        revision: 1,
        notes: Option.some("Plan nuevo"),
      });
    })
  );

  it.effect("finishes a deletion whose answer was lost", () =>
    Effect.gen(function* () {
      const { proxy, run, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), ...appliedUnanswered);
      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(AskDeletion.make({}));

      const unanswered = yield* run(AnswerQuestion.make({ accepted: true }));

      expect(unanswered.corrections.open).toMatchObject(
        Option.some({ question: Option.some("DeletionFailed") })
      );

      const deleted = yield* run(AnswerQuestion.make({ accepted: true }));

      expect(deleted.route).toEqual(Movimientos.make({}));
      expect(names(deleted)).not.toContain("Claro");
    })
  );

  it.effect("tells a deletion the server refuses from one it did not answer", () =>
    Effect.gen(function* () {
      const { proxy, run, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");

      proxy.answerNext(pathOf(claro), refusedAsInvalid);
      yield* run(OpenCorrection.make({ id: claro.id }));
      yield* run(AskDeletion.make({}));

      const refused = yield* run(AnswerQuestion.make({ accepted: true }));

      expect(refused.corrections.open).toMatchObject(
        Option.some({ question: Option.some("DeletionRefused") })
      );
      expect(proxy.requests(pathOf(claro))).toBe(1);
    })
  );

  it.effect(
    "changes nothing while deleting, and leaves another open correction alone when it ends late",
    () =>
      Effect.gen(function* () {
        const { proxy, run, opened } = yield* historyApp("full");
        const claro = named(opened, "Claro");
        const released = yield* Deferred.make<void>();
        const deletion = yield* proxy.askedNext(pathOf(claro), heldUntil(Deferred.await(released)));

        yield* run(OpenCorrection.make({ id: claro.id }));
        yield* run(EditDraft.make({ changes: { notes: "Plan nuevo" } }));
        yield* run(AskDeletion.make({}));
        const deleting = yield* Effect.forkChild(run(AnswerQuestion.make({ accepted: true })));

        yield* deletion.asked;
        yield* run(EditDraft.make({ changes: { notes: "Tarde" } }));

        const ignored = yield* run(SaveCorrection.make({}));

        expect(ignored.corrections).toMatchObject({
          open: Option.some({ draft: { notes: "Plan nuevo" }, question: Option.some("Deleting") }),
          sent: [],
          confirmed: { count: 0 },
        });
        yield* run(Open.make({ route: Movimientos.make({}) }));
        yield* run(OpenCorrection.make({ id: named(opened, "Cabify").id }));
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.await(deleting);

        const state = yield* run(State.make({}));

        expect(state.route).toEqual(Correccion.make({}));
        expect(state.corrections.open).toMatchObject(
          Option.some({ draft: { counterparty: "Cabify" }, question: Option.none() })
        );
        expect(names(state)).not.toContain("Claro");
      })
  );

  it.effect.each(["correction", "deletion"] as const)(
    "never sends a %s again in the WebSession that follows",
    (kind) =>
      Effect.gen(function* () {
        const { proxy, run, waitsToRetry, opened } = yield* historyApp("full");
        const claro = named(opened, "Claro");
        const released = yield* Deferred.make<void>();
        const asked = yield* Deferred.make<void>();
        const before = kind === "correction" ? [admitted] : [];

        proxy.answerNext(pathOf(claro), ...before, (forwarded) =>
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(released)),
            Effect.andThen(unavailable(forwarded))
          )
        );

        yield* run(OpenCorrection.make({ id: claro.id }));
        yield* run(EditDraft.make({ changes: { notes: "Privado" } }));

        if (kind === "deletion") yield* run(AskDeletion.make({}));

        const answering = yield* Effect.forkChild(
          run(
            kind === "correction"
              ? SaveCorrection.make({})
              : AnswerQuestion.make({ accepted: true })
          )
        );

        yield* Deferred.await(asked);
        yield* run(Logout.make({}));
        yield* run(Login.make({ as: "alice" }));
        yield* Deferred.succeed(released, undefined);
        yield* waitsToRetry;
        yield* Fiber.await(answering);

        const next = yield* run(Open.make({ route: Movimientos.make({}) }));

        expect(proxy.requests(pathOf(claro))).toBe(before.length + 1);
        expect(named(next, "Claro")).toMatchObject({ revision: 0, notes: Option.none() });
        expect(next.corrections.sent).toEqual([]);
      })
  );

  it.effect("never repeats a limited search in the WebSession that follows", () =>
    Effect.gen(function* () {
      const { proxy, run } = yield* historyApp("full");
      const released = yield* Deferred.make<void>();

      const reading = yield* proxy.askedNext(searchPath, (forwarded) =>
        Effect.andThen(Deferred.await(released), limited(forwarded))
      );

      const searching = yield* Effect.forkChild(run(search("privado")));

      yield* reading.asked;
      yield* run(Open.make({ route: Inicio.make({}) }));
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));
      yield* Deferred.succeed(released, undefined);
      yield* Fiber.await(searching);

      expect(proxy.requests(searchPath)).toBe(1);
    })
  );

  it.effect("never repeats the limited read of a correction in the WebSession that follows", () =>
    Effect.gen(function* () {
      const { proxy, run, until, correct, opened } = yield* historyApp("full");
      const claro = named(opened, "Claro");
      const released = yield* Deferred.make<void>();

      const reading = yield* proxy.askedNext(pathOf(claro), (forwarded) =>
        Effect.andThen(Deferred.await(released), limited(forwarded))
      );

      yield* correct(claro.id, { notes: "Privado" });
      yield* reading.asked;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "alice" }));

      const next = yield* run(Open.make({ route: Movimientos.make({}) }));

      yield* Deferred.succeed(released, undefined);
      yield* correct(named(next, "Cabify").id, { notes: "Aeropuerto" });
      yield* until(allSaved);

      expect(proxy.requests(pathOf(claro))).toBe(1);
    })
  );

  it.effect("keeps nothing asked of Movimientos while signed out for the next User", () =>
    Effect.gen(function* () {
      const { run } = yield* historyApp("full");

      yield* run(Logout.make({}));
      yield* run(search("privado"));
      yield* run(OpenCategory.make({ category: categoryIds.restaurantes }));
      yield* run(OpenHistoryPanel.make({ panel: Option.some("search") }));
      expect(yield* run(Login.make({ as: "bob" }))).toMatchObject({
        historyFilters: noFilters,
        historyPanel: Option.none(),
      });
    })
  );
});
