import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Equal,
  Layer,
  Option,
  Ref,
  Semaphore,
} from "effect";
import { BearerSource } from "@/transport/http";
import { SessionFailure } from "./contract";
import { SecureStorage, type StoredBearer, type StoredSession } from "./secure-storage";

export type Gate = Readonly<{ isProtected: boolean; isLocked: boolean }>;

type Moment = Readonly<{ wall: DateTime.Utc; awake: bigint }>;

type GateState = Readonly<{
  isProtected: boolean;
  passed: boolean;
  leftAt: Option.Option<Moment>;
}>;

const lockingAbsence = Duration.fromInputUnsafe("5 minutes");

const isLongEnough = Duration.isGreaterThanOrEqualTo(lockingAbsence);

const currentMoment: Effect.Effect<Moment> = Effect.all({
  wall: DateTime.now,
  awake: Clock.monotonicTimeNanos,
});

const isTooLongAgo = (leftAt: Option.Option<Moment>, now: Moment): boolean =>
  Option.exists(
    leftAt,
    ({ wall, awake }) =>
      DateTime.isLessThan(now.wall, wall) ||
      wall.pipe(DateTime.distance(now.wall), isLongEnough) ||
      isLongEnough(Duration.nanos(now.awake - awake))
  );

const makeGate = Effect.gen(function* () {
  const state = yield* Ref.make<GateState>({
    isProtected: false,
    passed: false,
    leftAt: Option.none(),
  });

  const change = (next: (current: GateState, now: Moment) => GateState): Effect.Effect<void> =>
    Effect.flatMap(currentMoment, (now) => Ref.update(state, (current) => next(current, now)));

  const isPassed = Effect.gen(function* () {
    const now = yield* currentMoment;
    const { passed, leftAt } = yield* Ref.get(state);

    return passed && !isTooLongAgo(leftAt, now);
  });

  return {
    isPassed,
    current: Effect.gen(function* () {
      const { isProtected } = yield* Ref.get(state);

      return { isProtected, isLocked: isProtected && !(yield* isPassed) };
    }),
    protect: (isProtected: boolean): Effect.Effect<void> =>
      change((current) => ({ ...current, isProtected })),
    reset: change(({ leftAt }) => ({ isProtected: false, passed: false, leftAt })),
    pass: change(({ isProtected, leftAt }, now) => ({
      isProtected,
      passed: true,
      leftAt: Option.map(leftAt, () => now),
    })),
    close: change((current) => ({ ...current, passed: false })),
    leave: change((current, now) => ({
      ...current,
      leftAt: Option.orElseSome(current.leftAt, () => now),
    })),
    isAway: Effect.gen(function* () {
      const { isProtected, leftAt } = yield* Ref.get(state);

      return Option.isSome(leftAt) || (isProtected && !(yield* isPassed));
    }),
    comeBack: Effect.gen(function* () {
      const now = yield* currentMoment;

      return yield* Ref.modify(state, ({ isProtected, passed, leftAt }) => {
        const tooLong = isTooLongAgo(leftAt, now);

        return [tooLong, { isProtected, passed: passed && !tooLong, leftAt: Option.none() }];
      });
    }),
  };
});

const readUsable = (
  storage: SecureStorage["Service"],
  gate: Effect.Success<typeof makeGate>
): Effect.Effect<Option.Option<StoredSession>> =>
  Effect.gen(function* () {
    const session = yield* storage.read;
    const isPassed = yield* gate.isPassed;

    return Option.filter(session, ({ isProtected }) => isPassed || !isProtected);
  }).pipe(Effect.orElseSucceed(() => Option.none<StoredSession>()));

const rememberProtection = Effect.fnUntraced(function* (
  storage: SecureStorage["Service"],
  gate: Effect.Success<typeof makeGate>
) {
  const session = yield* storage.read;

  if (Option.isSome(session)) yield* gate.protect(session.value.isProtected);

  return Option.isSome(session);
});

const nothingStored = Effect.logWarning("There was no stored session to change").pipe(
  Effect.andThen(Effect.fail(SessionFailure.make({ reason: "SignedOut" })))
);

const rewrite = Effect.fnUntraced(function* (
  storage: SecureStorage["Service"],
  change: Partial<StoredSession>
) {
  const session = yield* storage.read;

  if (Option.isNone(session)) return yield* nothingStored;

  yield* storage.write({ ...session.value, ...change });
});

type Replacement = Readonly<{ from: StoredBearer; to: StoredBearer }>;

const replaceBearer = Effect.fnUntraced(function* (
  storage: SecureStorage["Service"],
  { from, to }: Replacement
) {
  const session = yield* storage.read;
  const holdsFrom = Option.exists(session, ({ bearer }) => Equal.equals(bearer, from));

  yield* holdsFrom ? rewrite(storage, { bearer: to }) : nothingStored;
});

const lentWhile = (
  lending: Ref.Ref<boolean>,
  usable: Effect.Effect<Option.Option<StoredBearer>>
): Effect.Effect<Option.Option<StoredBearer>> =>
  lending.pipe(
    Ref.get,
    Effect.flatMap((isLent) => (isLent ? usable : Effect.succeedNone)),
    Effect.withSpan("BearerCustody.lent")
  );

export class BearerCustody extends Context.Service<
  BearerCustody,
  {
    readonly storedIgnoringGate: Effect.Effect<Option.Option<StoredBearer>, SessionFailure>;
    readonly usable: Effect.Effect<Option.Option<StoredBearer>>;
    readonly outbox: Effect.Effect<Option.Option<StoredSession["outbox"]>>;
    readonly writeOutbox: (outbox: StoredSession["outbox"]) => Effect.Effect<void, SessionFailure>;
    readonly gate: Effect.Effect<Gate>;
    readonly keep: (bearer: StoredBearer) => Effect.Effect<void, SessionFailure>;
    readonly replace: (change: Replacement) => Effect.Effect<void, SessionFailure>;
    readonly lend: (isLent: boolean) => Effect.Effect<void>;
    readonly lent: Effect.Effect<Option.Option<StoredBearer>>;
    readonly discard: Effect.Effect<void>;
    readonly refreshProtection: Effect.Effect<void, SessionFailure>;
    readonly pass: Effect.Effect<boolean, SessionFailure>;
    readonly setProtection: (isProtected: boolean) => Effect.Effect<void, SessionFailure>;
    readonly leave: Effect.Effect<void>;
    readonly isAway: Effect.Effect<boolean>;
    readonly comeBack: Effect.Effect<boolean>;
  }
>()("@fidy/mobile/session/custody/BearerCustody") {
  static readonly make = Effect.gen(function* () {
    const storage = yield* SecureStorage;
    const gate = yield* makeGate;
    const serial = (yield* Semaphore.make(1)).withPermit;
    const lending = yield* Ref.make(true);
    const reset = Effect.andThen(gate.reset, Ref.set(lending, true));

    const remembered = serial(rememberProtection(storage, gate));

    const writeProtection = Effect.fnUntraced(function* (isProtected: boolean) {
      yield* rewrite(storage, { isProtected });
      yield* gate.protect(isProtected);
    }, serial);

    const usableSession = readUsable(storage, gate);

    const usable = Effect.map(
      usableSession,
      Option.map(({ bearer }) => bearer)
    );

    return BearerCustody.of({
      storedIgnoringGate: storage.read.pipe(
        Effect.map(Option.map(({ bearer }) => bearer)),
        Effect.withSpan("BearerCustody.storedIgnoringGate")
      ),
      usable: usable.pipe(Effect.withSpan("BearerCustody.usable")),
      lent: lentWhile(lending, usable),
      lend: (isLent) => Ref.set(lending, isLent).pipe(Effect.withSpan("BearerCustody.lend")),
      replace: (change) =>
        replaceBearer(storage, change).pipe(serial, Effect.withSpan("BearerCustody.replace")),
      outbox: usableSession.pipe(
        Effect.map(Option.map(({ outbox }) => outbox)),
        Effect.withSpan("BearerCustody.outbox")
      ),
      writeOutbox: (outbox) =>
        rewrite(storage, { outbox }).pipe(serial, Effect.withSpan("BearerCustody.writeOutbox")),
      gate: gate.current.pipe(Effect.withSpan("BearerCustody.gate")),
      keep: (bearer) =>
        storage
          .write({ bearer, isProtected: false, outbox: [] })
          .pipe(Effect.andThen(reset), serial, Effect.withSpan("BearerCustody.keep")),
      discard: storage.remove.pipe(
        Effect.andThen(reset),
        serial,
        Effect.withSpan("BearerCustody.discard")
      ),
      refreshProtection: Effect.asVoid(remembered).pipe(
        Effect.withSpan("BearerCustody.refreshProtection")
      ),
      pass: gate.pass.pipe(
        Effect.andThen(remembered),
        Effect.tapError(() => gate.close),
        Effect.withSpan("BearerCustody.pass")
      ),
      setProtection: (isProtected) =>
        gate.pass.pipe(
          Effect.andThen(writeProtection(isProtected)),
          Effect.withSpan("BearerCustody.setProtection")
        ),
      leave: gate.leave.pipe(Effect.withSpan("BearerCustody.leave")),
      isAway: gate.isAway.pipe(Effect.withSpan("BearerCustody.isAway")),
      comeBack: gate.comeBack.pipe(Effect.withSpan("BearerCustody.comeBack")),
    });
  });

  static readonly layer = Layer.effect(this, this.make);

  static readonly supplyingTransport: Layer.Layer<
    BearerCustody | BearerSource,
    never,
    SecureStorage
  > = Layer.effect(
    BearerSource,
    Effect.gen(function* () {
      const { lent } = yield* BearerCustody;

      return BearerSource.of({ read: lent });
    })
  ).pipe(Layer.provideMerge(this.layer));
}
