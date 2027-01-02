import { describe, expect, it, vi } from "@effect/vitest";
import { DateTime, Duration, Effect, Fiber, Latch, Option, Redacted, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { Continue, ContinueWithWhatsApp } from "@/commands/catalog";
import {
  type FixtureName,
  dismissedIdentity,
  postToFixture,
} from "@/commands/login-approval.fixture";
import {
  AcceptConsent,
  type AuthenticationNotice,
  Cancel,
  ChooseIntent,
  ChoosingLogin,
  CodeExpired,
  CodeRefused,
  Unavailable,
  WaitingForWhatsApp,
  WhatsApp,
  choosingLogin,
} from "@/features/authentication/contract";
import {
  AuthenticationModel,
  authenticationAtom,
  codeValidityAtom,
} from "@/features/authentication/model";
import { validityLeft } from "@/features/authentication/whatsapp";
import { signedOut } from "@/session/contract";
import { alice, bob, now } from "./fixtures";
import { origins } from "./in-process-server";
import {
  type Answer,
  limitedFor,
  lostAnswer,
  noAnswer,
  pendingFor,
  refusedPairing,
  unreadable,
} from "./network";
import { type Opening, openApp } from "./open-app";

const start = "POST /app/pairings";

const redeem = "POST /app/pairings/redeem";

const revocation = "POST /app/session/logout";

const message =
  "https://wa.me/12056871742?text=Aprueba%20el%20c%C3%B3digo%20de%20inicio%20de%20sesi%C3%B3n%20BCDF-GHJK";

const waiting = WaitingForWhatsApp.make({
  publicCode: Schema.decodeSync(WaitingForWhatsApp.fields.publicCode)("BCDF-GHJK"),
  confirmationNumber: 42,
  expiresAt: DateTime.makeUnsafe("2026-03-18T15:10:00.000Z"),
});

const openWhatsApp = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({ session: "None", longestWait: "14 seconds", ...opening });
  const opened: Array<string> = [];
  const open = yield* Latch.make();

  const approve = (as: FixtureName): Effect.Effect<void> =>
    postToFixture({
      client: app.network.client,
      url: new URL("/approve", origins.fixtures),
      body: { publicCode: waiting.publicCode, as },
    }).pipe(Effect.orDie);

  const whatsappOf = (as: FixtureName): WhatsApp["Service"] =>
    WhatsApp.of({
      open: (url) =>
        Effect.suspend(() => {
          opened.push(url);

          return as === dismissedIdentity ? Effect.void : approve(as);
        }).pipe(Effect.andThen(open.open)),
    });

  const model = yield* app.within(AuthenticationModel);

  return {
    ...app,
    opened,
    whenOpened: open.await,
    approve,
    tapTwice: (as: FixtureName): Effect.Effect<unknown> => {
      const tap = app.within(model.continueWithWhatsApp(whatsappOf(as)));

      return Effect.all([tap, tap], { concurrency: "unbounded" });
    },
    reopen: app.within(model.reopenWhatsApp(whatsappOf(dismissedIdentity))),
    saveCode: app.within(model.acknowledgeRecoveryCode),
  };
});

describe("continuing with WhatsApp", () => {
  it.effect("signs in the User who taps the number", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openWhatsApp();
      const { session, authentication } = yield* run(ContinueWithWhatsApp.make({ as: "bob" }));

      expect(session).toMatchObject({ user: { id: bob } });
      expect(authentication).toStrictEqual(choosingLogin);
      expect(network.sent(start)).toBe(1);
    })
  );

  it.effect("opens the same message again for the same pairing", () =>
    Effect.gen(function* () {
      const { run, reopen, observed, opened, network } = yield* openWhatsApp({ waits: "Held" });

      const { authentication, openedPage } = yield* run(
        ContinueWithWhatsApp.make({ as: "dismiss" })
      );

      expect(authentication).toStrictEqual(waiting);
      expect(openedPage).toStrictEqual(Option.some(message));

      yield* reopen;

      expect(opened).toStrictEqual([message]);
      expect((yield* observed).authentication).toStrictEqual(waiting);
      expect(network.sent(start)).toBe(1);
    })
  );

  it.effect.each<Opening["session"]>(["None", "Open"])(
    "starts one pairing for two taps, whatever session had ended: %s",
    (session) =>
      Effect.gen(function* () {
        const { tapTwice, whenOpened, observed, opened, sessions, network } = yield* openWhatsApp({
          session,
          waits: "Held",
        });

        sessions.clear();
        yield* Effect.forkChild(tapTwice(dismissedIdentity));
        yield* whenOpened;

        expect((yield* observed).authentication).toStrictEqual(waiting);
        expect(opened).toStrictEqual([message]);
        expect(network.sent(start)).toBe(1);
      })
  );

  it.effect.each<
    Readonly<{
      name: string;
      answers: ReadonlyArray<Answer>;
      pairingLifetime: Duration.Input;
      notice: AuthenticationNotice;
      polls: ReadonlyArray<number>;
    }>
  >([
    {
      name: "a code that expires",
      answers: [pendingFor(5), pendingFor(5), pendingFor(5)],
      pairingLifetime: "17 seconds",
      notice: CodeExpired.make({}),
      polls: [0, 5, 14],
    },
    {
      name: "a code refused near its end",
      answers: [pendingFor(5), pendingFor(5), refusedPairing],
      pairingLifetime: "17 seconds",
      notice: CodeExpired.make({}),
      polls: [0, 5, 14],
    },
    {
      name: "an unreadable answer",
      answers: [unreadable],
      pairingLifetime: "10 minutes",
      notice: Unavailable.make({}),
      polls: [0],
    },
    {
      name: "a lost WebSession",
      answers: [lostAnswer, limitedFor(7), refusedPairing, refusedPairing],
      pairingLifetime: "10 minutes",
      notice: CodeRefused.make({}),
      polls: [0, 5, 12, 19],
    },
    {
      name: "another number",
      answers: [refusedPairing, refusedPairing],
      pairingLifetime: "10 minutes",
      notice: CodeRefused.make({}),
      polls: [0, 5],
    },
  ])("returns to login with the notice of $name", ({ answers, pairingLifetime, notice, polls }) =>
    Effect.gen(function* () {
      const { run, network, secondsOf, storage } = yield* openWhatsApp({ pairingLifetime });

      network.answerNext(redeem, ...answers);

      const { session, authentication } = yield* run(ContinueWithWhatsApp.make({ as: "alice" }));

      expect(authentication).toStrictEqual(ChoosingLogin.make({ intent: "login", notice }));
      expect(session).toStrictEqual(signedOut);
      expect(secondsOf(redeem)).toStrictEqual(polls);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("asks again about one refusal, and about another after a pending answer", () =>
    Effect.gen(function* () {
      const { run, network, secondsOf } = yield* openWhatsApp();

      network.answerNext(redeem, refusedPairing, pendingFor(5), refusedPairing);

      const { session } = yield* run(ContinueWithWhatsApp.make({ as: "alice" }));

      expect(session).toMatchObject({ user: { id: alice } });
      expect(secondsOf(redeem)).toStrictEqual([0, 5, 10, 15]);
    })
  );
});

const fakeTimers = Effect.acquireRelease(
  Effect.sync(() =>
    vi.useFakeTimers({
      now: now.epochMilliseconds,
      toFake: ["Date", "setTimeout", "clearTimeout"],
    })
  ),
  () => Effect.sync(() => vi.useRealTimers())
);

const newRegistry = Effect.acquireRelease(
  Effect.sync(() => AtomRegistry.make()),
  (registry) => Effect.sync(() => registry.dispose())
);

describe("the time left", () => {
  it.each([
    { at: "2026-03-18T14:59:00.000Z", left: "10:00" },
    { at: "2026-03-18T15:00:00.000Z", left: "10:00" },
    { at: "2026-03-18T15:00:01.400Z", left: "09:59" },
    { at: "2026-03-18T15:09:51.000Z", left: "00:09" },
    { at: "2026-03-18T15:10:00.000Z", left: "00:00" },
    { at: "2026-03-18T15:10:05.000Z", left: "00:00" },
  ])("reads $left at $at", ({ at, left }) => {
    expect(validityLeft({ expiresAt: waiting.expiresAt, now: DateTime.makeUnsafe(at) })).toBe(left);
  });

  it.effect("counts down every second while the app waits", () =>
    Effect.gen(function* () {
      yield* fakeTimers;

      const registry = yield* newRegistry;

      const shownAfter = (millis: number): Effect.Effect<Option.Option<string>> =>
        Effect.tryPromise(() => vi.advanceTimersByTimeAsync(millis)).pipe(
          Effect.orDie,
          Effect.map(() => registry.get(codeValidityAtom))
        );

      registry.set(authenticationAtom, waiting);
      registry.mount(codeValidityAtom);

      expect(yield* shownAfter(0)).toStrictEqual(Option.some("10:00"));
      expect(yield* shownAfter(1000)).toStrictEqual(Option.some("09:59"));
      expect(yield* shownAfter(1000)).toStrictEqual(Option.some("09:58"));
    })
  );
});

describe("cancelling", () => {
  it.effect("stops asking, and a later approval signs nobody in", () =>
    Effect.gen(function* () {
      const app = yield* openWhatsApp({ waits: "Held" });
      const { run, observed, approve, clock, network, sessions, storage } = app;

      yield* run(ContinueWithWhatsApp.make({ as: "dismiss" }));
      yield* clock.nextWait;

      const cancelled = yield* run(Cancel.make({}));

      expect(cancelled.authentication).toStrictEqual(choosingLogin);

      yield* approve("alice");
      yield* clock.pass("10 minutes");

      expect((yield* observed).session).toStrictEqual(signedOut);
      expect(network.sent(redeem)).toBe(1);
      expect(sessions.size).toBe(0);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  const approveAndHoldUser = Effect.fnUntraced(function* () {
    const app = yield* openWhatsApp({ waits: "Held" });
    const { asked } = yield* app.network.hold("GET /user");

    yield* Effect.forkChild(app.run(ContinueWithWhatsApp.make({ as: "alice" })));
    yield* asked;

    expect(Option.isSome(yield* app.storage.memory.read)).toBe(true);

    return app;
  });

  it.effect("ends the WebSession of a User who is still being loaded", () =>
    Effect.gen(function* () {
      const { run, sessions, storage, network } = yield* approveAndHoldUser();

      const { session, authentication } = yield* run(Cancel.make({}));

      expect(network.sent(revocation)).toBe(1);
      expect(sessions.size).toBe(0);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
      expect(session).toStrictEqual(signedOut);
      expect(authentication).toStrictEqual(choosingLogin);
    })
  );

  it.effect("waits 3 seconds for a server that never confirms the end", () =>
    Effect.gen(function* () {
      const { run, storage, network, clock } = yield* approveAndHoldUser();

      network.answerNext(revocation, noAnswer);

      yield* Effect.addFinalizer(() => clock.pass("1 minute"));

      const cancelling = yield* Effect.forkChild(run(Cancel.make({})));

      expect(yield* clock.nextWait).toStrictEqual(Duration.seconds(3));

      yield* clock.pass("2999 millis");

      expect(cancelling.pollUnsafe()).toBeUndefined();

      yield* clock.pass("1 millis");

      const { session, authentication } = yield* Fiber.join(cancelling);

      expect(session).toStrictEqual(signedOut);
      expect(authentication).toStrictEqual(choosingLogin);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );
});

describe("replacing a signup that is still storing its WebSession", () => {
  it.effect("waits for it and then keeps the bearer of the login", () =>
    Effect.gen(function* () {
      const app = yield* openWhatsApp({ waits: "Held" });
      const { run, tapTwice, saveCode, opened } = app;
      const { network, storage, sessions, observed } = app;

      yield* run(ChooseIntent.make({ intent: "signup" }));
      yield* run(AcceptConsent.make({ accepted: true }));

      const redemption = yield* network.holdAnswer(redeem);

      yield* Effect.forkChild(run(Continue.make({ provider: "google", as: "alice" })));
      yield* redemption.asked;

      const storing = yield* storage.holdNext;

      yield* redemption.release;
      yield* storing.asked;
      yield* saveCode;

      const tapped = yield* Effect.forkChild(tapTwice("bob"), { startImmediately: true });

      yield* storing.release;
      yield* Fiber.join(tapped);

      const { bearer } = Option.getOrThrow(yield* storage.memory.read);

      expect((yield* observed).session).toMatchObject({ user: { id: bob } });
      expect([...sessions.keys()]).toStrictEqual([Redacted.value(bearer)]);
      expect(
        network.requests().filter((each) => each === start || each === revocation)
      ).toStrictEqual([start, revocation, start]);
      expect(opened).toStrictEqual([message]);
    })
  );
});
