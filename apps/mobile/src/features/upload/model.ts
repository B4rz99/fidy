import { StatementSubmissionId } from "@fidy/server/client";
import {
  Context,
  Effect,
  Equal,
  Fiber,
  FiberHandle,
  FiberMap,
  Layer,
  Option,
  Predicate,
  Random,
  Result,
  Schedule,
} from "effect";
import { SecureRandom } from "effect/crypto";
import type { AtomRegistry } from "effect/reactivity";
import { NeedsReviewModel } from "@/features/needs-review/model";
import { TransactionsModel } from "@/features/transactions/model";
import { Navigator } from "@/navigation/navigator";
import { type AppRoute, Movimientos } from "@/navigation/routes";
import {
  type LedgerClient,
  allHistory,
  ifStillCurrent,
  isUnanswered,
  makeLedgerClient,
  nextCursor,
  readHistoryPage,
  withPage,
} from "@/session/ledger-client";
import { BearerCustody } from "@/session/custody";
import { ApiOrigin, WebSessionOwner, isUnauthenticatedError, signedIn } from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { type BearerMissing, BearerTransport } from "@/transport/http";
import {
  CameraDeniedWindow,
  Delayed,
  Failed,
  type FileNotPicked,
  type FileSource,
  MovementsFailed,
  MovementsListed,
  MovementsLoading,
  type PhoneFiles,
  Reading,
  Recorded,
  type UploadMovements,
  type UploadState,
  type UploadWindow,
} from "./contract";
import {
  type Outgoing,
  type SentFile,
  type SentFiles,
  addedAtom,
  pickingAtom,
  sentFilesAtom,
  uploadAtom,
} from "./state";
import {
  type Settled,
  StillReading,
  type UploadRefused,
  settledSubmission,
  submitFile,
  unreadable,
} from "./submission";

export { addedAtom, cameraOpenAtom, uploadAtom } from "./state";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  custody: BearerCustody["Service"];
  navigator: Navigator["Service"];
  transactions: TransactionsModel["Service"];
  reviews: NeedsReviewModel["Service"];
  http: BearerTransport["Service"]["client"];
  origin: string;
  client: LedgerClient;
  sending: FiberMap.FiberMap<StatementSubmissionId>;
  listing: FiberHandle.FiberHandle;
}>;

const eagerQuestions = 60;

const patientQuestions = 108;

const readingPauses = Schedule.spaced("1 second").pipe(
  Schedule.upTo({ times: eagerQuestions }),
  Schedule.concat(Schedule.spaced("5 seconds").pipe(Schedule.upTo({ times: patientQuestions })))
);

const uuidBytes = 16;

const largestByte = 255;

const newSubmissionId = Random.nextIntBetween(0, largestByte).pipe(
  Effect.replicateEffect(uuidBytes),
  Effect.flatMap((bytes) => SecureRandom.make(() => Uint8Array.from(bytes)).uuidV4()),
  Effect.map((id) => StatementSubmissionId.make(id))
);

const shown = ({ id, source, file }: Outgoing): Pick<SentFile, "id" | "source" | "name"> => ({
  id,
  source,
  name: file.name,
});

const isOnlyForReview = (outcome: SentFile["outcome"]): boolean =>
  Predicate.isTagged(outcome, "Recorded") && outcome.recorded === 0 && !outcome.isPartial;

const announced = (
  { sent, arrivals, unseenFailures }: SentFiles,
  { finished: { id, outcome }, isSeen }: Readonly<{ finished: SentFile; isSeen: boolean }>
): Partial<SentFiles> => {
  if (Predicate.isTagged(outcome, "Failed")) {
    return sent.some((each) => each.id === id) ? { unseenFailures: [...unseenFailures, id] } : {};
  }

  return Predicate.isTagged(outcome, "Recorded") && !isSeen
    ? { arrivals: arrivals + 1, latestArrival: Option.some(outcome) }
    : {};
};

const finish = Effect.fnUntraced(function* (deps: Deps, registry: Registry, finished: SentFile) {
  const isShownElsewhere = isOnlyForReview(finished.outcome) && (yield* deps.reviews.refresh);

  const isSeen = Predicate.isTagged(yield* deps.navigator.current, "movimientos");

  yield* deps.owner.writeIfCurrent(registry, sentFilesAtom, (files) => ({
    ...announced(files, { finished, isSeen }),
    sent: files.sent.flatMap((each) => {
      if (each.id !== finished.id) return [each];

      return isShownElsewhere ? [] : [finished];
    }),
  }));
});

const listPage = (
  { owner, client }: Deps,
  registry: Registry,
  { id, cursor }: Readonly<{ id: StatementSubmissionId; cursor: Option.Option<string> }>
): Effect.Effect<void> => {
  const write = (change: (movements: UploadMovements) => UploadMovements): Effect.Effect<void> =>
    owner.writeIfCurrent(registry, sentFilesAtom, ({ movements }) => ({
      movements: change(movements),
    }));

  return readHistoryPage({
    client,
    session: { owner, registry },
    cursor,
    selection: { ...allHistory, filter: { submissionId: id } },
  }).pipe(
    Effect.flatMap((page) =>
      write((movements) =>
        MovementsListed.make({
          transactions: withPage({
            transactions: Predicate.isTagged(movements, "Listed") ? movements.transactions : [],
            page,
          }),
          cursor: nextCursor(page),
          moreFailed: false,
        })
      )
    ),
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("What a file recorded was not listed", failureDiagnostic(failure)).pipe(
        Effect.andThen(
          write((movements) =>
            Predicate.isTagged(movements, "Listed")
              ? MovementsListed.make({ ...movements, moreFailed: true })
              : MovementsFailed.make({})
          )
        )
      )
    )
  );
};

const nextPage = ({
  window,
  movements,
}: SentFiles): Option.Option<Parameters<typeof listPage>[2]> =>
  window.pipe(
    Option.flatMap((open) =>
      Predicate.isTagged(open, "Recorded") ? Option.some(open.id) : Option.none()
    ),
    Option.flatMap((id) =>
      Predicate.isTagged(movements, "Listed")
        ? Option.map(movements.cursor, (cursor) => ({ id, cursor: Option.some(cursor) }))
        : Option.some({ id, cursor: Option.none() })
    )
  );

const list = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  options: Readonly<{ onlyIfMissing: boolean }>
) {
  const page = nextPage(registry.get(sentFilesAtom));

  if (Option.isNone(page)) return;

  yield* deps.owner.writeIfCurrent(registry, sentFilesAtom, ({ movements }) => ({
    movements: Predicate.isTagged(movements, "Listed")
      ? MovementsListed.make({ ...movements, moreFailed: false })
      : movements,
  }));

  yield* FiberHandle.run(deps.listing, listPage(deps, registry, page.value), options).pipe(
    Effect.flatMap(Fiber.await)
  );
});

type ReadingError =
  | UploadRefused
  | StillReading
  | BearerMissing
  | Effect.Error<ReturnType<LedgerClient["ingestion"]["getStatementSubmission"]>>;

const awaitReading = (
  deps: Deps,
  registry: Registry,
  { id, source }: Outgoing
): Effect.Effect<Settled, ReadingError> =>
  ifStillCurrent({
    owner: deps.owner,
    registry,
    request: deps.client.ingestion.getStatementSubmission({ params: { id } }),
  }).pipe(
    Effect.map(({ data }) => Option.some(data)),
    Effect.catchIf(isUnanswered, (failure) =>
      Effect.logInfo("Fidy did not say how a file goes", failureDiagnostic(failure)).pipe(
        Effect.andThen(Effect.succeedNone)
      )
    ),
    Effect.flatMap((read) =>
      Option.isNone(read)
        ? Effect.succeedNone
        : settledSubmission({ source, submission: read.value })
    ),
    Effect.repeat({ until: Option.isSome, schedule: readingPauses }),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(StillReading.make({})),
        onSome: (settled) => Effect.succeed(settled),
      })
    )
  );

const follow = Effect.fnUntraced(function* (deps: Deps, registry: Registry, sent: Outgoing) {
  const { owner, http, origin } = deps;

  yield* submitFile({ http, origin, session: { owner, registry }, sent });

  const outcome = Recorded.make(yield* awaitReading(deps, registry, sent));

  yield* finish(deps, registry, { ...shown(sent), outcome, resend: Option.none() });

  if (isOnlyForReview(outcome)) return;

  yield* deps.transactions.reloadRecords;
  yield* deps.reviews.reread;
});

const refuse = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  { sent, reason }: Readonly<{ sent: Outgoing; reason: UploadRefused["reason"] }>
) {
  const id = yield* newSubmissionId;

  yield* finish(deps, registry, {
    ...shown(sent),
    outcome: Failed.make({ reason }),
    resend:
      reason === "Unavailable" ? Option.some({ ...sent, id, isAccepted: false }) : Option.none(),
  });
});

const leaveUnread = (deps: Deps, registry: Registry, sent: Outgoing): Effect.Effect<void> =>
  finish(deps, registry, {
    ...shown(sent),
    outcome: sent.isAccepted ? Delayed.make({}) : Failed.make({ reason: "Unavailable" }),
    resend: Option.some(sent),
  });

const send = (deps: Deps, registry: Registry, sent: Outgoing): Effect.Effect<void> =>
  follow(deps, registry, sent).pipe(
    Effect.catchTags({
      UploadRefused: ({ reason }) => refuse(deps, registry, { sent, reason }),
      BearerMissing: () => Effect.logInfo("A file waits until the WebSession can be used"),
      StillReading: () => leaveUnread(deps, registry, { ...sent, isAccepted: true }),
    }),
    Effect.catchIf(isUnauthenticatedError, () => Effect.asVoid(deps.owner.endIfCurrent(registry))),
    Effect.catch((failure) =>
      Effect.logWarning("The file was not read", failureDiagnostic(failure)).pipe(
        Effect.andThen(leaveUnread(deps, registry, sent))
      )
    ),
    Effect.withSpan("UploadModel.send")
  );

const showTop = (owner: Deps["owner"], registry: Registry): Effect.Effect<void> =>
  owner.writeIfCurrent(registry, addedAtom, registry.get(addedAtom) + 1);

const add = ({ owner }: Deps, registry: Registry, file: SentFile): Effect.Effect<void> =>
  owner
    .writeIfCurrent(registry, sentFilesAtom, ({ sent }) => ({
      window: Option.none(),
      sent: [file, ...sent],
    }))
    .pipe(Effect.andThen(showTop(owner, registry)));

const submit = Effect.fnUntraced(function* (deps: Deps, registry: Registry, sent: Outgoing) {
  yield* add(deps, registry, {
    ...shown(sent),
    outcome: Reading.make({}),
    resend: Option.some(sent),
  });
  yield* FiberMap.run(deps.sending, sent.id, send(deps, registry, sent));
});

const isUnsettled = Predicate.or(Predicate.isTagged("Reading"), Predicate.isTagged("Delayed"));

const resumeWith = Effect.fn("UploadModel.resume")(function* (deps: Deps) {
  const registry = yield* deps.owner.registry;

  yield* Effect.forEach(
    registry
      .get(sentFilesAtom)
      .sent.filter(({ outcome }) => isUnsettled(outcome))
      .flatMap(({ resend }) => Option.toArray(resend)),
    (sent) =>
      FiberMap.run(deps.sending, sent.id, send(deps, registry, sent), { onlyIfMissing: true }),
    { discard: true }
  );
});

const openWindowWith = Effect.fn("UploadModel.openWindow")(function* (
  deps: Deps,
  window: Option.Option<UploadWindow>
) {
  const registry = yield* deps.owner.registry;

  yield* deps.owner.writeIfCurrent(registry, sentFilesAtom, () => ({
    window,
    movements: MovementsLoading.make({}),
  }));

  if (!Option.exists(window, Predicate.isTagged("Recorded"))) {
    return yield* FiberHandle.clear(deps.listing);
  }

  yield* list(deps, registry, { onlyIfMissing: false });
});

const showCards = ({ custody, navigator }: Deps): Effect.Effect<void> =>
  Effect.flatMap(custody.gate, ({ isLocked }) =>
    isLocked ? Effect.void : navigator.open(Movimientos.make({}))
  );

const notPicked = Effect.fnUntraced(function* (
  deps: Deps,
  registry: Registry,
  {
    source,
    reason,
    isStillThere,
  }: Readonly<{ source: FileSource; reason: FileNotPicked["reason"]; isStillThere: boolean }>
) {
  if (reason === "CameraDenied") {
    if (!isStillThere) return;

    return yield* deps.owner.writeIfCurrent(registry, sentFilesAtom, () => ({
      window: Option.some(CameraDeniedWindow.make({})),
    }));
  }

  yield* add(deps, registry, {
    id: yield* newSubmissionId,
    source,
    name: "",
    outcome: Failed.make({ reason: unreadable(source) }),
    resend: Option.none(),
  });
  yield* showCards(deps);
});

const chooseWith = Effect.fn("UploadModel.choose")(function* (
  deps: Deps,
  source: FileSource,
  phone: PhoneFiles["Service"]
) {
  const { owner, navigator } = deps;
  const registry = yield* owner.registry;

  if (Option.isNone(signedIn(registry)) || Option.isSome(registry.get(pickingAtom))) return;

  const { window } = registry.get(sentFilesAtom);
  const from = yield* navigator.current;

  yield* openWindowWith(deps, Option.none());
  yield* owner.writeIfCurrent(registry, pickingAtom, Option.some(source));

  const picked = yield* phone
    .pick(source)
    .pipe(
      Effect.result,
      Effect.ensuring(owner.writeIfCurrent(registry, pickingAtom, Option.none()))
    );

  if ((yield* owner.registry) !== registry) return;

  const isStillThere = Equal.equals(from, yield* navigator.current);

  if (Result.isFailure(picked)) {
    return yield* notPicked(deps, registry, {
      source,
      reason: picked.failure.reason,
      isStillThere,
    });
  }

  if (Option.isNone(picked.success)) {
    if (isStillThere) yield* openWindowWith(deps, window);

    return;
  }

  yield* submit(deps, registry, {
    id: yield* newSubmissionId,
    source,
    file: picked.success.value,
    isAccepted: false,
  });
  yield* showCards(deps);
});

const followRouteWith = Effect.fn("UploadModel.followRoute")(function* (
  { owner }: Deps,
  route: AppRoute
) {
  if (!Predicate.isTagged(route, "movimientos")) return;

  const registry = yield* owner.registry;

  if (registry.get(sentFilesAtom).unseenFailures.length > 0) yield* showTop(owner, registry);

  yield* owner.writeIfCurrent(registry, sentFilesAtom, () => ({ unseenFailures: [] }));
});

const hideFailureWith = Effect.fn("UploadModel.hideFailure")(function* (
  { owner }: Deps,
  id: StatementSubmissionId
) {
  yield* owner.writeIfCurrent(yield* owner.registry, sentFilesAtom, ({ unseenFailures }) => ({
    unseenFailures: unseenFailures.filter((each) => each !== id),
  }));
});

const dismissWith = Effect.fn("UploadModel.dismiss")(function* (
  { owner }: Deps,
  id: StatementSubmissionId
) {
  yield* owner.writeIfCurrent(yield* owner.registry, sentFilesAtom, ({ sent, unseenFailures }) => ({
    unseenFailures: unseenFailures.filter((each) => each !== id),
    sent: sent.filter((each) => each.id !== id || Predicate.isTagged(each.outcome, "Reading")),
  }));
});

const retryWith = Effect.fn("UploadModel.retry")(function* (deps: Deps, id: StatementSubmissionId) {
  const registry = yield* deps.owner.registry;
  const unread = registry.get(sentFilesAtom).sent.find((each) => each.id === id);

  if (unread === undefined || Predicate.isTagged(unread.outcome, "Reading")) return;

  if (Option.isNone(unread.resend)) return;

  yield* dismissWith(deps, id);
  yield* submit(deps, registry, unread.resend.value);
});

export class UploadModel extends Context.Service<
  UploadModel,
  {
    readonly state: Effect.Effect<UploadState>;
    readonly choose: (source: FileSource, phone: PhoneFiles["Service"]) => Effect.Effect<void>;
    readonly resume: Effect.Effect<void>;
    readonly openWindow: (window: Option.Option<UploadWindow>) => Effect.Effect<void>;
    readonly loadMore: Effect.Effect<void>;
    readonly retry: (id: StatementSubmissionId) => Effect.Effect<void>;
    readonly dismiss: (id: StatementSubmissionId) => Effect.Effect<void>;
    readonly hideFailure: (id: StatementSubmissionId) => Effect.Effect<void>;
    readonly followRoute: (route: AppRoute) => Effect.Effect<void>;
  }
>()("@fidy/mobile/features/upload/model/UploadModel") {
  static readonly make = Effect.gen(function* () {
    const deps: Deps = {
      owner: yield* WebSessionOwner,
      custody: yield* BearerCustody,
      navigator: yield* Navigator,
      transactions: yield* TransactionsModel,
      reviews: yield* NeedsReviewModel,
      http: (yield* BearerTransport).client,
      origin: yield* ApiOrigin,
      client: yield* makeLedgerClient,
      sending: yield* FiberMap.make<StatementSubmissionId>(),
      listing: yield* FiberHandle.make(),
    };

    return UploadModel.of({
      state: deps.owner.registry.pipe(
        Effect.map((registry) => registry.get(uploadAtom)),
        Effect.withSpan("UploadModel.state")
      ),
      choose: (source, phone) => chooseWith(deps, source, phone),
      resume: resumeWith(deps),
      openWindow: (window) => openWindowWith(deps, window),
      loadMore: deps.owner.registry.pipe(
        Effect.flatMap((registry) => list(deps, registry, { onlyIfMissing: true })),
        Effect.withSpan("UploadModel.loadMore")
      ),
      retry: (id) => retryWith(deps, id),
      dismiss: (id) => dismissWith(deps, id),
      hideFailure: (id) => hideFailureWith(deps, id),
      followRoute: (route) => followRouteWith(deps, route),
    });
  });

  static readonly layer = Layer.effect(this, this.make);
}
