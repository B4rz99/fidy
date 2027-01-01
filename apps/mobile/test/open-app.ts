import { AuthenticatedAppPairing, type ListedNotice, type Transaction } from "@fidy/server/client";
import { vi } from "@effect/vitest";
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Latch,
  Layer,
  Queue,
  Redacted,
  Schema,
  type Scope,
} from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { AppleSignIns } from "@/commands/apple-sign-in.fixture";
import { type AppCommand, type AppState, runCommand } from "@/commands/catalog";
import { LoginApproval } from "@/commands/login-approval.fixture";
import { OpenedPage } from "@/commands/opened-page.fixture";
import { ProviderSheets } from "@/commands/provider-sheet.fixture";
import { Sensor, type SensorAnswer } from "@/commands/biometrics.fixture";
import { appCore } from "@/composition";
import { Biometrics, type ConfirmationPurpose } from "@/features/app-lock/contract";
import {
  Clipboard,
  NativeActionFailed,
  SignsInWithApple,
} from "@/features/authentication/contract";
import { Navigator } from "@/navigation/navigator";
import { type HeadlessApp, type Phone, newPhone } from "@/runtime";
import { SessionFailure } from "@/session/contract";
import { ApiOrigin } from "@/session/owner";
import { SecureStorage, type StoredSession } from "@/session/secure-storage";
import { accountOf, alice, bob, now } from "./fixtures";
import { inProcessServer, origins } from "./in-process-server";
import { type Observed, observedOnce } from "./local-app";
import { type Held, admittedBy, networkOver } from "./network";
import type { ServedBudget } from "./served-budgets";
import { type ServedRecurring, servedRecurring } from "./served-recurring";
import type { ServedReview } from "./served-reviews";

const usualLongestWait = "4 seconds";

const makePhoneClock = Effect.fn(function* (start: DateTime.Utc, longestWait: Duration.Input) {
  const clock = yield* TestClock.make();
  const waits = yield* Queue.unbounded<Duration.Duration>();
  const longerWaits = yield* Queue.unbounded<Duration.Duration>();
  const skippedWaits = yield* Queue.unbounded<Duration.Duration>();
  const isLonger = Duration.isGreaterThan(Duration.fromInputUnsafe(longestWait));
  const wall = { shift: 0 };
  const read = (): number => clock.currentTimeMillisUnsafe() + wall.shift;

  yield* clock.setTime(start.epochMilliseconds);

  const phone: Clock.Clock = {
    ...clock,
    currentTimeMillisUnsafe: read,
    currentTimeMillis: Effect.sync(read),
    sleep: (duration) =>
      Effect.andThen(
        Queue.offer(isLonger(duration) ? longerWaits : waits, duration),
        clock.sleep(duration)
      ),
  };

  const nextWait = Queue.take(waits);

  return {
    phone,
    nextWait,
    skippedWaits,
    startsWaiting: (duration: Duration.Input): Effect.Effect<void> =>
      Queue.take(longerWaits).pipe(
        Effect.repeat({ until: Duration.equals(Duration.fromInputUnsafe(duration)) }),
        Effect.asVoid
      ),
    skipWaits: nextWait.pipe(
      Effect.tap((wait) => clock.adjust(wait)),
      Effect.flatMap((wait) => Queue.offer(skippedWaits, wait)),
      Effect.forever,
      Effect.forkScoped
    ),
    pass: (duration: Duration.Input): Effect.Effect<void> => clock.adjust(duration),
    shiftWall: (duration: Duration.Input): void => {
      wall.shift += Duration.toMillis(duration);
    },
  };
});

const bearerLength = 43;

const aliceBearer = "alice".padEnd(bearerLength, "_");

const sessionOfAlice = (isProtected: boolean): StoredSession => ({
  bearer: Schema.decodeSync(AuthenticatedAppPairing)({
    status: "authenticated",
    session: aliceBearer,
  }).session,
  isProtected,
  outbox: [],
});

const unreadable = Effect.fail(SessionFailure.make({ reason: "Unavailable" }));

const makePhoneStorage = Effect.gen(function* () {
  const memory = yield* SecureStorage.makeMemory;
  const access = { isRefused: false, turn: Effect.void };

  const whenGranted = <A>(
    use: Effect.Effect<A, SessionFailure>
  ): Effect.Effect<A, SessionFailure> =>
    Effect.suspend(() => {
      const { turn } = access;

      access.turn = Effect.void;

      return Effect.andThen(turn, access.isRefused ? unreadable : use);
    });

  return {
    memory,
    service: SecureStorage.of({
      read: whenGranted(memory.read),
      write: (session) => whenGranted(memory.write(session)),
      remove: memory.remove,
    }),
    refuse: (isRefused: boolean): void => {
      access.isRefused = isRefused;
    },
    holdNext: Effect.gen(function* () {
      const asked = yield* Latch.make();
      const released = yield* Latch.make();

      access.turn = Effect.andThen(asked.open, released.await);

      return { asked: asked.await, release: Effect.asVoid(released.open) } satisfies Held;
    }),
  };
});

const makePhone = Effect.fnUntraced(function* (
  storage: SecureStorage["Service"],
  answer: SensorAnswer
) {
  const phone = yield* Layer.build(newPhone);
  const { confirm, ...biometrics } = Context.get(phone, Biometrics);
  const prompts: Array<ConfirmationPurpose> = [];
  const prompted = yield* Queue.unbounded<ConfirmationPurpose>();

  yield* Context.get(phone, Sensor).answerWith(answer);

  return {
    prompts,
    prompted: Queue.take(prompted),
    services: phone.pipe(
      Context.add(SecureStorage, storage),
      Context.add(
        Biometrics,
        Biometrics.of({
          ...biometrics,
          confirm: (purpose) =>
            Effect.suspend(() => {
              prompts.push(purpose);

              return Effect.andThen(Queue.offer(prompted, purpose), confirm(purpose));
            }),
        })
      )
    ),
  };
});

type PhoneClipboard = {
  readonly copied: Array<string>;
  isBroken: boolean;
  readonly layer: Layer.Layer<Clipboard>;
};

const makeClipboard = (): PhoneClipboard => {
  const clipboard: PhoneClipboard = {
    copied: [],
    isBroken: false,
    layer: Layer.succeed(
      Clipboard,
      Clipboard.of({
        copy: (text) =>
          Effect.suspend(() => {
            if (clipboard.isBroken) return Effect.fail(NativeActionFailed.make({}));

            clipboard.copied.push(Redacted.value(text));

            return Effect.void;
          }),
      })
    ),
  };

  return clipboard;
};

type Installed = Readonly<{
  client: HttpClient.HttpClient;
  servers: Readonly<{ api: string; fixtures: string }>;
  phone: Layer.Layer<Phone>;
  clipboard: Layer.Layer<Clipboard>;
  signsInWithApple: boolean;
}>;

const appOn = ({
  client,
  servers,
  phone,
  clipboard,
  signsInWithApple,
}: Installed): Layer.Layer<HeadlessApp> =>
  appCore.pipe(
    Layer.provideMerge(Navigator.memory),
    Layer.provideMerge(LoginApproval.layer(servers.fixtures)),
    Layer.provideMerge(ProviderSheets.fixture),
    Layer.provideMerge(AppleSignIns.layer(servers.fixtures)),
    Layer.provideMerge(OpenedPage.fixture),
    Layer.provideMerge(clipboard),
    Layer.provideMerge(phone),
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(Layer.succeed(ApiOrigin, servers.api)),
    Layer.provide(Layer.succeed(SignsInWithApple, signsInWithApple))
  );

type Running = Readonly<{
  within: <A, E>(effect: Effect.Effect<A, E, HeadlessApp>) => Effect.Effect<A, E>;
  run: (command: AppCommand) => Effect.Effect<AppState, SessionFailure>;
  until: (reached: (state: Observed) => boolean) => Effect.Effect<Observed>;
  observed: Effect.Effect<Observed>;
}>;

const startApp = Effect.fn(function* (
  installed: Installed,
  clock: Clock.Clock
): Effect.fn.Return<Running, never, Scope.Scope> {
  const onPhone = Effect.provideService(Clock.Clock, clock);
  const services = yield* appOn(installed).pipe(Layer.build, onPhone);

  const within: Running["within"] = (effect) =>
    effect.pipe(Effect.provideContext(services), onPhone);

  return {
    within,
    run: (command) => within(runCommand(command)),
    until: (reached) => within(observedOnce(reached)),
    observed: within(observedOnce(() => true)),
  };
});

const fixDate = Effect.acquireRelease(
  Effect.sync(() => vi.useFakeTimers({ toFake: ["Date"], now: now.epochMilliseconds })),
  () => Effect.sync(() => vi.useRealTimers())
);

export type Opening = Readonly<{
  transactions: ReadonlyArray<Transaction>;
  reviews: ReadonlyArray<ServedReview>;
  reviewsPerPage: number;
  budgets: ReadonlyArray<ServedBudget>;
  recurring: ServedRecurring;
  notices: ReadonlyArray<ListedNotice>;
  session: "Open" | "Protected" | "None";
  sensor: SensorAnswer;
  waits: "Skipped" | "Held";
  longestWait: Duration.Input;
  pairingLifetime: Duration.Input;
  signsInWithApple: boolean;
}>;

const usualOpening: Opening = {
  transactions: [],
  reviews: [],
  reviewsPerPage: 50,
  budgets: [],
  recurring: servedRecurring(),
  notices: [],
  session: "Open",
  sensor: "unenrolled",
  waits: "Skipped",
  longestWait: usualLongestWait,
  pairingLifetime: "10 minutes",
  signsInWithApple: true,
};

export const openApp = Effect.fn(function* (opening: Partial<Opening> = {}) {
  const { session, sensor, waits, longestWait, pairingLifetime, signsInWithApple, ...contents } = {
    ...usualOpening,
    ...opening,
  };

  yield* fixDate;

  const clock = yield* makePhoneClock(now, longestWait);

  if (waits === "Skipped") yield* clock.skipWaits;

  const accounts = {
    alice: accountOf({ id: alice, ...contents }),
    bob: accountOf({
      ...contents,
      id: bob,
      transactions: [],
      reviews: [],
      budgets: [],
      recurring: servedRecurring(),
      notices: [],
    }),
  };

  const { client, sessions } = yield* inProcessServer(accounts, pairingLifetime).pipe(
    Effect.provideService(Clock.Clock, clock.phone)
  );

  const network = networkOver(client);
  const storage = yield* makePhoneStorage;

  if (session !== "None") {
    sessions.set(aliceBearer, accounts.alice);
    yield* storage.memory.write(sessionOfAlice(session === "Protected"));
  }

  const { services, prompts, prompted } = yield* makePhone(storage.service, sensor);

  const clipboard = makeClipboard();

  const start = startApp(
    {
      client: network.client,
      servers: origins,
      phone: Layer.succeedContext(services),
      clipboard: clipboard.layer,
      signsInWithApple,
    },
    clock.phone
  );

  return {
    ...(yield* start),
    reopen: start,
    network,
    secondsOf: (request: string): ReadonlyArray<number> =>
      network
        .sentAt(request)
        .map((at) => Duration.toSeconds(Duration.millis(at - now.epochMilliseconds))),
    sessions,
    accounts,
    clipboard,
    storage,
    clock,
    prompts,
    prompted,
  };
});

export const openServedApp = Effect.fn(function* (
  servers: Installed["servers"],
  longestWait: Duration.Input = usualLongestWait
) {
  const clock = yield* makePhoneClock(yield* DateTime.now, longestWait);

  yield* clock.skipWaits;

  const client = yield* admittedBy(yield* HttpClient.HttpClient);
  const network = networkOver(client);
  const storage = yield* makePhoneStorage;
  const { services } = yield* makePhone(storage.service, "match");

  const start = startApp(
    {
      client: network.client,
      servers,
      phone: Layer.succeedContext(services),
      clipboard: Clipboard.memory,
      signsInWithApple: true,
    },
    clock.phone
  );

  return {
    ...(yield* start),
    reopen: start,
    client,
    network,
    clock,
    storage,
    memory: storage.memory,
  };
});
