import {
  Array as Arr,
  Context,
  Effect,
  FiberMap,
  Layer,
  Option,
  Predicate,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { TransactionsModel } from "@/features/transactions/model";
import { SessionFailure } from "@/session/contract";
import { BearerCustody } from "@/session/custody";
import {
  type LedgerClient,
  makeLedgerClient,
  newRetryKey,
  retryUnanswered,
} from "@/session/ledger-client";
import {
  WebSessionOwner,
  isUnauthenticatedError,
  isUserUnavailable,
  pausedAtom,
  signedIn,
} from "@/session/owner";
import { failureDiagnostic } from "@/transport/diagnostics";
import { RetryKey } from "@/transport/http";
import { draftMoney } from "./amount";
import { PendingRecording, nonBlankText } from "./contract";
import { quickRecordAtom } from "./state";

type Registry = AtomRegistry.AtomRegistry;

type Deps = Readonly<{
  owner: WebSessionOwner["Service"];
  custody: BearerCustody["Service"];
  client: LedgerClient;
  reload: Effect.Effect<void>;
  sending: FiberMap.FiberMap<string>;
  attempts: Semaphore.Semaphore;
}>;

const simultaneousAttempts = 4;

type Sending = Readonly<{ registry: Registry; retryKey: string }>;

const restoredAtom = Atom.make(false).pipe(Atom.keepAlive);

const Entry = Schema.fromJsonString(PendingRecording);

const decodeEntry = Schema.decodeUnknownOption(Entry);

const restore = ({ owner, custody }: Deps, registry: Registry): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (registry.get(restoredAtom)) return;

    const stored = yield* custody.outbox;

    if (Option.isNone(stored)) return;

    const recordings = Arr.getSomes(stored.value.map((entry) => decodeEntry(entry)));

    if (recordings.length < stored.value.length) {
      yield* Effect.logError("A pending recording could not be read");
    }

    yield* owner.writeIfCurrent(registry, quickRecordAtom, ({ pending }) => ({
      pending: [...recordings, ...pending],
    }));
    yield* owner.writeIfCurrent(registry, restoredAtom, true);
  });

const store = (deps: Deps, registry: Registry): Effect.Effect<void> =>
  deps.owner
    .whileCurrent(
      registry,
      Effect.gen(function* () {
        yield* restore(deps, registry);

        if (!registry.get(restoredAtom)) return;

        const { pending } = registry.get(quickRecordAtom);

        yield* Effect.flatMap(
          Effect.forEach(pending, (recording) => Schema.encodeEffect(Entry)(recording)),
          deps.custody.writeOutbox
        );
      })
    )
    .pipe(
      Effect.catch((failure) =>
        Effect.logWarning("The pending recordings were not stored", failureDiagnostic(failure))
      ),
      Effect.uninterruptible
    );

const changePending = (
  deps: Deps,
  { registry, retryKey }: Sending,
  change: (recording: PendingRecording) => ReadonlyArray<PendingRecording>
): Effect.Effect<void> =>
  deps.owner
    .writeIfCurrent(registry, quickRecordAtom, ({ pending }) => ({
      pending: pending.flatMap((each) => (each.retryKey === retryKey ? change(each) : [each])),
    }))
    .pipe(Effect.andThen(store(deps, registry)));

const attempt = Effect.fnUntraced(function* (deps: Deps, sending: Sending) {
  const { owner, client } = deps;
  const { registry, retryKey } = sending;
  const isCurrent = Effect.map(owner.registry, (current) => current === registry);

  if (!(yield* isCurrent)) return false;

  if (Option.isNone(signedIn(registry))) yield* owner.state;

  if (!(yield* isCurrent)) return false;

  if (isUserUnavailable(registry)) return yield* SessionFailure.make({ reason: "Unavailable" });

  if (Option.isNone(signedIn(registry))) return false;

  const recording = Arr.findFirst(
    registry.get(quickRecordAtom).pending,
    (each) => each.retryKey === retryKey
  );

  if (Option.isNone(recording)) return false;

  const { draft, occurredAt } = recording.value;
  const money = draftMoney({ amount: draft.amount, currency: "COP" });

  if (Option.isNone(money)) return false;

  yield* client.transactions
    .createTransaction({
      payload: {
        money: money.value,
        direction: draft.direction,
        occurredAt,
        categoryId: draft.category,
        counterparty: nonBlankText(draft.counterparty),
        notes: nonBlankText(draft.notes),
      },
    })
    .pipe(Effect.provideService(RetryKey, Option.some(retryKey)));

  return true;
});

const markFailed = Effect.fnUntraced(function* (
  deps: Deps,
  sending: Sending,
  failure: Effect.Error<ReturnType<typeof attempt>>
) {
  const retryKey = Predicate.isTagged(failure, "ValidationFailed")
    ? yield* newRetryKey
    : sending.retryKey;

  yield* Effect.logWarning("The Transaction was not recorded", failureDiagnostic(failure));
  yield* changePending(deps, sending, (each) => [{ ...each, retryKey, status: "Failed" }]);
});

const send = (deps: Deps, sending: Sending): Effect.Effect<void> =>
  attempt(deps, sending).pipe(
    deps.attempts.withPermit,
    retryUnanswered,
    Effect.flatMap((recorded) =>
      recorded
        ? Effect.andThen(
            changePending(deps, sending, () => []),
            deps.reload
          )
        : Effect.void
    ),
    Effect.catchTag("BearerMissing", () =>
      Effect.logWarning("A recording waits until the WebSession can be used")
    ),
    Effect.catchIf(isUnauthenticatedError, () =>
      Effect.asVoid(deps.owner.endIfCurrent(sending.registry))
    ),
    Effect.catch((failure) => markFailed(deps, sending, failure)),
    Effect.withSpan("PendingRecordings.send")
  );

const resumeWith = (deps: Deps): Effect.Effect<void> =>
  Effect.gen(function* () {
    const registry = yield* deps.owner.registry;

    if (Option.isSome(registry.get(pausedAtom))) return;

    yield* store(deps, registry);

    if ((yield* deps.owner.registry) !== registry) return;

    yield* Effect.forEach(
      registry.get(quickRecordAtom).pending.filter(({ status }) => status === "Sending"),
      ({ retryKey }) =>
        FiberMap.run(deps.sending, retryKey, send(deps, { registry, retryKey }), {
          onlyIfMissing: true,
        }),
      { discard: true }
    );
  }).pipe(Effect.withSpan("PendingRecordings.resume"));

const submitWith = (deps: Deps): PendingRecordings["Service"]["submit"] =>
  Effect.fn("PendingRecordings.submit")(function* (registry, recording) {
    yield* deps.owner.writeIfCurrent(registry, quickRecordAtom, ({ pending, confirmations }) => ({
      confirmations: confirmations + 1,
      pending: [
        ...pending.filter(({ retryKey }) => retryKey !== recording.retryKey),
        { ...recording, status: "Sending" },
      ],
    }));
    yield* store(deps, registry);
    yield* FiberMap.run(
      deps.sending,
      recording.retryKey,
      send(deps, { registry, retryKey: recording.retryKey })
    );
  });

export class PendingRecordings extends Context.Service<
  PendingRecordings,
  {
    readonly submit: (registry: Registry, recording: PendingRecording) => Effect.Effect<void>;
    readonly resume: Effect.Effect<void>;
  }
>()("@fidy/mobile/features/quick-record/pending/PendingRecordings") {
  static readonly make = Effect.gen(function* () {
    const deps: Deps = {
      owner: yield* WebSessionOwner,
      custody: yield* BearerCustody,
      client: yield* makeLedgerClient,
      reload: (yield* TransactionsModel).reloadRecords,
      sending: yield* FiberMap.make<string>(),
      attempts: yield* Semaphore.make(simultaneousAttempts),
    };

    const resume = resumeWith(deps);

    yield* deps.owner.registries.pipe(
      Stream.runForEach(() => resume),
      Effect.forkScoped
    );

    return PendingRecordings.of({ submit: submitWith(deps), resume });
  });

  static readonly layer = Layer.effect(this, this.make);
}
