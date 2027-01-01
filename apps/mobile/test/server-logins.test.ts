import { BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import {
  type Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
} from "effect";
import { Headers, HttpClient } from "effect/http";
import {
  type AppState,
  Continue,
  ContinueWithWhatsApp,
  EraseAccount,
  Login,
  Logout,
  RecoveryCodeSaved,
  RenewConsent,
} from "@/commands/catalog";
import { postToFixture } from "@/commands/login-approval.fixture";
import { OpenAccountWindow, TickAccount, WithdrawConsent } from "@/features/account/contract";
import {
  AcceptConsent,
  type AuthenticationNotice,
  Cancel,
  Cancelled,
  ChooseIntent,
  ChoosingLogin,
  CodeRefused,
  CopyRecoveryCode,
  type Provider,
  RecoveryCode,
  Refused,
  WhatsApp,
  choosingLogin,
  recoveryCodeShown,
} from "@/features/authentication/contract";
import { AuthenticationModel } from "@/features/authentication/model";
import { nativeHttpClient } from "@/runtime";
import { SessionFailure, SignedIn, SignedInUser, signedOut } from "@/session/contract";
import { userStatus } from "./local-app";
import { LocalServerProcess, localServer } from "./local-server";
import { goTo } from "./moves";
import { type Answer, lostAnswer } from "./network";
import { openServedApp } from "./open-app";

const redeem = "POST /app/pairings/redeem";

const revocation = "POST /app/session/logout";

const signedInAs = (id: string): typeof SignedIn.Type =>
  SignedIn.make({
    user: Schema.decodeSync(SignedInUser)({
      id,
      serviceMarket: "CO",
      locale: "es-CO",
      timeZone: "America/Bogota",
    }),
  });

const loginWith = (notice: AuthenticationNotice): typeof ChoosingLogin.Type =>
  ChoosingLogin.make({ intent: "login", notice });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const userOf = ({ session }: Pick<AppState, "session">): Option.Option<string> =>
  "user" in session ? Option.some(session.user.id) : Option.none();

const recordingIn =
  (revoked: Array<string>): Answer =>
  ({ request, answered }) => {
    const authorization = Headers.get(request.headers, "authorization");

    revoked.push(Option.getOrThrow(authorization).replace("Bearer ", ""));

    return answered;
  };

const openLogin = Effect.fnUntraced(function* (longestWait: Duration.Input = "14 seconds") {
  const server = yield* localServer;
  const app = yield* openServedApp(server, longestWait);

  const signUp = Effect.fnUntraced(function* (provider: Provider, as: string) {
    yield* app.run(ChooseIntent.make({ intent: "signup" }));
    yield* app.run(AcceptConsent.make({ accepted: true }));

    return yield* app.run(Continue.make({ provider, as }));
  });

  return {
    ...app,
    server,
    signUp,
    statusOf: (bearer: string): Effect.Effect<number> =>
      userStatus(server, bearer).pipe(
        Effect.provideService(HttpClient.HttpClient, app.client),
        Effect.orDie
      ),
    bearer: Effect.map(app.memory.read, (stored) =>
      Redacted.value(Option.getOrThrow(stored).bearer)
    ),
  };
});

it.layer(
  LocalServerProcess.layer.pipe(
    Layer.provideMerge(Layer.merge(BunServices.layer, nativeHttpClient))
  ),
  { excludeTestServices: true }
)("logging in to the real local server", (it) => {
  it.effect("signs in whoever approves, with a bearer that lasts until logout", () =>
    Effect.gen(function* () {
      const { run, server, bearer, statusOf } = yield* openLogin();
      const whatsApp = yield* run(ContinueWithWhatsApp.make({ as: "bob" }));

      expect(whatsApp.session).toStrictEqual(signedInAs(server.users.bob));
      expect(whatsApp.authentication).toStrictEqual(choosingLogin);

      yield* run(Logout.make({}));

      const byCode = yield* run(Login.make({ as: "alice" }));

      expect(byCode.session).toStrictEqual(signedInAs(server.users.alice));

      yield* run(Logout.make({}));

      const microsoft = yield* run(Continue.make({ provider: "microsoft", as: "alice" }));
      const held = yield* bearer;

      expect(microsoft.session).toStrictEqual(signedInAs(server.users.alice));
      expect(yield* statusOf(held)).toBe(200);

      const loggedOut = yield* run(Logout.make({}));

      expect(loggedOut.authentication).toStrictEqual(choosingLogin);
      expect(yield* statusOf(held)).toBe(401);
    })
  );

  it.effect("signs up a new User with a BackupRecoveryCode that is shown once", () =>
    Effect.gen(function* () {
      const { run, within, server, signUp } = yield* openLogin();
      const signedUp = yield* signUp("google", "new");

      const code = within(
        Effect.flatMap(AuthenticationModel, ({ recoveryCode }) =>
          Effect.map(recoveryCode, Option.map(Redacted.value))
        )
      );

      const shown = Option.getOrThrow(yield* code);

      expect(signedUp.authentication).toStrictEqual(recoveryCodeShown);
      expect(shown).toMatch(/^[A-HJ-NP-Z2-9]{5}(?:-[A-HJ-NP-Z2-9]{5}){4}$/u);
      expect(encodeJson(signedUp)).not.toContain(shown);

      const id = Option.getOrThrow(userOf(signedUp));

      expect(Object.values(server.users)).not.toContain(id);

      const copied = yield* run(CopyRecoveryCode.make({}));

      expect(copied.authentication).toStrictEqual(RecoveryCode.make({ copy: "Copied" }));

      const saved = yield* run(RecoveryCodeSaved.make({}));

      expect(yield* code).toStrictEqual(Option.none());
      expect(userOf(saved)).toStrictEqual(Option.some(id));
      expect(saved.authentication).toStrictEqual(choosingLogin);
    })
  );

  it.effect("reaches with Apple the User that signed up with it", () =>
    Effect.gen(function* () {
      const { run, signUp } = yield* openLogin();
      const signedUp = yield* signUp("apple", "carol");

      expect(signedUp.authentication).toStrictEqual(recoveryCodeShown);

      yield* run(RecoveryCodeSaved.make({}));
      yield* run(Logout.make({}));

      const loggedIn = yield* run(Continue.make({ provider: "apple", as: "carol" }));

      expect(Option.isSome(userOf(signedUp))).toBe(true);
      expect(userOf(loggedIn)).toStrictEqual(userOf(signedUp));
      expect(loggedIn.authentication).toStrictEqual(choosingLogin);
    })
  );

  it.effect.each<Provider>(["google", "apple"])(
    "signs nobody in with %s without a User, after a refusal or a dismissed sheet",
    (provider) =>
      Effect.gen(function* () {
        const { run, memory } = yield* openLogin();
        const unknown = yield* run(Continue.make({ provider, as: "carol" }));
        const denied = yield* run(Continue.make({ provider, as: "deny" }));
        const dismissed = yield* run(Continue.make({ provider, as: "dismiss" }));

        expect(unknown.authentication).toStrictEqual(loginWith(Refused.make({})));
        expect(denied.authentication).toStrictEqual(loginWith(Refused.make({})));
        expect(dismissed.authentication).toStrictEqual(loginWith(Cancelled.make({})));
        expect(dismissed.session).toStrictEqual(signedOut);
        expect(yield* memory.read).toStrictEqual(Option.none());
      })
  );

  it.effect("refuses the login when another number is tapped in WhatsApp", () =>
    Effect.gen(function* () {
      const { within, observed, client, server, memory } = yield* openLogin();

      const tapAnother = WhatsApp.of({
        open: (url) =>
          postToFixture({
            client,
            url: new URL("/approve", server.fixtures),
            body: { publicCode: url.slice(-"BCDF-GHJK".length), as: "alice", answer: "other" },
          }).pipe(Effect.orDie),
      });

      yield* within(
        Effect.flatMap(AuthenticationModel, (model) => model.continueWithWhatsApp(tapAnother))
      );

      const { session, authentication } = yield* observed;

      expect(authentication).toStrictEqual(loginWith(CodeRefused.make({})));
      expect(session).toStrictEqual(signedOut);
      expect(yield* memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("ends the WebSession of a login that is cancelled or cannot be stored", () =>
    Effect.gen(function* () {
      const app = yield* openLogin("2 seconds");
      const { run, network, storage, memory, bearer, statusOf } = app;
      const revoked: Array<string> = [];
      const user = yield* network.hold("GET /user");

      network.answerAll(revocation, recordingIn(revoked));
      yield* Effect.forkChild(run(ContinueWithWhatsApp.make({ as: "alice" })));
      yield* user.asked;

      const cancelledBearer = yield* bearer;

      expect(yield* statusOf(cancelledBearer)).toBe(200);

      const cancelled = yield* run(Cancel.make({}));

      expect(cancelled.session).toStrictEqual(signedOut);
      expect(cancelled.authentication).toStrictEqual(choosingLogin);
      expect(yield* memory.read).toStrictEqual(Option.none());

      const redemption = yield* network.holdAnswer(redeem);

      const loggingIn = yield* run(Login.make({ as: "alice" })).pipe(
        Effect.result,
        Effect.forkChild
      );

      yield* redemption.asked;
      storage.refuse(true);
      yield* redemption.release;

      expect(yield* Fiber.join(loggingIn)).toStrictEqual(
        Result.fail(SessionFailure.make({ reason: "Unavailable" }))
      );
      expect(yield* memory.read).toStrictEqual(Option.none());

      const [first = "", second = ""] = revoked;

      expect(first).toBe(cancelledBearer);
      expect(second).not.toBe("");
      expect(yield* statusOf(first)).toBe(401);
      expect(yield* statusOf(second)).toBe(401);
    })
  );

  it.effect("pauses a withdrawn User, opens again when they authorize, and deletes them", () =>
    Effect.gen(function* () {
      const { run, signUp, bearer, statusOf, memory, network } = yield* openLogin();
      const id = userOf(yield* signUp("apple", "carol"));

      yield* run(RecoveryCodeSaved.make({}));
      yield* run(goTo("privacidad"));
      yield* run(OpenAccountWindow.make({ window: Option.some("withdraw") }));

      const withdrawn = yield* run(WithdrawConsent.make({}));
      const old = yield* bearer;

      expect(Predicate.isTagged(withdrawn.session, "Paused")).toBe(true);
      expect(yield* statusOf(old)).toBe(401);

      yield* run(OpenAccountWindow.make({ window: Option.some("renew") }));
      yield* run(TickAccount.make({ ticked: true }));

      const renewed = yield* run(RenewConsent.make({ method: "apple", as: "carol" }));
      const fresh = yield* bearer;

      expect(userOf(renewed)).toStrictEqual(id);
      expect(fresh).not.toBe(old);
      expect(yield* statusOf(old)).toBe(401);
      expect(yield* statusOf(fresh)).toBe(200);

      yield* run(goTo("eliminar-cuenta"));
      yield* run(TickAccount.make({ ticked: true }));

      network.answerNext("POST /web/privacy/erasure", lostAnswer);

      const erased = yield* run(EraseAccount.make({ method: "apple", as: "carol" }));

      expect(erased.account.erased).toBe(true);
      expect(erased.session).toStrictEqual(signedOut);
      expect(yield* memory.read).toStrictEqual(Option.none());
      expect(yield* statusOf(fresh)).toBe(401);
    })
  );
});
