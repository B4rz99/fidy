import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Latch, Option, Redacted, Schema } from "effect";
import { type AppCommand, Continue, RecoveryCodeSaved, State } from "@/commands/catalog";
import {
  AcceptConsent,
  type AuthenticationNotice,
  Cancel,
  Cancelled,
  ChooseIntent,
  ChoosingLogin,
  ChoosingSignup,
  CopyRecoveryCode,
  DisclosureFailed,
  DisclosureReady,
  OpenPrivacyPolicy,
  type Provider,
  RecoveryCode,
  Refused,
  RetryDisclosure,
  Unavailable,
  Uncertain,
  Waiting,
  choosingLogin,
  recoveryCodeShown,
} from "@/features/authentication/contract";
import { AuthenticationModel } from "@/features/authentication/model";
import { signedOut } from "@/session/contract";
import { alice } from "./fixtures";
import {
  type Answer,
  answering,
  limitedFor,
  lostAnswer,
  noConnection,
  refusedPairing,
  unavailable,
  unreadable,
} from "./network";
import { type Opening, openApp } from "./open-app";

const redeem = "POST /app/pairings/redeem";

const disclosure = "GET /web/providers/disclosure";

const requestOf = (provider: Provider, step: "start" | "status" | "complete"): string =>
  `POST /app/providers/${provider}/${step}`;

const providers: ReadonlyArray<Provider> = ["google", "microsoft", "apple"];

const googleAndApple: ReadonlyArray<Provider> = ["google", "apple"];

const continueWith = (provider: Provider, as = "alice"): AppCommand =>
  Continue.make({ provider, as });

const chooseSignup = ChooseIntent.make({ intent: "signup" });

const accept = AcceptConsent.make({ accepted: true });

const loginWith = (notice: AuthenticationNotice): typeof ChoosingLogin.Type =>
  ChoosingLogin.make({ intent: "login", notice });

const signupReady = (accepted: boolean): ChoosingSignup =>
  ChoosingSignup.make({
    intent: "signup",
    disclosure: DisclosureReady.make({
      disclosure: {
        revision: "consent-1",
        text: "Fidy guarda tus movimientos.",
        policyUrl: "https://fidyapp.com/privacidad",
      },
      accepted,
    }),
  });

const refusedCompletion: Answer = answering(() =>
  Response.json({ status: "invalid" }, { status: 400 })
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const openLogin = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({ session: "None", longestWait: "14 seconds", ...opening });

  return {
    ...app,
    code: app.within(
      Effect.flatMap(AuthenticationModel, ({ recoveryCode }) =>
        Effect.map(recoveryCode, Option.map(Redacted.value))
      )
    ),
  };
});

const openSignup = Effect.fnUntraced(function* () {
  const app = yield* openLogin();

  yield* app.run(chooseSignup);
  yield* app.run(accept);

  return app;
});

const openSheet = Effect.gen(function* () {
  const opened = yield* Latch.make();
  const sheet = { isDismissed: false };

  const open = opened.open.pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        sheet.isDismissed = true;
      })
    )
  );

  return {
    sheet,
    opened: opened.await,
    continueWith: (provider: Provider): Effect.Effect<void, never, AuthenticationModel> =>
      Effect.flatMap(AuthenticationModel, (model) =>
        model.continueWith(provider, { sheet: { open: () => open }, apple: { signIn: () => open } })
      ),
  };
});

describe("signing up", () => {
  it.effect("goes nowhere until the Consent is accepted", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openLogin();
      const chosen = yield* run(chooseSignup);

      expect(chosen.authentication).toStrictEqual(signupReady(false));

      const continued = yield* run(continueWith("google"));

      expect(continued.authentication).toStrictEqual(signupReady(false));
      expect(continued.session).toStrictEqual(signedOut);
      expect(network.requests()).toStrictEqual([disclosure]);
    })
  );

  it.effect("loads the disclosure again after a failure, and only then opens its policy", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openLogin();

      network.answerNext(disclosure, unavailable);
      yield* run(chooseSignup);

      const failed = yield* run(OpenPrivacyPolicy.make({}));

      expect(failed.authentication).toStrictEqual(
        ChoosingSignup.make({ intent: "signup", disclosure: DisclosureFailed.make({}) })
      );
      expect(failed.openedPage).toStrictEqual(Option.none());

      const retried = yield* run(RetryDisclosure.make({}));

      expect(retried.authentication).toStrictEqual(signupReady(false));

      const { openedPage } = yield* run(OpenPrivacyPolicy.make({}));

      expect(openedPage).toStrictEqual(Option.some("https://fidyapp.com/privacidad"));
    })
  );

  it.effect.each(googleAndApple)(
    "asks for the Consent again, with the current disclosure, when %s refuses to start",
    (provider) =>
      Effect.gen(function* () {
        const { run, network } = yield* openSignup();

        network.answerNext(requestOf(provider, "start"), refusedCompletion);

        const { authentication } = yield* run(continueWith(provider));

        expect(authentication).toStrictEqual(
          ChoosingSignup.make({ ...signupReady(false), notice: Refused.make({}) })
        );
        expect(network.sent(disclosure)).toBe(2);
      })
  );

  it.effect("keeps the BackupRecoveryCode out of the state and forgets it once saved", () =>
    Effect.gen(function* () {
      const { run, code } = yield* openSignup();
      const signedUp = yield* run(continueWith("google"));
      const shown = Option.getOrThrow(yield* code);

      expect(signedUp.authentication).toStrictEqual(recoveryCodeShown);
      expect(shown).toBe("ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2");
      expect(encodeJson(signedUp)).not.toContain(shown);

      const copied = yield* run(CopyRecoveryCode.make({}));

      expect(copied.authentication).toStrictEqual(RecoveryCode.make({ copy: "Copied" }));

      const saved = yield* run(RecoveryCodeSaved.make({}));

      expect(yield* code).toStrictEqual(Option.none());
      expect(saved.authentication).toStrictEqual(choosingLogin);
      expect(saved.session).toMatchObject({ user: { id: alice } });
    })
  );

  it.effect("shows the BackupRecoveryCode that a User without one receives at login", () =>
    Effect.gen(function* () {
      const { run, code, network } = yield* openLogin();
      const disclosed = "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2";

      network.answerNext(
        requestOf("google", "complete"),
        answering(() => Response.json({ status: "disclosed", backupRecoveryCode: disclosed }))
      );

      const loggedIn = yield* run(continueWith("google"));

      expect(loggedIn.authentication).toStrictEqual(recoveryCodeShown);
      expect(yield* code).toStrictEqual(Option.some(disclosed));
    })
  );

  it.effect.each(googleAndApple)("may have happened when the answer of %s was lost", (provider) =>
    Effect.gen(function* () {
      const { run, network } = yield* openSignup();

      network.answerNext(requestOf(provider, "complete"), lostAnswer);

      const { session, authentication } = yield* run(continueWith(provider));

      expect(session).toStrictEqual(signedOut);
      expect(authentication).toStrictEqual(
        ChoosingSignup.make({ ...signupReady(true), notice: Uncertain.make({ provider }) })
      );
      expect(network.sent(redeem)).toBe(0);
    })
  );

  it.effect("keeps its BackupRecoveryCode when the WebSession cannot be read", () =>
    Effect.gen(function* () {
      const { run, network, code } = yield* openSignup();

      network.answerNext(redeem, unreadable);

      const { session, authentication } = yield* run(continueWith("google"));

      expect(session).toStrictEqual(signedOut);
      expect(authentication).toStrictEqual(recoveryCodeShown);
      expect(Option.isSome(yield* code)).toBe(true);
      expect(network.sent(redeem)).toBe(1);
    })
  );

  it.effect("leaves the state to the login that starts before its WebSession arrives", () =>
    Effect.gen(function* () {
      const { run, within, observed, network, code } = yield* openSignup();
      const { asked, release } = yield* network.hold(redeem);
      const signingUp = yield* Effect.forkChild(run(continueWith("google")));

      yield* asked;

      expect((yield* observed).authentication).toStrictEqual(recoveryCodeShown);
      expect(Option.isSome(yield* code)).toBe(true);

      yield* run(RecoveryCodeSaved.make({}));

      const next = yield* openSheet;

      yield* Effect.forkChild(within(next.continueWith("microsoft")));
      yield* next.opened;
      yield* release;
      yield* Fiber.join(signingUp);

      const { session, authentication } = yield* observed;

      expect(session).toStrictEqual(signedOut);
      expect(authentication).toStrictEqual(
        Waiting.make({ provider: "microsoft", intent: "login" })
      );
    })
  );
});

describe("logging in", () => {
  it.effect.each(providers)("tells why %s signed nobody in", (provider) =>
    Effect.gen(function* () {
      const { run, storage, sessions } = yield* openLogin();
      const unknown = yield* run(continueWith(provider, "carol"));
      const denied = yield* run(continueWith(provider, "deny"));
      const dismissed = yield* run(continueWith(provider, "dismiss"));

      expect(unknown.authentication).toStrictEqual(loginWith(Refused.make({})));
      expect(denied.authentication).toStrictEqual(loginWith(Refused.make({})));
      expect(dismissed.authentication).toStrictEqual(loginWith(Cancelled.make({})));
      expect(dismissed.session).toStrictEqual(signedOut);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
      expect(sessions.size).toBe(0);
    })
  );

  it.effect.each(googleAndApple)("waits for %s until the User cancels its sheet", (provider) =>
    Effect.gen(function* () {
      const { run, within, observed, storage } = yield* openLogin();
      const { sheet, opened, continueWith: continueThrough } = yield* openSheet;

      yield* Effect.forkChild(within(continueThrough(provider)));
      yield* opened;

      expect((yield* observed).authentication).toStrictEqual(
        Waiting.make({ provider, intent: "login" })
      );
      expect(sheet.isDismissed).toBe(false);

      const { session, authentication } = yield* run(Cancel.make({}));

      expect(sheet.isDismissed).toBe(true);
      expect(session).toStrictEqual(signedOut);
      expect(authentication).toStrictEqual(loginWith(Cancelled.make({})));
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("asks for the status again after the wait that each failure calls for", () =>
    Effect.gen(function* () {
      const { run, network, secondsOf } = yield* openLogin();
      const status = requestOf("google", "status");

      network.answerNext(status, limitedFor(7), unavailable, noConnection);

      const { session, authentication } = yield* run(continueWith("google"));

      expect(secondsOf(status)).toStrictEqual([0, 7, 12, 17]);
      expect(session).toMatchObject({ user: { id: alice } });
      expect(authentication).toStrictEqual(choosingLogin);
    })
  );

  it.effect("asks for the status until the pairing expires, without completing", () =>
    Effect.gen(function* () {
      const { run, network, secondsOf } = yield* openLogin({ pairingLifetime: "60 seconds" });
      const status = requestOf("microsoft", "status");

      network.answerAll(status, unavailable);

      const { session, authentication } = yield* run(continueWith("microsoft"));

      expect(secondsOf(status)).toStrictEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
      expect(session).toStrictEqual(signedOut);
      expect(authentication).toStrictEqual(loginWith(Uncertain.make({ provider: "microsoft" })));
      expect(network.sent(requestOf("microsoft", "complete"))).toBe(0);
    })
  );

  it.effect.each(googleAndApple)("completes with %s once its limit has passed", (provider) =>
    Effect.gen(function* () {
      const { run, network, secondsOf } = yield* openLogin();
      const completion = requestOf(provider, "complete");

      network.answerNext(completion, limitedFor(7));

      const { session } = yield* run(continueWith(provider));

      expect(secondsOf(completion)).toStrictEqual([0, 7]);
      expect(session).toMatchObject({ user: { id: alice } });
    })
  );

  it.effect.each(providers)("never repeats a completion with %s", (provider) =>
    Effect.gen(function* () {
      const { run, network } = yield* openLogin();
      const completion = requestOf(provider, "complete");

      network.answerNext(completion, refusedCompletion, lostAnswer);

      const refused = yield* run(continueWith(provider));

      expect(refused.authentication).toStrictEqual(loginWith(Refused.make({})));
      expect(network.sent(completion)).toBe(1);

      const lost = yield* run(continueWith(provider));

      expect(lost.authentication).toStrictEqual(loginWith(Uncertain.make({ provider })));
      expect(lost.session).toStrictEqual(signedOut);
      expect(network.sent(completion)).toBe(2);
    })
  );

  it.effect.each([
    { name: "a refusal", answer: refusedPairing, notice: Refused.make({}), polls: [0] },
    { name: "a lost answer", answer: lostAnswer, notice: Unavailable.make({}), polls: [0, 5] },
  ])("ends without a WebSession after $name", ({ answer, notice, polls }) =>
    Effect.gen(function* () {
      const { run, network, secondsOf, storage } = yield* openLogin();

      network.answerNext(redeem, answer);
      yield* run(continueWith("google"));

      const { session, authentication } = yield* run(State.make({}));

      expect(authentication).toStrictEqual(loginWith(notice));
      expect(secondsOf(redeem)).toStrictEqual(polls);
      expect(session).toStrictEqual(signedOut);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );
});
