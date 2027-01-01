import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { Continue, Login, Logout, State } from "@/commands/catalog";
import { AnswerOffer, type Presence, SetProtection, Unlock } from "@/features/app-lock/contract";
import { AcceptConsent, ChooseIntent, recoveryCodeShown } from "@/features/authentication/contract";
import { signedOut } from "@/session/contract";
import { become, goTo, openProtected } from "./moves";
import { noConnection } from "./network";
import type { Opening } from "./open-app";

const unlock = Unlock.make({});

const lookAt = State.make({});

const acceptOffer = AnswerOffer.make({ accepted: true });

const turnOn = SetProtection.make({ enabled: true });

const openAsking = Effect.fnUntraced(function* () {
  const app = yield* openProtected({ sensor: "wait" });
  const opening = yield* Effect.forkChild(app.run(become("active")));

  yield* app.prompted;

  return { ...app, opening };
});

const openOffer = Effect.fnUntraced(function* () {
  const app = yield* openProtected({ session: "None" });

  yield* app.run(become("active"));

  const { lock } = yield* app.run(Login.make({ as: "alice" }));

  expect(lock).toMatchObject({ screen: "Offer", protection: "Off" });
  yield* app.answerWith("wait");

  return app;
});

const openAjustes = Effect.fnUntraced(function* () {
  const app = yield* openProtected({ session: "Open", sensor: "wait" });

  yield* app.run(become("active"));
  yield* app.run(goTo("ajustes"));

  return app;
});

describe("the phone's prompt", () => {
  it.effect.each<"once" | "after two taps" | "after five minutes">([
    "once",
    "after two taps",
    "after five minutes",
  ])("opens Fidy only in front again when it is answered behind the prompt %s", (moment) =>
    Effect.gen(function* () {
      const { run, follow, clock, prompts, answerWith, opening } = yield* openAsking();

      if (moment === "after two taps") yield* Effect.forkChild(run(unlock));

      const behind = yield* follow("inactive");

      expect(behind.lock).toMatchObject({ screen: "Lock", covered: false, asking: true });

      if (moment === "after five minutes") yield* clock.pass("5 minutes");

      yield* answerWith("match");

      const passed = yield* Fiber.join(opening);

      expect(passed.lock).toMatchObject({ screen: "Opening", covered: false });

      const front = yield* run(become("active"));

      expect(front.lock).toMatchObject({ screen: "App", covered: false });
      expect(prompts).toStrictEqual(["Unlock"]);
    })
  );

  it.effect("opens Fidy only in front again when the offer is accepted behind it", () =>
    Effect.gen(function* () {
      const { run, follow, prompted, answerWith } = yield* openOffer();
      const accepting = yield* Effect.forkChild(run(acceptOffer));

      expect(yield* prompted).toBe("ChangeSetting");
      yield* follow("inactive");
      yield* answerWith("match");

      const passed = yield* Fiber.join(accepting);

      expect(passed.lock).toMatchObject({ screen: "Opening", covered: false });

      const front = yield* run(become("active"));

      expect(front.lock).toMatchObject({ screen: "App", protection: "On" });
    })
  );

  it.effect("leaves the button working when the phone dropped it in the background", () =>
    Effect.gen(function* () {
      const { run, follow, network, prompts, answerWith, opening } = yield* openAsking();

      yield* follow("background");

      const dropped = yield* Fiber.join(opening);

      expect(dropped.lock).toMatchObject({ screen: "Lock", asking: false });

      yield* answerWith("match");

      const late = yield* run(become("active"));

      expect(late.lock).toMatchObject({ screen: "Lock", asking: false });
      expect(network.requests()).toStrictEqual([]);
      expect(prompts).toHaveLength(1);

      const unlocked = yield* run(unlock);

      expect(unlocked.lock.screen).toBe("App");
      expect(prompts).toHaveLength(2);
    })
  );

  it.effect("is asked once when the setting is tapped again while the phone answers", () =>
    Effect.gen(function* () {
      const { run, prompts, prompted, answerWith } = yield* openAjustes();
      const turning = yield* Effect.forkChild(run(turnOn));

      yield* prompted;

      const again = yield* run(turnOn);

      expect(again.lock.protection).toBe("Off");
      expect(prompts).toStrictEqual(["ChangeSetting"]);

      yield* answerWith("match");

      expect((yield* Fiber.join(turning)).lock.protection).toBe("On");
      expect(prompts).toHaveLength(1);
    })
  );

  it.effect("is ignored after the User says Ahora no", () =>
    Effect.gen(function* () {
      const { run, prompted, answerWith } = yield* openOffer();
      const accepting = yield* Effect.forkChild(run(acceptOffer));

      yield* prompted;

      const declined = yield* run(AnswerOffer.make({ accepted: false }));

      expect(declined.lock).toMatchObject({ screen: "App", protection: "Off" });

      yield* answerWith("match");
      yield* Fiber.join(accepting);

      const { lock } = yield* run(lookAt);

      expect(lock).toMatchObject({ screen: "App", protection: "Off" });
    })
  );

  it.effect("is ignored after the User leaves Ajustes", () =>
    Effect.gen(function* () {
      const { run, prompted, answerWith } = yield* openAjustes();
      const turning = yield* Effect.forkChild(run(turnOn));

      yield* prompted;
      yield* run(goTo("inicio"));
      yield* answerWith("match");
      yield* Fiber.join(turning);

      expect((yield* run(lookAt)).lock.protection).toBe("Off");
    })
  );

  it.effect("ends quietly when it is answered after a logout", () =>
    Effect.gen(function* () {
      const { run, network, answerWith, opening } = yield* openAsking();

      yield* run(Logout.make({}));

      const before = network.requests();

      yield* answerWith("match");
      yield* Fiber.join(opening);

      const { session, lock } = yield* run(lookAt);

      expect(session).toStrictEqual(signedOut);
      expect(lock).toMatchObject({ screen: "App", asking: false, protection: "Off" });
      expect(lock).not.toHaveProperty("notice");
      expect(network.requests()).toStrictEqual(before);
    })
  );
});

describe("the cover", () => {
  it.effect.each<Opening["session"]>(["Open", "Protected"])(
    "hides Fidy whenever it is not in front (%s session)",
    (session) =>
      Effect.gen(function* () {
        const { run, follow } = yield* openProtected({ session });

        yield* run(become("active"));

        expect((yield* follow("inactive")).lock.covered).toBe(true);
        expect((yield* follow("background")).lock.covered).toBe(true);
        expect((yield* follow("inactive")).lock.covered).toBe(true);
        expect((yield* follow("active")).lock.covered).toBe(false);
      })
  );

  const openLogin = openProtected({ session: "None", sensor: "unenrolled" });

  const approval = "GET /providers/apple/approve";

  const continueWithApple = Continue.make({ provider: "apple", as: "alice" });

  it.effect("spares a login behind the provider's sheet until the User is signed in", () =>
    Effect.gen(function* () {
      const { run, until, follow, network } = yield* openLogin;
      const { asked, release } = yield* network.hold(approval);

      yield* Effect.forkChild(run(continueWithApple));
      yield* asked;

      expect((yield* follow("inactive")).lock.covered).toBe(false);
      expect((yield* follow("background")).lock.covered).toBe(true);
      expect((yield* follow("inactive")).lock.covered).toBe(false);

      yield* release;

      const loggedIn = yield* until(({ session }) => "user" in session);

      expect(loggedIn.lock.covered).toBe(true);
    })
  );

  it.effect("hides the recovery code that a signup shows behind the provider's sheet", () =>
    Effect.gen(function* () {
      const { run, observed, follow, network } = yield* openLogin;
      const { asked, release } = yield* network.hold(approval);
      const redemption = yield* network.hold("POST /app/pairings/redeem");

      yield* run(ChooseIntent.make({ intent: "signup" }));
      yield* run(AcceptConsent.make({ accepted: true }));
      yield* Effect.forkChild(run(continueWithApple));
      yield* asked;

      expect((yield* follow("inactive")).lock.covered).toBe(false);

      yield* release;
      yield* redemption.asked;

      const { authentication, lock } = yield* observed;

      expect(authentication).toStrictEqual(recoveryCodeShown);
      expect(lock.covered).toBe(true);
    })
  );

  it.effect("hides the login again once the provider's sheet has closed", () =>
    Effect.gen(function* () {
      const { run, follow, network } = yield* openLogin;
      const { asked, release } = yield* network.hold(approval, noConnection);
      const continuing = yield* Effect.forkChild(run(continueWithApple));

      yield* asked;
      yield* follow("inactive");
      yield* release;

      const closed = yield* Fiber.join(continuing);

      expect(closed.session).toStrictEqual(signedOut);

      yield* follow("active");

      expect((yield* follow("inactive")).lock.covered).toBe(true);
    })
  );

  it.effect("spares the lock behind the phone's prompt but not in the background", () =>
    Effect.gen(function* () {
      const { follow } = yield* openAsking();

      expect((yield* follow("inactive")).lock).toMatchObject({ screen: "Lock", covered: false });
      expect((yield* follow("background")).lock).toMatchObject({ screen: "Lock", covered: true });
    })
  );

  it.effect("spares the offer behind the phone's prompt but not in the background", () =>
    Effect.gen(function* () {
      const { run, follow, prompted } = yield* openOffer();

      yield* Effect.forkChild(run(acceptOffer));
      yield* prompted;

      expect((yield* follow("inactive")).lock).toMatchObject({ screen: "Offer", covered: false });
      expect((yield* follow("background")).lock).toMatchObject({ screen: "Offer", covered: true });
    })
  );

  it.effect.each<Presence>(["inactive", "background"])(
    "stays when a logout finishes while Fidy is %s",
    (presence) =>
      Effect.gen(function* () {
        const { run, follow, network } = yield* openProtected({ session: "Open" });
        const { asked, release } = yield* network.hold("POST /app/session/logout");

        yield* run(become("active"));

        const leaving = yield* Effect.forkChild(run(Logout.make({})));

        yield* asked;
        yield* follow(presence);
        yield* release;

        const loggedOut = yield* Fiber.join(leaving);

        expect(loggedOut.session).toStrictEqual(signedOut);
        expect(loggedOut.lock.covered).toBe(true);
      })
  );
});
