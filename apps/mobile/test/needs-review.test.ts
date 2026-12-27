import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import { type Currency, type NeedsReviewItemId, ReviewCommand } from "@fidy/server/client";
import {
  BigDecimal,
  Clock,
  DateTime,
  Deferred,
  type Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  type AppCommand,
  type AppServices,
  type AppState,
  Login,
  Logout,
  Open,
  runCommand,
} from "@/commands/catalog";
import { postToFixture } from "@/commands/login-approval.fixture";
import {
  ConfirmReview,
  EditReview,
  HideReviewFailure,
  OpenReviewFact,
  OriginalUnread,
  RetryReview,
  SearchCurrency,
  SkipReview,
  UndoSkip,
} from "@/features/needs-review/contract";
import { RefreshDashboard } from "@/features/dashboard/contract";
import { currenciesMatching, suggestedCurrencies } from "@/features/needs-review/currencies";
import { NeedsReviewModel } from "@/features/needs-review/model";
import { Movimientos, PorRevisar } from "@/navigation/routes";
import { nativeHttpClient } from "@/runtime";
import type { SessionFailure } from "@/session/contract";
import { type Observed, impatientClock, localApp, observedOnce, storedBearer } from "./local-app";
import { LocalServerProcess, localServer } from "./local-server";
import {
  appliedYetUnavailable,
  heldUntil,
  limited,
  lostAnswer,
  missing,
  pairingProxy,
  refusedAsInvalid,
  unavailable,
} from "./pairing-proxy";

const editsPath = "/ingestion/review-workspace/edits";

const commands = ReviewCommand.pipe(Schema.toTaggedUnion("_tag")).cases;

const workspacePath = "/ingestion/review-workspace";

const ReviewPage = Schema.Struct({
  data: Schema.StructWithRest(Schema.Struct({ items: Schema.Array(Schema.Unknown) }), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]),
  next: Schema.Unknown,
});

const onlyFirstItem = (forwarded: Effect.Effect<Response>): Effect.Effect<Response> =>
  forwarded.pipe(
    Effect.flatMap((response) => Effect.tryPromise(() => response.json())),
    Effect.flatMap(Schema.decodeUnknownEffect(ReviewPage)),
    Effect.map(({ data, next }) =>
      Response.json({ data: { ...data, items: data.items.slice(0, 1) }, next })
    ),
    Effect.orDie
  );

const answeredAsIncome = EditReview.make({
  changes: { direction: Option.some("inflow") },
});

const yesterdayInBogota = DateTime.now.pipe(
  Effect.map((now) =>
    now.pipe(
      DateTime.setZoneNamedUnsafe("America/Bogota"),
      DateTime.subtract({ days: 1 }),
      DateTime.formatIsoDate
    )
  )
);

const reviewApp = Effect.fn(function* (reviews: string) {
  const server = yield* localServer;
  const proxy = yield* pairingProxy(server.api);

  yield* postToFixture({
    client: yield* HttpClient.HttpClient,
    url: new URL("/seed", server.fixtures),
    body: { as: "alice", reviews },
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

  const pass = (time: Duration.Input): Effect.Effect<void> =>
    Effect.sleep(time).pipe(Effect.provideService(Clock.Clock, impatient));

  yield* run(Login.make({ as: "alice" }));

  const comeBack = inApp(
    NeedsReviewModel.pipe(
      Effect.service,
      Effect.flatMap(({ reread }) => reread)
    )
  );

  const answerElsewhere = Effect.fnUntraced(function* (command: ReviewCommand) {
    const client = yield* HttpClient.HttpClient;
    const bearer = Option.getOrThrow(yield* inApp(storedBearer));

    const request = yield* HttpClientRequest.post(new URL(editsPath, server.api)).pipe(
      HttpClientRequest.bearerToken(bearer),
      HttpClientRequest.schemaBodyJson(ReviewCommand)(command)
    );

    yield* client
      .execute(request)
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 50 })
      );
  });

  const saveDraft = Effect.fnUntraced(function* (
    id: NeedsReviewItemId,
    amount: string,
    currency: Option.Option<Currency>
  ) {
    const saved = commands.SaveDraft.make({
      id,
      revision: 0,
      draft: {
        amount,
        currency,
        direction: Option.some("outflow"),
        counterparty: "Amazon",
        occurredAt: yield* yesterdayInBogota,
        categoryId: Option.none(),
        userProvidedFields: [],
      },
    });

    yield* answerElsewhere(saved);
  });

  return { proxy, run, until, waitsToRetry, pass, comeBack, saveDraft, answerElsewhere };
});

const openedId = ({ needsReview }: Pick<AppState, "needsReview">): NeedsReviewItemId =>
  Option.getOrThrow(needsReview.open).id;

const allSent = ({ needsReview }: Observed): boolean => needsReview.sent.length === 0;

const hasStatus =
  (status: Observed["needsReview"]["sent"][number]["status"]) =>
  ({ needsReview }: Observed): boolean =>
    needsReview.sent.some((each) => each.status === status);

const names = ({ historyRows }: Pick<AppState, "historyRows">): ReadonlyArray<string> =>
  historyRows.flatMap(({ counterparty }) => Option.toArray(counterparty));

it.layer(
  LocalServerProcess.layer.pipe(
    Layer.provideMerge(Layer.merge(BunServices.layer, nativeHttpClient))
  ),
  { excludeTestServices: true }
)("the movements waiting in Por revisar", (it) => {
  it.effect("records a movement once its missing fact is answered, and opens the next one", () =>
    Effect.gen(function* () {
      const yesterday = yield* yesterdayInBogota;
      const { run, until } = yield* reviewApp("full");

      const listed = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(listed.needsReview.pendingCount).toBe(5);
      expect(names(listed)).toEqual([]);

      const { needsReview: first } = yield* run(Open.make({ route: PorRevisar.make({}) }));

      const { original, ...opened } = Option.getOrThrow(first.open);

      expect(Predicate.isTagged(original, "Text") ? original.text : "").toContain(
        "Descripción: TRANSF BANCOLOMBIA"
      );
      expect(opened).toMatchObject({
        source: "statement",
        facts: { amount: "320.000", counterparty: "Transferencia Bancolombia" },
        missing: ["direction"],
      });

      const { needsReview: refused } = yield* run(ConfirmReview.make({}));

      expect(refused.pendingCount).toBe(5);

      yield* run(answeredAsIncome);
      const { needsReview: next } = yield* run(ConfirmReview.make({}));

      expect(next).toMatchObject({ pendingCount: 4, confirmations: 1 });
      expect(Option.getOrThrow(next.open)).toMatchObject({
        source: "email",
        facts: { amount: "37.900", counterparty: "Rappi" },
        missing: ["day"],
      });

      yield* until(allSent);
      const recorded = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(names(recorded)).toEqual(["Transferencia Bancolombia"]);
      expect(recorded.historyRows[0]).toMatchObject({ direction: "inflow", day: yesterday });
    })
  );

  it.effect("sends nothing when a skip is undone, and skips once nobody undoes it", () =>
    Effect.gen(function* () {
      const { proxy, run, until, pass } = yield* reviewApp("full");
      const first = openedId(yield* run(Open.make({ route: PorRevisar.make({}) })));

      yield* run(answeredAsIncome);
      const skipped = yield* run(SkipReview.make({}));

      expect(skipped.needsReview).toMatchObject({ pendingCount: 4, done: 1, confirmations: 0 });
      expect(openedId(skipped)).not.toBe(first);

      const undone = yield* run(UndoSkip.make({}));

      expect(openedId(undone)).toBe(first);
      expect(undone.needsReview).toMatchObject({ pendingCount: 5, done: 0, sent: [] });

      yield* pass("6 seconds");
      expect(proxy.requests(editsPath)).toBe(0);
      expect(Option.getOrThrow(undone.needsReview.open).missing).toEqual([]);

      yield* run(SkipReview.make({}));
      yield* until(allSent);

      expect(proxy.requests(editsPath)).toBe(1);

      const read = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(read.needsReview.pendingCount).toBe(4);
      expect(names(read)).toEqual([]);
    })
  );

  it.effect("records a movement once when the answer is lost", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, lostAnswer);
      yield* run(ConfirmReview.make({}));
      yield* until(allSent);

      const recorded = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(names(recorded)).toEqual(["Transferencia Bancolombia"]);
      expect(recorded.needsReview.pendingCount).toBe(4);
    })
  );

  it.effect("puts a movement that was not recorded back in the queue until it is retried", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, unavailable, unavailable, unavailable, unavailable);
      yield* run(ConfirmReview.make({}));

      const { needsReview: failed } = yield* until(hasStatus("Failed"));

      expect(failed.pendingCount).toBe(5);

      yield* run(RetryReview.make({}));
      yield* until(allSent);

      const recorded = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(names(recorded)).toEqual(["Transferencia Bancolombia"]);
      expect(recorded.needsReview.pendingCount).toBe(4);
    })
  );

  it.effect("says that a movement stopped waiting before it was confirmed", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");
      const opened = yield* run(Open.make({ route: PorRevisar.make({}) }));
      const { id } = Option.getOrThrow(opened.needsReview.open);

      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, refusedAsInvalid);
      proxy.answerNext(`/ingestion/review-workspace/${id}`, missing);
      yield* run(ConfirmReview.make({}));
      yield* until(hasStatus("Gone"));

      const { needsReview } = yield* run(HideReviewFailure.make({ id }));

      expect(needsReview.sent).toEqual([]);
    })
  );

  it.effect("does not call recorded a movement that was recorded elsewhere with other facts", () =>
    Effect.gen(function* () {
      const { proxy, run, until, answerElsewhere } = yield* reviewApp("full");
      const id = openedId(yield* run(Open.make({ route: PorRevisar.make({}) })));

      yield* answerElsewhere(
        commands.Create.make({
          id,
          revision: 0,
          categoryId: Option.none(),
          extraction: {
            money: { amount: BigDecimal.fromNumberUnsafe(230000), currency: "COP" },
            direction: "outflow",
            counterparty: Option.some("Laura"),
            occurredAt: DateTime.subtract(yield* DateTime.now, { days: 1 }),
          },
        })
      );
      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, limited);
      yield* run(ConfirmReview.make({}));
      yield* until(hasStatus("Gone"));

      expect(names(yield* run(Open.make({ route: Movimientos.make({}) })))).toEqual(["Laura"]);
    })
  );

  it.effect("shows the next movement at once while the server does not answer", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(answeredAsIncome);
      yield* proxy.refuseConnections;
      yield* Effect.forkChild(run(ConfirmReview.make({})));

      const { needsReview } = yield* until(
        ({ needsReview: { open, confirmations } }) => confirmations === 1 && Option.isSome(open)
      );

      expect(Option.getOrThrow(needsReview.open)).toMatchObject({
        source: "email",
        facts: { counterparty: "Rappi" },
      });
    })
  );

  it.effect("goes on to the movements beyond the page it had read", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      proxy.answerNext(workspacePath, ...Array.from({ length: 5 }, () => onlyFirstItem));
      yield* run(Open.make({ route: Movimientos.make({}) }));
      const opened = yield* run(Open.make({ route: PorRevisar.make({}) }));

      proxy.answerNext(workspacePath);

      expect(opened.needsReview.pendingCount).toBe(5);

      yield* run(answeredAsIncome);
      yield* run(ConfirmReview.make({}));

      const { needsReview } = yield* until((state) => Option.isSome(state.needsReview.open));

      expect(needsReview.pendingCount).toBe(4);
      expect(Option.getOrThrow(needsReview.open).source).toBe("email");
    })
  );

  it.effect("starts over when the User leaves, without keeping the unsent answers", () =>
    Effect.gen(function* () {
      const { run } = yield* reviewApp("full");
      const first = openedId(yield* run(Open.make({ route: PorRevisar.make({}) })));

      yield* run(answeredAsIncome);
      const left = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(left.needsReview.open).toEqual(Option.none());

      const back = yield* run(Open.make({ route: PorRevisar.make({}) }));

      expect(openedId(back)).toBe(first);
      expect(Option.getOrThrow(back.needsReview.open).missing).toEqual(["direction"]);
    })
  );

  it.effect("says the movements could not be loaded, and loads them on a retry", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      yield* proxy.refuseConnections;
      yield* run(Open.make({ route: PorRevisar.make({}) }));

      const { needsReview } = yield* until((state) => state.needsReview.opening === "Failed");

      expect(needsReview.open).toEqual(Option.none());

      yield* proxy.acceptConnections;
      const read = proxy.requests(workspacePath);
      const retried = yield* run(RefreshDashboard.make({}));

      expect(proxy.requests(workspacePath)).toBeGreaterThan(read);

      expect(retried.needsReview).toMatchObject({ loading: "Ready", pendingCount: 5 });
      expect(Option.isSome(retried.needsReview.open)).toBe(true);
    })
  );

  it.effect("opens the waiting movement when Fidy comes back with a connection", () =>
    Effect.gen(function* () {
      const { proxy, run, until, comeBack } = yield* reviewApp("full");

      yield* proxy.refuseConnections;
      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* until((state) => state.needsReview.opening === "Failed");
      yield* proxy.acceptConnections;
      yield* comeBack;

      const { needsReview } = yield* until((state) => Option.isSome(state.needsReview.open));

      expect(needsReview.opening).toBe("Idle");
    })
  );

  it.effect("does not call recorded a correction the server never took", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      yield* run(Open.make({ route: Movimientos.make({}) }));
      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, appliedYetUnavailable, unavailable, unavailable, unavailable);
      const first = yield* run(ConfirmReview.make({}));

      yield* until(hasStatus("Failed"));
      const reopened = yield* run(SkipReview.make({}));

      expect(openedId(reopened)).not.toBe(openedId(first));

      yield* run(EditReview.make({ changes: { direction: Option.some("outflow") } }));
      yield* run(ConfirmReview.make({}));
      yield* until(hasStatus("Gone"));

      const { historyRows } = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(historyRows.map(({ direction }) => direction)).toEqual(["inflow"]);
    })
  );

  it.effect("remembers what it tried to record when the movement is skipped and brought back", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      proxy.answerNext(workspacePath, ...Array.from({ length: 20 }, () => onlyFirstItem));
      yield* run(Open.make({ route: Movimientos.make({}) }));
      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, appliedYetUnavailable, unavailable, unavailable, unavailable);
      yield* run(ConfirmReview.make({}));
      yield* until((state) => hasStatus("Failed")(state) && Option.isSome(state.needsReview.open));
      yield* run(SkipReview.make({}));
      yield* run(UndoSkip.make({}));
      yield* run(EditReview.make({ changes: { direction: Option.some("outflow") } }));
      yield* run(ConfirmReview.make({}));
      yield* until(hasStatus("Gone"));
    })
  );

  it.effect("counts as recorded a movement whose skip had failed before", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      proxy.answerNext(workspacePath, ...Array.from({ length: 20 }, () => onlyFirstItem));
      yield* run(Open.make({ route: Movimientos.make({}) }));
      yield* run(Open.make({ route: PorRevisar.make({}) }));
      proxy.answerNext(editsPath, unavailable, unavailable, unavailable, unavailable);
      yield* run(SkipReview.make({}));
      yield* until((state) => hasStatus("Failed")(state) && Option.isSome(state.needsReview.open));
      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, lostAnswer);
      yield* run(ConfirmReview.make({}));

      const { needsReview } = yield* until((state) => allSent(state) || hasStatus("Gone")(state));

      expect(needsReview.sent).toEqual([]);
    })
  );

  it.effect("reads the amount of a draft typed on the web, and asks for one it cannot trust", () =>
    Effect.gen(function* () {
      const { run, saveDraft } = yield* reviewApp("full");
      const first = openedId(yield* run(Open.make({ route: PorRevisar.make({}) })));
      const second = openedId(yield* run(SkipReview.make({})));

      yield* run(UndoSkip.make({}));
      yield* run(Open.make({ route: Movimientos.make({}) }));
      yield* saveDraft(first, "12.99", Option.some("USD"));
      yield* saveDraft(second, "320000,5", Option.some("USD"));

      const { needsReview: ambiguous } = yield* run(Open.make({ route: PorRevisar.make({}) }));

      expect(Option.getOrThrow(ambiguous.open)).toMatchObject({
        facts: { amount: "" },
        missing: ["amount"],
      });

      const { needsReview: grouped } = yield* run(SkipReview.make({}));

      expect(Option.getOrThrow(grouped.open).facts.amount).toBe("320.000,5");
    })
  );

  it.effect("shows and sends nothing of a User in the WebSession of the next one", () =>
    Effect.gen(function* () {
      const { proxy, run, waitsToRetry } = yield* reviewApp("full");
      const released = yield* Deferred.make<void>();

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      const second = openedId(yield* run(SkipReview.make({})));

      yield* run(UndoSkip.make({}));
      yield* run(answeredAsIncome);

      const sending = yield* proxy.askedNext(editsPath, (forwarded) =>
        Effect.andThen(Deferred.await(released), limited(forwarded))
      );

      yield* run(ConfirmReview.make({}));
      yield* sending.asked;
      yield* run(Open.make({ route: Movimientos.make({}) }));

      const reading = yield* proxy.askedNext(
        `${workspacePath}/${second}/material`,
        heldUntil(Deferred.await(released))
      );

      const opening = yield* Effect.forkChild(run(Open.make({ route: PorRevisar.make({}) })));

      yield* reading.asked;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));
      yield* Deferred.succeed(released, undefined);
      yield* waitsToRetry;
      yield* Fiber.await(opening);

      const { needsReview } = yield* run(Open.make({ route: PorRevisar.make({}) }));
      const bob = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(needsReview).toMatchObject({ pendingCount: 0, sent: [], open: Option.none() });
      expect(names(bob)).toEqual([]);
      expect(proxy.requests(editsPath)).toBe(1);
    })
  );

  it.effect("retries with the facts corrected since the movement failed", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      proxy.answerNext(workspacePath, ...Array.from({ length: 20 }, () => onlyFirstItem));
      yield* run(Open.make({ route: Movimientos.make({}) }));
      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(answeredAsIncome);
      proxy.answerNext(editsPath, unavailable, unavailable, unavailable, unavailable);
      yield* run(ConfirmReview.make({}));

      const { needsReview } = yield* until(
        (state) => hasStatus("Failed")(state) && Option.isSome(state.needsReview.open)
      );

      expect(needsReview).toMatchObject({ pendingCount: 5, done: 0 });

      yield* run(EditReview.make({ changes: { counterparty: "Laura" } }));
      yield* run(RetryReview.make({}));
      yield* until(allSent);

      expect(names(yield* run(Open.make({ route: Movimientos.make({}) })))).toEqual(["Laura"]);
    })
  );

  it.effect("says so when the movements beyond the page cannot be read", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");

      proxy.answerNext(workspacePath, ...Array.from({ length: 5 }, () => onlyFirstItem));
      yield* run(Open.make({ route: Movimientos.make({}) }));
      yield* run(Open.make({ route: PorRevisar.make({}) }));
      proxy.answerNext(workspacePath, ...Array.from({ length: 5 }, () => unavailable));
      yield* run(answeredAsIncome);
      yield* Effect.forkChild(run(ConfirmReview.make({})));
      yield* until((state) => state.needsReview.loading === "Failed");
    })
  );

  it.effect("opens a movement whose original could not be read, so it can still be answered", () =>
    Effect.gen(function* () {
      const { proxy, run, until } = yield* reviewApp("full");
      const first = openedId(yield* run(Open.make({ route: PorRevisar.make({}) })));

      yield* run(Open.make({ route: Movimientos.make({}) }));
      proxy.answerNext(`${workspacePath}/${first}/material`, unavailable);
      const { needsReview } = yield* run(Open.make({ route: PorRevisar.make({}) }));

      expect(Option.getOrThrow(needsReview.open).original).toEqual(OriginalUnread.make({}));

      yield* run(SkipReview.make({}));
      yield* until(allSent);
      expect(proxy.requests(editsPath)).toBe(1);
    })
  );

  it.effect("asks for the day again when the chosen one has not arrived", () =>
    Effect.gen(function* () {
      const { run } = yield* reviewApp("full");

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(answeredAsIncome);

      const { needsReview } = yield* run(
        EditReview.make({ changes: { day: Option.some("2999-01-01") } })
      );

      expect(Option.getOrThrow(needsReview.open).missing).toEqual(["day"]);
    })
  );

  it.effect("keeps the amount Fidy read when only the currency changes", () =>
    Effect.gen(function* () {
      const { run } = yield* reviewApp("full");

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(EditReview.make({ changes: { amount: "12,99" } }));
      yield* run(EditReview.make({ changes: { currency: Option.some("JPY") } }));

      const { needsReview } = yield* run(
        EditReview.make({ changes: { currency: Option.some("USD") } })
      );

      expect(Option.getOrThrow(needsReview.open).facts.amount).toBe("12,99");
    })
  );

  it.effect("asks for the amount again only once the currency rules out its decimals", () =>
    Effect.gen(function* () {
      const { run, saveDraft } = yield* reviewApp("full");
      const first = openedId(yield* run(Open.make({ route: PorRevisar.make({}) })));

      yield* run(Open.make({ route: Movimientos.make({}) }));
      yield* saveDraft(first, "1,234", Option.none());

      const { needsReview } = yield* run(Open.make({ route: PorRevisar.make({}) }));
      const inKuwait = yield* run(EditReview.make({ changes: { currency: Option.some("KWD") } }));
      const inPesos = yield* run(EditReview.make({ changes: { currency: Option.some("COP") } }));

      expect(Option.getOrThrow(needsReview.open).missing).toEqual(["currency"]);
      expect(Option.getOrThrow(inKuwait.needsReview.open).missing).toEqual([]);
      expect(Option.getOrThrow(inPesos.needsReview.open).missing).toEqual(["amount"]);
    })
  );

  it.effect("keeps the decimals of an amount typed before its currency", () =>
    Effect.gen(function* () {
      const { run } = yield* reviewApp("worst-case");

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(EditReview.make({ changes: { currency: Option.none() } }));
      const typed = yield* run(EditReview.make({ changes: { amount: "12,3456" } }));
      const inDinars = yield* run(EditReview.make({ changes: { currency: Option.some("KWD") } }));
      const inUnits = yield* run(EditReview.make({ changes: { currency: Option.some("UYW") } }));

      expect(Option.getOrThrow(typed.needsReview.open)).toMatchObject({
        facts: { amount: "12,3456", currency: Option.none() },
      });
      expect(Option.getOrThrow(inDinars.needsReview.open).missing).toContain("amount");
      expect(Option.getOrThrow(inUnits.needsReview.open).missing).not.toContain("amount");
    })
  );

  it.effect("starts each search of a currency empty", () =>
    Effect.gen(function* () {
      const { run } = yield* reviewApp("full");
      const openCurrency = OpenReviewFact.make({ fact: Option.some("currency") });

      yield* run(Open.make({ route: PorRevisar.make({}) }));
      yield* run(openCurrency);
      const searched = yield* run(SearchCurrency.make({ text: "sol" }));
      const reopened = yield* run(openCurrency);

      expect(searched.needsReview.currencySearch).toBe("sol");
      expect(reopened.needsReview.currencySearch).toBe("");
    })
  );

  it.each<[Option.Option<Currency>, ReadonlyArray<Currency>]>([
    [Option.some("PEN"), ["PEN", "COP", "USD", "EUR", "MXN", "BRL"]],
    [Option.some("EUR"), ["COP", "USD", "EUR", "MXN", "BRL"]],
    [Option.none(), ["COP", "USD", "EUR", "MXN", "BRL"]],
  ])("suggests the chosen currency first unless it is a usual one", (chosen, codes) => {
    expect(suggestedCurrencies(chosen)).toEqual(codes);
  });

  it.each([
    ["sol peruano", ["PEN"]],
    ["COLON", ["CRC", "SVC"]],
    [" pen ", ["PEN"]],
    ["xyz", []],
  ])("finds currencies by code or name, ignoring accents: %s", (typed, codes) => {
    expect(currenciesMatching(typed).map(({ code }) => code)).toEqual(codes);
  });

  it.effect("counts every pending movement, beyond the page it reads", () =>
    Effect.gen(function* () {
      const { run } = yield* reviewApp("many");
      const { needsReview } = yield* run(Open.make({ route: Movimientos.make({}) }));

      expect(needsReview.pendingCount).toBe(55);
    })
  );
});
