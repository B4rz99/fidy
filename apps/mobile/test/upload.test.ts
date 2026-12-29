import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import type { StatementSubmissionId } from "@fidy/server/client";
import {
  Array as Arr,
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Schedule,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  type AppCommand,
  type AppState,
  Login,
  Logout,
  PickAndUpload,
  SensorAnswers,
  State,
} from "@/commands/catalog";
import { postToFixture } from "@/commands/login-approval.fixture";
import { CancelPicking, DenyCamera, FailPicking, PickFile } from "@/commands/phone-files.fixture";
import { SetProtection, Unlock } from "@/features/app-lock/contract";
import { MoreTransactions, RefreshDashboard } from "@/features/dashboard/contract";
import {
  CameraDeniedWindow,
  Delayed,
  DismissUpload,
  Failed,
  FileNotPicked,
  HideUploadFailure,
  MovementsFailed,
  OpenUploadWindow,
  PhoneFiles,
  type PickedFile,
  Reading,
  RecordedWindow,
  RetryUpload,
  SourcesWindow,
} from "@/features/upload/contract";
import { UploadModel } from "@/features/upload/model";
import { Inicio, Movimientos, Registrar } from "@/navigation/routes";
import { nativeHttpClient } from "@/runtime";
import type { Observed } from "./local-app";
import { LocalServerProcess, localServer } from "./local-server";
import { become, goTo } from "./moves";
import {
  type Answer,
  type Held,
  answering,
  appliedYetUnavailable,
  lostAnswer,
  normally,
  unavailable,
  unreadable,
} from "./network";
import { openServedApp } from "./open-app";

const utf8 = new TextEncoder();

const statement = PickAndUpload.make({
  source: "statement",
  answer: PickFile.make({
    file: {
      name: "extracto.csv",
      bytes: utf8.encode(`fecha,valor,moneda,contraparte
2026-12-02,-12000,COP,Café Quindío
2026-12-03,-45000,COP,El Corral
`),
    },
  }),
});

const jpeg = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x40, 0x00, 0x40, 0x03, 0x01, 0x11, 0x00, 0x02,
  0x11, 0x00, 0x03, 0x11, 0x00, 0xff, 0xd9,
]);

const receipt = PickAndUpload.make({
  source: "photo",
  answer: PickFile.make({ file: { name: "recibo.jpg", bytes: jpeg } }),
});

const sending = "PUT /ingestion/files/:id";

const reading = "GET /ingestion/statements/:id";

const reviewing = "GET /ingestion/review-workspace";

const listing = "GET /transactions";

const readingPause = "5 seconds";

const serverPace = "20 millis";

const failedReading = '"status":"failed","failureReason":"mapping-unavailable"';

const brokenReading =
  (rows: "Kept" | "Lost"): Answer =>
  ({ request, answered }) =>
    answered.pipe(
      Effect.flatMap(({ text }) => text),
      Effect.map((body) => {
        const broken = body
          .replace('"status":"completed"', failedReading)
          .replace(
            '"status":"awaiting-clarification"',
            `${failedReading},"completedAt":"2026-12-05T12:00:00.000Z"`
          );

        return HttpClientResponse.fromWeb(
          request,
          new Response(
            rows === "Kept" || broken === body
              ? broken
              : broken.replace(/,"accounting":\{[^}]*\}/u, ""),
            { headers: { "content-type": "application/json" } }
          )
        );
      })
    );

const refusedWith = (code: string, status: number): Answer =>
  answering(() => Response.json({ error: { code, message: "Refused." }, next: [] }, { status }));

const spentStatus = 402;

const takenStatus = 409;

const uploadApp = Effect.fn(function* () {
  const server = yield* localServer;
  const client = yield* HttpClient.HttpClient;
  const live = yield* Clock.Clock;
  const app = yield* openServedApp(server, readingPause);
  const { run, within, network, clock } = app;

  const answerReadings = (answer: Answer): void =>
    network.answerAll(reading, (exchange) =>
      Effect.andThen(live.sleep(Duration.fromInputUnsafe(serverPace)), answer(exchange))
    );

  answerReadings(normally);
  yield* run(become("active"));
  yield* run(SensorAnswers.make({ answer: "unenrolled" }));
  yield* run(Login.make({ as: "alice" }));

  return {
    ...app,
    answerReadings,
    refuseOnceRetried: ({ release }: Held): Effect.Effect<void> =>
      Queue.clear(clock.skippedWaits).pipe(
        Effect.andThen(release),
        Effect.andThen(Queue.take(clock.skippedWaits)),
        Effect.asVoid
      ),
    takesPhoto: (
      picked: Effect.Effect<Option.Option<PickedFile>, FileNotPicked>
    ): Effect.Effect<void> =>
      within(
        UploadModel.pipe(
          Effect.service,
          Effect.flatMap((uploads) =>
            uploads.choose(
              "camera",
              PhoneFiles.of({ pick: () => picked, openSettings: Effect.void })
            )
          )
        )
      ),
    awayTooLong: Effect.gen(function* () {
      yield* run(become("inactive"));
      yield* run(become("background"));
      clock.shiftWall("5 minutes");

      return yield* run(become("active"));
    }),
    nextReceipt: (answer: string): ReturnType<typeof postToFixture> =>
      postToFixture({ client, url: new URL("/seed", server.fixtures), body: { receipt: answer } }),
  };
});

const isRead = ({ upload }: Observed): boolean =>
  upload.uploads.length > 0 &&
  upload.uploads.every(({ outcome }) => !Predicate.isTagged(outcome, "Reading"));

const onlyId = (uploads: AppState["upload"]["uploads"]): StatementSubmissionId =>
  Option.getOrThrow(Arr.head(uploads)).id;

const hasNoCards = ({ upload }: Observed): boolean => upload.uploads.length === 0;

const isRecorded = ({ upload }: Observed): boolean =>
  upload.uploads.some(({ outcome }) => Predicate.isTagged(outcome, "Recorded"));

const listOf = (id: StatementSubmissionId): AppCommand =>
  OpenUploadWindow.make({ window: Option.some(RecordedWindow.make({ id })) });

const listedIds = ({ upload: { movements } }: AppState): ReadonlyArray<string> =>
  Predicate.isTagged(movements, "Listed") ? movements.transactions.map(({ id }) => id) : [];

const names = ({ historyRows }: Pick<AppState, "historyRows">): ReadonlyArray<string> =>
  historyRows.flatMap(({ counterparty }) => Option.toArray(counterparty)).toSorted();

it.layer(
  LocalServerProcess.layer.pipe(
    Layer.provideMerge(Layer.merge(BunServices.layer, nativeHttpClient))
  ),
  { excludeTestServices: true }
)("the files uploaded from the app", (it) => {
  it.effect("records a statement, lists what it recorded and then forgets the card", () =>
    Effect.gen(function* () {
      const { run, until } = yield* uploadApp();

      yield* run(goTo("registrar"));
      yield* run(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));
      const sent = yield* run(statement);

      expect(sent.route).toEqual(Movimientos.make({}));
      expect(sent.upload.window).toEqual(Option.none());
      expect(sent.upload.uploads).toMatchObject([{ source: "statement", name: "extracto.csv" }]);

      const {
        upload: { uploads },
      } = yield* until(isRead);

      expect(uploads).toMatchObject([{ outcome: { recorded: 2, toReview: 0, isPartial: false } }]);

      const opened = yield* run(listOf(onlyId(uploads)));

      expect(listedIds(opened)).toHaveLength(2);
      expect(names(yield* until((state) => state.historyRows.length > 0))).toEqual([
        "Café Quindío",
        "El Corral",
      ]);

      const { upload: dismissed } = yield* run(DismissUpload.make({ id: onlyId(uploads) }));

      expect(dismissed.uploads).toEqual([]);
    })
  );

  it.effect("records a receipt photo as one movement", () =>
    Effect.gen(function* () {
      const { run, until } = yield* uploadApp();

      yield* run(receipt);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 1, toReview: 0 } }]);
      expect(names(yield* until((state) => state.historyRows.length > 0))).toEqual([
        "Crepes & Waffles",
      ]);
    })
  );

  it.effect("leaves an incomplete receipt only in Por revisar", () =>
    Effect.gen(function* () {
      const { run, until, nextReceipt } = yield* uploadApp();

      yield* nextReceipt("incomplete");
      yield* run(receipt);
      yield* until(({ needsReview }) => needsReview.pendingCount === 1);
      yield* until(hasNoCards);
    })
  );

  it.effect("keeps the card of a photo to review while Por revisar cannot be read", () =>
    Effect.gen(function* () {
      const { run, until, nextReceipt, network } = yield* uploadApp();

      yield* nextReceipt("incomplete");
      yield* run(receipt);
      yield* until(({ needsReview }) => needsReview.pendingCount === 1);
      yield* until(hasNoCards);
      network.answerAll(reviewing, unavailable);
      yield* run(
        PickAndUpload.make({
          source: "photo",
          answer: PickFile.make({
            file: { name: "recibo.jpg", bytes: Uint8Array.from([...jpeg, 0]) },
          }),
        })
      );
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 0, toReview: 1 } }]);
    })
  );

  it.effect("finds the photo to review from its card after an empty queue failed to load", () =>
    Effect.gen(function* () {
      const { run, until, nextReceipt, network } = yield* uploadApp();

      yield* run(goTo("movimientos"));
      yield* nextReceipt("incomplete");
      network.answerAll(reviewing, unavailable);
      yield* run(receipt);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toHaveLength(1);

      network.answerAll(reviewing, normally);
      const { needsReview } = yield* run(goTo("por-revisar"));

      expect(needsReview.pendingCount).toBe(1);
      expect(Option.isSome(needsReview.open)).toBe(true);
    })
  );

  it.effect("leaves no card for a photo Por revisar already shows", () =>
    Effect.gen(function* () {
      const { run, until, nextReceipt, network } = yield* uploadApp();

      yield* run(goTo("movimientos"));
      yield* nextReceipt("incomplete");
      const read = yield* network.hold(reading);
      yield* run(receipt);
      yield* run(RefreshDashboard.make({})).pipe(
        Effect.repeat({
          until: ({ needsReview }) => needsReview.pendingCount === 1,
          schedule: Schedule.spaced("200 millis"),
        })
      );
      yield* read.release;
      const { needsReview } = yield* until(hasNoCards);

      expect(needsReview.pendingCount).toBe(1);
    })
  );

  it.effect.each([
    ["several", "SeveralMovements"],
    ["unreadable", "UnreadablePhoto"],
  ] as const)("says why a photo with %s was not recorded", ([answer, reason]) =>
    Effect.gen(function* () {
      const { run, until, nextReceipt } = yield* uploadApp();

      yield* nextReceipt(answer);
      yield* run(receipt);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: Failed.make({ reason }) }]);
      expect(upload.unseenFailures).toEqual([onlyId(upload.uploads)]);
    })
  );

  it.effect("stays in Registrar when the camera is denied or nothing is chosen", () =>
    Effect.gen(function* () {
      const { run } = yield* uploadApp();

      yield* run(goTo("registrar"));
      yield* run(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));

      const denied = yield* run(
        PickAndUpload.make({ source: "camera", answer: DenyCamera.make({}) })
      );

      expect(denied.route).toEqual(Registrar.make({}));
      expect(denied.upload).toMatchObject({
        window: Option.some(CameraDeniedWindow.make({})),
        uploads: [],
      });

      yield* run(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));

      const cancelled = yield* run(
        PickAndUpload.make({ source: "photo", answer: CancelPicking.make({}) })
      );

      expect(cancelled.route).toEqual(Registrar.make({}));
      expect(cancelled.upload).toMatchObject({
        window: Option.some(SourcesWindow.make({})),
        uploads: [],
      });
    })
  );

  it.effect("keeps Registrar in view while the phone asks for the camera", () =>
    Effect.gen(function* () {
      const { run, takesPhoto } = yield* uploadApp();

      yield* run(goTo("registrar"));

      const asked = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();

      const taking = yield* Effect.forkScoped(
        takesPhoto(
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answered)),
            Effect.as(Option.none())
          )
        )
      );

      yield* Deferred.await(asked);

      expect((yield* run(become("inactive"))).lock.covered).toBe(false);
      expect((yield* run(become("background"))).lock.covered).toBe(true);
      expect((yield* run(become("active"))).lock.covered).toBe(false);

      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(taking);

      expect((yield* run(become("inactive"))).lock.covered).toBe(true);
    })
  );

  it.effect("shows a failed card when the phone cannot hand over the chosen photo", () =>
    Effect.gen(function* () {
      const { run } = yield* uploadApp();

      yield* run(goTo("registrar"));
      yield* run(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));

      const { route, upload } = yield* run(
        PickAndUpload.make({ source: "photo", answer: FailPicking.make({}) })
      );

      expect(route).toEqual(Movimientos.make({}));
      expect(upload.window).toEqual(Option.none());
      expect(upload.uploads).toMatchObject([
        { source: "photo", outcome: Failed.make({ reason: "UnreadablePhoto" }) },
      ]);
    })
  );

  it.effect("records a statement once when the answer to its upload is lost", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* uploadApp();

      network.answerNext(sending, lostAnswer);
      yield* run(statement);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 2 } }]);
      expect(names(yield* until((state) => state.historyRows.length > 0))).toHaveLength(2);
    })
  );

  it.effect("sends the same file again after Fidy did not answer", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* uploadApp();

      network.answerNext(sending, appliedYetUnavailable, unavailable, unavailable, unavailable);
      yield* run(statement);
      const { upload: failed } = yield* until(isRead);

      expect(failed.uploads).toMatchObject([{ outcome: Failed.make({ reason: "Unavailable" }) }]);

      yield* run(RetryUpload.make({ id: onlyId(failed.uploads) }));

      const { upload } = yield* until(isRecorded);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 2 } }]);
      expect(names(yield* until((state) => state.historyRows.length > 0))).toHaveLength(2);
    })
  );

  it.effect("asks for another file when one holds no statement", () =>
    Effect.gen(function* () {
      const { run, until } = yield* uploadApp();

      yield* run(
        PickAndUpload.make({
          source: "statement",
          answer: PickFile.make({
            file: { name: "extracto.pdf", bytes: utf8.encode("%PDF-1.7\n") },
          }),
        })
      );
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([
        { outcome: Failed.make({ reason: "UnreadableFile" }) },
      ]);

      yield* run(
        PickAndUpload.make({
          source: "statement",
          answer: PickFile.make({
            file: { name: "nota.csv", bytes: utf8.encode("Comprar pan y leche\n") },
          }),
        })
      );
      const { upload: withoutMovements } = yield* until(isRead);

      expect(withoutMovements.uploads).toMatchObject([
        { name: "nota.csv", outcome: Failed.make({ reason: "UnreadableFile" }) },
        { name: "extracto.pdf" },
      ]);
    })
  );

  it.effect("announces the outcome of a file read while the User is elsewhere", () =>
    Effect.gen(function* () {
      const { run, until, nextReceipt, network } = yield* uploadApp();

      const uploadsFromElsewhere = Effect.gen(function* () {
        const { release } = yield* network.hold(sending);

        yield* run(receipt);
        yield* run(goTo("registrar"));
        yield* release;
      });

      yield* uploadsFromElsewhere;
      const { upload: recorded } = yield* until(isRead);

      expect(recorded).toMatchObject({
        arrivals: 1,
        latestArrival: Option.some({ recorded: 1, toReview: 0, isPartial: false }),
        unseenFailures: [],
      });

      yield* run(DismissUpload.make({ id: onlyId(recorded.uploads) }));
      yield* nextReceipt("several");
      yield* uploadsFromElsewhere;
      const { upload: failed } = yield* until(isRead);

      expect(failed.unseenFailures).toEqual([onlyId(failed.uploads)]);

      const { upload: seen } = yield* run(goTo("movimientos"));

      expect(seen.unseenFailures).toEqual([]);
      expect(seen.uploads).toHaveLength(1);
    })
  );

  it.effect("warns away from Movimientos that a statement was only read in part", () =>
    Effect.gen(function* () {
      const { run, until, network, answerReadings } = yield* uploadApp();
      const { release } = yield* network.hold(sending);

      answerReadings(brokenReading("Kept"));
      yield* run(statement);
      yield* run(goTo("registrar"));
      yield* release;
      const { upload } = yield* until(isRead);

      expect(upload).toMatchObject({
        arrivals: 1,
        latestArrival: Option.some({ recorded: 2, toReview: 0, isPartial: true }),
      });
    })
  );

  it.effect("lists every movement of a statement longer than one page", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* uploadApp();

      yield* run(receipt);
      const { upload: earlier } = yield* until(isRead);
      yield* run(DismissUpload.make({ id: onlyId(earlier.uploads) }));

      const rows = Array.from(
        { length: 120 },
        (_, index) =>
          `2026-11-${String((index % 28) + 1).padStart(2, "0")},-${1000 + index},COP,Tienda ${index}`
      );

      yield* run(
        PickAndUpload.make({
          source: "statement",
          answer: PickFile.make({
            file: {
              name: "largo.csv",
              bytes: utf8.encode(["fecha,valor,moneda,contraparte", ...rows].join("\n")),
            },
          }),
        })
      );
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 120, toReview: 0 } }]);

      expect(listedIds(yield* run(listOf(onlyId(upload.uploads))))).toHaveLength(50);

      network.answerNext(listing, unavailable);
      const broken = yield* run(MoreTransactions.make({}));

      expect(broken.upload.movements).toMatchObject({ moreFailed: true });
      expect(listedIds(broken)).toHaveLength(50);

      const continued = yield* run(MoreTransactions.make({}));

      expect(continued.upload.movements).toMatchObject({ moreFailed: false });
      expect(listedIds(continued)).toHaveLength(100);
      yield* run(MoreTransactions.make({}));
      const whole = listedIds(yield* run(MoreTransactions.make({})));

      expect(whole).toHaveLength(120);
      expect(new Set(whole).size).toBe(120);
    })
  );

  it.effect("never sends a file with the WebSession of the next User", () =>
    Effect.gen(function* () {
      const { run, until, network, refuseOnceRetried } = yield* uploadApp();
      const sent = yield* network.hold(sending, unavailable);

      yield* run(statement);
      yield* sent.asked;
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));

      yield* refuseOnceRetried(sent);
      yield* run(receipt);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ source: "photo" }]);
      expect(network.sent(sending)).toBe(2);
    })
  );

  it.effect("forgets a photo handed over after its User logged out", () =>
    Effect.gen(function* () {
      const { run, network, takesPhoto } = yield* uploadApp();
      const asked = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();

      const taking = yield* Effect.forkScoped(
        takesPhoto(
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answered)),
            Effect.as(Option.some({ name: "recibo.jpg", bytes: jpeg }))
          )
        )
      );

      yield* Deferred.await(asked);
      yield* run(Logout.make({}));
      yield* run(Login.make({ as: "bob" }));
      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(taking);

      const { route, upload } = yield* run(State.make({}));

      expect(route).not.toEqual(Movimientos.make({}));
      expect(upload.uploads).toEqual([]);
      expect(network.sent(sending)).toBe(0);
    })
  );

  it.effect("keeps following a file while Fidy does not answer how it goes", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* uploadApp();

      network.answerNext(reading, ...Array.from({ length: 6 }, () => unavailable));
      yield* run(statement);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 2 } }]);
    })
  );

  it.effect("says a file was recorded even when its movements cannot be listed", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* uploadApp();

      yield* run(goTo("registrar"));
      network.answerAll(listing, unavailable);
      yield* run(statement);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 2 } }]);

      const id = onlyId(upload.uploads);

      yield* until(({ history }) => Predicate.isTagged(history, "Failed"));

      expect((yield* run(listOf(id))).upload.movements).toEqual(MovementsFailed.make({}));

      network.answerAll(listing, normally);

      expect(listedIds(yield* run(listOf(id)))).toHaveLength(2);
    })
  );

  it.effect("finishes a file that was being read when Fidy locked", () =>
    Effect.gen(function* () {
      const { run, until, network, awayTooLong, refuseOnceRetried } = yield* uploadApp();

      yield* run(SensorAnswers.make({ answer: "match" }));
      yield* run(SetProtection.make({ enabled: true }));

      const sent = yield* network.hold(sending, unavailable);

      yield* run(statement);
      yield* sent.asked;
      yield* run(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));
      yield* run(SensorAnswers.make({ answer: "cancel" }));

      expect((yield* awayTooLong).lock.screen).toBe("Lock");

      yield* refuseOnceRetried(sent);

      expect((yield* run(State.make({}))).upload.uploads).toMatchObject([
        { outcome: Reading.make({}) },
      ]);

      yield* run(SensorAnswers.make({ answer: "match" }));

      const unlocked = yield* run(Unlock.make({}));

      expect(unlocked.lock.screen).toBe("App");
      expect(unlocked.upload.window).toEqual(Option.none());

      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 2 } }]);
    })
  );

  it.effect.each([
    ["after", "Kept", { recorded: 2, toReview: 0, isPartial: true }],
    ["before", "Lost", Failed.make({ reason: "Unavailable" })],
  ] as const)("tells what a statement whose reading broke %s recording left", ([, rows, outcome]) =>
    Effect.gen(function* () {
      const { run, until, answerReadings } = yield* uploadApp();

      answerReadings(brokenReading(rows));
      yield* run(statement);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome }]);
    })
  );

  it.effect.each([
    ["chosen", Option.some({ name: "recibo.jpg", bytes: jpeg })],
    ["cancelled", Option.none<PickedFile>()],
  ] as const)("opens nothing behind the lock for a photo %s while locked", ([, picked]) =>
    Effect.gen(function* () {
      const { run, until, takesPhoto, awayTooLong } = yield* uploadApp();

      yield* run(SensorAnswers.make({ answer: "match" }));
      yield* run(SetProtection.make({ enabled: true }));
      yield* run(goTo("registrar"));
      yield* run(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));

      const asked = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();

      const taking = yield* Effect.forkScoped(
        takesPhoto(
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answered)),
            Effect.as(picked)
          )
        )
      );

      yield* Deferred.await(asked);

      expect((yield* run(State.make({}))).upload.window).toEqual(Option.none());

      yield* run(SensorAnswers.make({ answer: "cancel" }));

      expect((yield* awayTooLong).lock.screen).toBe("Lock");

      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(taking);

      expect((yield* run(State.make({}))).route).toEqual(Registrar.make({}));

      yield* run(SensorAnswers.make({ answer: "match" }));
      const unlocked = yield* run(Unlock.make({}));

      expect(unlocked.route).toEqual(Inicio.make({}));
      expect(unlocked.upload.window).toEqual(Option.none());

      if (Option.isNone(picked)) return;

      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: { recorded: 1 } }]);
    })
  );

  it.effect.each([
    ["cancelled", Effect.succeed(Option.none<PickedFile>())],
    ["refused", Effect.fail(FileNotPicked.make({ reason: "CameraDenied" }))],
  ] as const)("opens nothing over Inicio when the camera is %s after unlocking", ([, answer]) =>
    Effect.gen(function* () {
      const { run, takesPhoto, awayTooLong } = yield* uploadApp();

      yield* run(SensorAnswers.make({ answer: "match" }));
      yield* run(SetProtection.make({ enabled: true }));
      yield* run(goTo("registrar"));
      yield* run(OpenUploadWindow.make({ window: Option.some(SourcesWindow.make({})) }));

      const asked = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();

      const taking = yield* Effect.forkScoped(
        takesPhoto(
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answered)),
            Effect.andThen(answer)
          )
        )
      );

      yield* Deferred.await(asked);

      expect((yield* awayTooLong).lock.screen).toBe("App");

      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(taking);

      expect((yield* run(State.make({}))).upload.window).toEqual(Option.none());
    })
  );

  it.effect.each([
    ["statement", statement, "paywall_required", "StatementSpent"],
    ["photo", receipt, "quota_exhausted", "PhotosSpent"],
  ] as const)("says when no free %s is left", ([, file, code, reason]) =>
    Effect.gen(function* () {
      const { run, until, network } = yield* uploadApp();

      network.answerNext(sending, refusedWith(code, spentStatus));
      yield* run(file);
      const { upload } = yield* until(isRead);

      expect(upload.uploads).toMatchObject([{ outcome: Failed.make({ reason }) }]);
      expect(network.sent(sending)).toBe(1);
    })
  );

  it.effect("sends a file the server gave up on as a new one, and hides its failure", () =>
    Effect.gen(function* () {
      const { run, until, network, answerReadings } = yield* uploadApp();
      const { release } = yield* network.hold(sending);

      answerReadings(brokenReading("Lost"));
      yield* run(statement);
      yield* run(goTo("registrar"));
      yield* release;
      const { upload: failed } = yield* until(isRead);
      const id = onlyId(failed.uploads);

      expect(failed.unseenFailures).toEqual([id]);

      const { upload: hidden } = yield* run(HideUploadFailure.make({ id }));

      expect(hidden.unseenFailures).toEqual([]);
      expect(hidden.uploads).toHaveLength(1);

      const { upload: retried } = yield* run(RetryUpload.make({ id }));

      expect(onlyId(retried.uploads)).not.toBe(id);
    })
  );

  it.effect("sends a file under a new id when the server no longer accepts the first", () =>
    Effect.gen(function* () {
      const { run, until, network } = yield* uploadApp();

      network.answerNext(sending, refusedWith("validation_failed", takenStatus));
      yield* run(statement);
      const { upload: failed } = yield* until(isRead);
      const id = onlyId(failed.uploads);

      expect(failed.uploads).toMatchObject([{ outcome: Failed.make({ reason: "Unavailable" }) }]);

      yield* run(RetryUpload.make({ id }));
      const { upload } = yield* until(isRecorded);

      expect(onlyId(upload.uploads)).not.toBe(id);
    })
  );

  it.effect("keeps the card of a file left half read with movements only to review", () =>
    Effect.gen(function* () {
      const { run, until, nextReceipt, answerReadings } = yield* uploadApp();

      yield* nextReceipt("incomplete");
      answerReadings(brokenReading("Kept"));
      yield* run(receipt);
      const { upload } = yield* until(({ needsReview }) => needsReview.pendingCount > 0);

      expect(upload.uploads).toMatchObject([
        { outcome: { recorded: 0, toReview: 1, isPartial: true } },
      ]);
    })
  );

  it.effect("says Fidy is still reading an accepted file until it learns how it went", () =>
    Effect.gen(function* () {
      const { run, until, network, answerReadings } = yield* uploadApp();
      const { release } = yield* network.hold(sending);

      answerReadings(unreadable);
      yield* run(statement);
      yield* run(goTo("registrar"));
      yield* release;
      const { upload } = yield* until(isRead);
      const id = onlyId(upload.uploads);

      expect(upload).toMatchObject({
        uploads: [{ outcome: Delayed.make({}) }],
        arrivals: 0,
        unseenFailures: [],
      });

      network.answerAll(sending, unavailable);
      yield* run(RetryUpload.make({ id }));
      const { upload: unanswered } = yield* until(isRead);

      expect(unanswered.uploads).toMatchObject([{ id, outcome: Delayed.make({}) }]);

      network.answerAll(sending, normally);
      answerReadings(normally);
      yield* run(become("inactive"));
      yield* run(become("background"));
      yield* run(become("active"));
      const { upload: read } = yield* until(isRecorded);

      expect(read.uploads).toMatchObject([{ id, outcome: { recorded: 2 } }]);
    })
  );

  it.effect("announces no failure of a file whose card the User closed", () =>
    Effect.gen(function* () {
      const { run, until, network, answerReadings } = yield* uploadApp();

      answerReadings(unreadable);
      yield* run(statement);
      const { upload: delayed } = yield* until(isRead);

      answerReadings(normally);
      const resent = yield* network.hold(sending, refusedWith("validation_failed", takenStatus));

      yield* run(become("background"));
      yield* run(become("active"));
      yield* resent.asked;
      yield* run(DismissUpload.make({ id: onlyId(delayed.uploads) }));
      yield* resent.release;
      yield* run(receipt);
      const { upload } = yield* until(isRecorded);

      expect(upload).toMatchObject({ uploads: [{ source: "photo" }], unseenFailures: [] });
    })
  );

  it.effect("opens one picker at a time", () =>
    Effect.gen(function* () {
      const { run, takesPhoto } = yield* uploadApp();

      yield* run(goTo("registrar"));

      const asked = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();

      const taking = yield* Effect.forkScoped(
        takesPhoto(
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answered)),
            Effect.as(Option.none())
          )
        )
      );

      yield* Deferred.await(asked);

      const { route, upload } = yield* run(
        PickAndUpload.make({ source: "photo", answer: FailPicking.make({}) })
      );

      expect(route).toEqual(Registrar.make({}));
      expect(upload.uploads).toEqual([]);

      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(taking);
      const { upload: later } = yield* run(receipt);

      expect(later.uploads).toHaveLength(1);
    })
  );
});
