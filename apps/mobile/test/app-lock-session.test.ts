import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";
import {
  Continue,
  Login,
  Logout,
  RecoveryCodeSaved,
  SensorAnswers,
  State,
} from "@/commands/catalog";
import { AnswerOffer, SetProtection } from "@/features/app-lock/contract";
import {
  AcceptConsent,
  ChooseIntent,
  ChoosingLogin,
  SessionEnded,
  Unavailable,
  choosingLogin,
  recoveryCodeShown,
} from "@/features/authentication/contract";
import { RefreshDashboard } from "@/features/dashboard/contract";
import { signedOut } from "@/session/contract";
import { alice, bob } from "./fixtures";
import { become, goTo, openProtected } from "./moves";
import { unavailable } from "./network";
import type { Opening } from "./open-app";

const user = "GET /user";

const revocation = "POST /app/session/logout";

const logout = Logout.make({});

const logIn = Login.make({ as: "alice" });

const lookAt = State.make({});

const refresh = RefreshDashboard.make({});

const decline = AnswerOffer.make({ accepted: false });

const accept = AnswerOffer.make({ accepted: true });

const protect = (enabled: boolean): typeof SetProtection.Type => SetProtection.make({ enabled });

const openWith = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openProtected(opening);

  yield* app.run(become("active"));

  return app;
});

const openLocked = openWith({ sensor: "cancel" });

const openAjustes = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openWith(opening);

  yield* app.run(goTo("ajustes"));

  return app;
});

describe("logging out and logging in", () => {
  it.effect("needs no unlock, ends the session on the server and offers unlock again", () =>
    Effect.gen(function* () {
      const { run, network, sessions, prompts } = yield* openLocked;
      const loggedOut = yield* run(logout);

      expect(loggedOut.session).toStrictEqual(signedOut);
      expect(loggedOut.authentication).toStrictEqual(choosingLogin);
      expect(network.requests()).toStrictEqual([revocation]);
      expect([...sessions]).toStrictEqual([]);
      expect(prompts).toHaveLength(1);

      const loggedIn = yield* run(logIn);

      expect(loggedIn.lock).toMatchObject({ screen: "Offer", protection: "Off" });
    })
  );

  it.effect("offers unlock again after a session that the server ended", () =>
    Effect.gen(function* () {
      const { run, sessions } = yield* openWith();

      sessions.clear();

      const ended = yield* run(refresh);

      expect(ended.authentication).toMatchObject({ notice: SessionEnded.make({}) });

      const loggedIn = yield* run(logIn);

      expect(loggedIn.lock).toMatchObject({ screen: "Offer", protection: "Off" });
    })
  );

  it.effect("refuses a login while locked and keeps the protected session", () =>
    Effect.gen(function* () {
      const { run, network, storage } = yield* openLocked;
      const kept = yield* storage.memory.read;

      expect((yield* Effect.flip(run(logIn))).reason).toBe("AlreadySignedIn");

      storage.refuse(true);

      expect((yield* Effect.flip(run(logIn))).reason).toBe("Unavailable");

      storage.refuse(false);

      expect(network.requests()).toStrictEqual([]);
      expect(yield* storage.memory.read).toStrictEqual(kept);
      expect((yield* run(lookAt)).lock).toMatchObject({ screen: "Lock", protection: "On" });
    })
  );

  it.effect("keeps the session when the server does not end it", () =>
    Effect.gen(function* () {
      const { run, observed, network, storage } = yield* openWith();
      const kept = yield* storage.memory.read;

      network.answerNext(revocation, unavailable);

      expect((yield* Effect.flip(run(logout))).reason).toBe("Unavailable");

      const { session, lock } = yield* observed;

      expect(session).toMatchObject({ user: { id: alice } });
      expect(lock).toMatchObject({ notice: "LogoutFailed", loggingOut: false });
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );

  it.effect("fails without a request when the bearer cannot be read", () =>
    Effect.gen(function* () {
      const { run, observed, network, storage } = yield* openWith();
      const kept = yield* storage.memory.read;

      storage.refuse(true);

      expect((yield* Effect.flip(run(logout))).reason).toBe("Unavailable");
      expect((yield* observed).lock.notice).toBe("LogoutFailed");
      expect(network.sent(revocation)).toBe(0);
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );

  const failLogoutWhileAway = Effect.fnUntraced(function* () {
    const app = yield* openAjustes();
    const { asked, release } = yield* app.network.hold(revocation, unavailable);
    const leaving = yield* app.run(logout).pipe(Effect.flip, Effect.forkChild);

    yield* asked;
    yield* app.follow("inactive");
    yield* release;
    yield* Fiber.join(leaving);
    yield* app.follow("background");

    return app;
  });

  it.effect("shows on return, unlocked, that it failed while the User was away", () =>
    Effect.gen(function* () {
      const { follow } = yield* failLogoutWhileAway();

      expect((yield* follow("active")).lock).toMatchObject({
        screen: "App",
        notice: "LogoutFailed",
      });
    })
  );

  it.effect("shows on return, locked, that it failed while the User was away", () =>
    Effect.gen(function* () {
      const { follow, clock, prompted, answerWith } = yield* failLogoutWhileAway();

      yield* prompted;
      yield* clock.pass("5 minutes");
      yield* answerWith("wait");

      const returning = yield* Effect.forkChild(follow("active"));

      yield* prompted;
      yield* answerWith("cancel");

      const { lock } = yield* Fiber.join(returning);

      expect(lock).toMatchObject({ screen: "Lock", asking: false, notice: "LogoutFailed" });
    })
  );

  it.effect("shows behind the prompt of the lock that it failed while the User was away", () =>
    Effect.gen(function* () {
      const { follow, clock, prompted, answerWith } = yield* failLogoutWhileAway();

      yield* prompted;
      yield* clock.pass("5 minutes");
      yield* answerWith("wait");
      yield* Effect.forkChild(follow("active"));
      yield* prompted;

      const { lock } = yield* follow("inactive");

      expect(lock).toMatchObject({ screen: "Lock", asking: true, notice: "LogoutFailed" });
    })
  );

  it.effect("forgets the notice of the lock once the User leaves with it in view", () =>
    Effect.gen(function* () {
      const { follow, observed } = yield* openWith({ sensor: "mismatch" });

      expect((yield* observed).lock.notice).toBe("NotConfirmed");

      yield* follow("inactive");

      expect((yield* follow("active")).lock).not.toHaveProperty("notice");
    })
  );

  it.effect("keeps the notice of a failed logout until Ajustes has shown it", () =>
    Effect.gen(function* () {
      const { run, follow, network } = yield* openWith();

      network.answerNext(revocation, unavailable);
      yield* Effect.flip(run(logout));
      yield* follow("background");

      expect((yield* follow("active")).lock.notice).toBe("LogoutFailed");

      expect((yield* run(goTo("ajustes"))).lock.notice).toBe("LogoutFailed");

      yield* follow("background");

      expect((yield* follow("active")).lock).not.toHaveProperty("notice");
    })
  );

  it.effect("clears the notice of a failed logout with the next change of the setting", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openAjustes({ session: "Open", sensor: "cancel" });

      network.answerNext(revocation, unavailable);
      yield* Effect.flip(run(logout));

      expect((yield* run(protect(true))).lock).not.toHaveProperty("notice");
    })
  );

  it.effect("does nothing when logging out is tapped again while it waits", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openAjustes();
      const { asked, release } = yield* network.hold(revocation);
      const leaving = yield* Effect.forkChild(run(logout));

      yield* asked;

      const again = yield* run(logout);

      expect(again.lock.loggingOut).toBe(true);
      expect(again.session).toMatchObject({ user: { id: alice } });

      yield* release;

      const loggedOut = yield* Fiber.join(leaving);

      expect(network.sent(revocation)).toBe(1);
      expect(loggedOut.session).toStrictEqual(signedOut);
      expect(loggedOut.lock.loggingOut).toBe(false);
    })
  );

  it.effect("tells no ended session during a logout, whose late answer spares the next User", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage } = yield* openWith();
      const { asked, release } = yield* network.hold(revocation);
      const leaving = yield* Effect.forkChild(run(logout));

      yield* asked;
      sessions.clear();

      const ended = yield* run(refresh);

      expect(ended.session).toStrictEqual(signedOut);
      expect(ended.authentication).toStrictEqual(choosingLogin);

      yield* run(Login.make({ as: "bob" }));
      yield* release;
      yield* Fiber.join(leaving);

      const { session } = yield* run(lookAt);

      expect(session).toMatchObject({ user: { id: bob } });
      expect(Option.isSome(yield* storage.memory.read)).toBe(true);
      expect(sessions.size).toBe(1);
    })
  );

  it.effect("stays at the login with a notice when the User does not load after it", () =>
    Effect.gen(function* () {
      const { run, network, showsTabs } = yield* openWith({ session: "None" });

      network.answerAll(user, unavailable);

      const failed = yield* run(Continue.make({ provider: "apple", as: "alice" }));

      expect(failed.session).toStrictEqual(signedOut);
      expect(failed.lock.screen).toBe("App");
      expect(failed.authentication).toStrictEqual(
        ChoosingLogin.make({ intent: "login", notice: Unavailable.make({}) })
      );
      expect(yield* showsTabs).toBe(false);
    })
  );
});

describe("the offer and the setting", () => {
  it.effect("waits after a signup until the recovery code is saved", () =>
    Effect.gen(function* () {
      const { run } = yield* openWith({ session: "None" });

      yield* run(ChooseIntent.make({ intent: "signup" }));
      yield* run(AcceptConsent.make({ accepted: true }));

      const signedUp = yield* run(Continue.make({ provider: "apple", as: "alice" }));

      expect(signedUp.authentication).toStrictEqual(recoveryCodeShown);
      expect(signedUp.lock.screen).toBe("App");

      const saved = yield* run(RecoveryCodeSaved.make({}));

      expect(saved.lock.screen).toBe("Offer");
    })
  );

  it.effect("offers nothing without an enrolled sensor, and only the setting afterwards", () =>
    Effect.gen(function* () {
      const { run } = yield* openWith({ session: "None", sensor: "unenrolled" });
      const loggedIn = yield* run(logIn);

      expect(loggedIn.lock).toMatchObject({ screen: "App", protection: "Unavailable" });

      const enrolled = yield* run(SensorAnswers.make({ answer: "match" }));

      expect(enrolled.lock).toMatchObject({ screen: "App", protection: "Off" });
    })
  );

  it.effect("remembers Ahora no on the phone while the setting still works", () =>
    Effect.gen(function* () {
      const { run, reopen, answerWith } = yield* openWith({ session: "None", sensor: "mismatch" });
      const offered = yield* run(logIn);

      expect(offered.lock.screen).toBe("Offer");
      expect((yield* run(accept)).lock.notice).toBe("NotConfirmed");

      const declined = yield* run(decline);

      expect(declined.lock).toMatchObject({ screen: "App", protection: "Off" });
      expect(declined.lock).not.toHaveProperty("notice");

      yield* answerWith("match");

      const second = yield* reopen;

      yield* second.run(become("active"));
      yield* second.run(logout);

      const next = yield* second.run(Login.make({ as: "bob" }));

      expect(next.lock).toMatchObject({ screen: "App", protection: "Off" });
      expect((yield* second.run(protect(true))).lock.protection).toBe("On");

      yield* answerWith("cancel");

      const third = yield* reopen;

      expect((yield* third.run(become("active"))).lock.screen).toBe("Lock");
    })
  );

  it.effect("keeps the offer when its check is cancelled or fails", () =>
    Effect.gen(function* () {
      const app = yield* openWith({ session: "None", sensor: "cancel" });
      const { run, storage, prompts, answerWith } = app;

      yield* run(logIn);

      const cancelled = yield* run(accept);

      expect(cancelled.lock).toMatchObject({ screen: "Offer", protection: "Off" });
      expect(cancelled.lock).not.toHaveProperty("notice");

      const notConfirmed = { screen: "Offer", protection: "Off", notice: "NotConfirmed" };

      yield* answerWith("mismatch");

      expect((yield* run(accept)).lock).toMatchObject(notConfirmed);

      yield* answerWith("match");
      storage.refuse(true);

      expect((yield* run(accept)).lock).toMatchObject(notConfirmed);

      storage.refuse(false);

      const accepted = yield* run(accept);

      expect(accepted.lock).toMatchObject({ screen: "App", protection: "On" });
      expect(accepted.lock).not.toHaveProperty("notice");
      expect(prompts).toStrictEqual(Array.from({ length: 4 }, () => "ChangeSetting"));
    })
  );

  it.effect("needs the check to turn unlock off, and offers it again at the next login", () =>
    Effect.gen(function* () {
      const { run, reopen, prompts, answerWith } = yield* openAjustes();

      yield* answerWith("mismatch");

      const failed = yield* run(protect(false));

      expect(failed.lock).toMatchObject({ screen: "App", protection: "On" });
      expect(failed.lock).not.toHaveProperty("notice");
      expect(prompts).toStrictEqual(["Unlock", "ChangeSetting"]);

      yield* answerWith("match");

      expect((yield* run(protect(false))).lock.protection).toBe("Off");

      const again = yield* reopen;
      const reopened = yield* again.run(become("active"));

      expect(reopened.lock.screen).toBe("App");
      expect(reopened.session).toMatchObject({ user: { id: alice } });
      expect(prompts).toHaveLength(3);

      yield* again.run(logout);

      expect((yield* again.run(logIn)).lock.screen).toBe("Offer");
    })
  );
});
