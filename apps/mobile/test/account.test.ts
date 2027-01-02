import { describe, expect, it } from "@effect/vitest";
import { SessionUser, User } from "@fidy/server/client";
import { DateTime, Duration, Effect, Fiber, Option, Predicate, Redacted, Schema } from "effect";
import { AppleSignIns } from "@/commands/apple-sign-in.fixture";
import {
  type AppState,
  Continue,
  ContinueWithWhatsApp,
  EraseAccount,
  Logout,
  RenewConsent,
  State,
} from "@/commands/catalog";
import { ProviderSheets } from "@/commands/provider-sheet.fixture";
import {
  AcknowledgeErasure,
  HideWithdrawalFailure,
  OpenAccountWindow,
  RetryWithdrawal,
  TickAccount,
  WithdrawConsent,
  WriteToFidy,
} from "@/features/account/contract";
import { AccountModel } from "@/features/account/model";
import { Unlock } from "@/features/app-lock/contract";
import { AppLockModel } from "@/features/app-lock/model";
import {
  Cancel,
  type LoginMethod,
  OpenPrivacyPolicy,
  ReopenWhatsApp,
  SessionEnded,
  choosingLogin,
  recoveryCodeShown,
} from "@/features/authentication/contract";
import { AuthenticationModel } from "@/features/authentication/model";
import { RefreshDashboard } from "@/features/dashboard/contract";
import { DashboardModel } from "@/features/dashboard/model";
import { EditDraft, RecordDraft } from "@/features/quick-record/contract";
import { LeaveCorrection } from "@/features/transactions/contract";
import { Inicio } from "@/navigation/routes";
import { UserUnavailable, signedOut } from "@/session/contract";
import { WebSessionOwner } from "@/session/owner";
import { alice, now, usualMovements } from "./fixtures";
import type { Observed } from "./local-app";
import { become, goTo, openProtected } from "./moves";
import {
  type Answer,
  answering,
  limited,
  lostAnswer,
  noConnection,
  normally,
  refusedAsInvalid,
  unavailable,
} from "./network";
import { type Opening, openApp } from "./open-app";
import { renewConsent, withdrawConsent } from "./served-consent";

const standing = "GET /web/consent";

const webUser = "GET /web/user";

const withdrawal = "POST /web/consent/withdraw";

const renewal = "POST /web/consent/renew";

const erasure = "POST /web/privacy/erasure";

const revocation = "POST /app/session/logout";

const recordings = "POST /transactions";

const consentRequests = [standing, "GET /web/consent/authorization", webUser];

const unauthorized: Answer = answering(() => new Response(null, { status: 401 }));

const refresh = RefreshDashboard.make({});

const lookAt = State.make({});

const tick = TickAccount.make({ ticked: true });

const openWindow = (
  window: "authorization" | "withdraw" | "renew"
): typeof OpenAccountWindow.Type => OpenAccountWindow.make({ window: Option.some(window) });

const erase = (as: string, method: LoginMethod = "google"): typeof EraseAccount.Type =>
  EraseAccount.make({ method, as });

const renew = (as: string, method: LoginMethod = "google"): typeof RenewConsent.Type =>
  RenewConsent.make({ method, as });

const withGoogle = Effect.fnUntraced(function* (as: string) {
  const sheet = (yield* ProviderSheets).as(as);
  const apple = (yield* AppleSignIns).as(as);

  return { method: "google", surfaces: { sheet, apple } } as const;
});

const readSession = WebSessionOwner.pipe(
  Effect.service,
  Effect.flatMap(({ state }) => state)
);

const renewAsScreen = Effect.fnUntraced(function* (as: string) {
  const login = yield* withGoogle(as);

  yield* AccountModel.use((account) => account.renew(login));
});

const eraseAsScreen = Effect.fnUntraced(function* (as: string) {
  const login = yield* withGoogle(as);

  yield* AccountModel.use((account) => account.erase(login));
});

const loginAsScreen = Effect.fnUntraced(function* (as: string) {
  const { surfaces } = yield* withGoogle(as);

  yield* AuthenticationModel.use((authentication) =>
    authentication.continueWith("google", surfaces)
  );
});

const paused = { withdrawnAt: now };

const showsFeed = ({ feed }: Pick<AppState, "feed">): boolean => Predicate.isTagged(feed, "Ready");

const signedInAsAlice = { user: { id: alice } };

const reasonIn = ({ account }: Pick<Observed, "account">): Option.Option<string> =>
  Option.map(account.failure, ({ reason }) => reason);

const stepIn = ({ account }: Pick<Observed, "account">): Option.Option<string> =>
  Option.map(account.login, ({ step }) => step._tag);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const decodeLogins = Schema.decodeSync(SessionUser.fields.logins);

const withNumber = decodeLogins({
  providers: [{ provider: "apple", contactEmail: "alice@icloud.com" }],
  whatsapp: { phoneNumber: "+573005550142" },
});

const everyLogin = decodeLogins({
  providers: [
    { provider: "google", contactEmail: "alice@gmail.com" },
    { provider: "microsoft", contactEmail: "alice@outlook.com" },
    { provider: "apple", contactEmail: "alice@icloud.com" },
  ],
  whatsapp: { phoneNumber: "+573005550142" },
});

const openAccount = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openApp({
    transactions: usualMovements,
    longestWait: "14 seconds",
    ...opening,
  });

  yield* app.run(lookAt);

  const { consent } = app.accounts.alice;

  return {
    ...app,
    withdrawOnWeb: (): void => withdrawConsent({ consent, at: now.epochMilliseconds }),
    renewOnWeb: (): void => renewConsent(consent),
    bearer: Effect.map(app.storage.memory.read, (stored) =>
      Redacted.value(Option.getOrThrow(stored).bearer)
    ),
  };
});

const openPaused = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openAccount(opening);

  app.withdrawOnWeb();

  const shown = yield* app.run(refresh);

  expect(shown.session).toMatchObject(paused);

  return { ...app, shown };
});

const openRenewal = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openPaused(opening);

  yield* app.run(openWindow("renew"));
  yield* app.run(tick);

  return app;
});

const openErasure = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openAccount(opening);

  app.accounts.alice.consent.logins = everyLogin;
  yield* app.run(goTo("eliminar-cuenta"));
  yield* app.run(tick);

  return app;
});

const openPrivacy = Effect.fnUntraced(function* (opening: Partial<Opening> = {}) {
  const app = yield* openAccount(opening);
  const opened = yield* app.run(goTo("privacidad"));

  return { ...app, opened };
});

describe("a Consent withdrawn on the web", () => {
  it.effect("pauses Fidy instead of logging out, and keeps nothing of the User's money", () =>
    Effect.gen(function* () {
      const { run, storage, withdrawOnWeb } = yield* openAccount();
      const before = yield* run(lookAt);
      const kept = yield* storage.memory.read;

      withdrawOnWeb();

      const shown = yield* run(refresh);

      expect(showsFeed(before)).toBe(true);
      expect(shown.session).toMatchObject({
        ...paused,
        erasesAt: DateTime.addDuration(now, "30 days"),
      });
      expect(showsFeed(shown)).toBe(false);
      expect(shown.authentication).toStrictEqual(choosingLogin);
      expect(shown.lock.screen).toBe("App");
      expect(yield* storage.memory.read).toStrictEqual(kept);
      expect(shown.accountView.paused).toStrictEqual(
        Option.some({
          withdrawn:
            "Retiraste tu autorización el 18 de marzo de 2026. Fidy no registra ni responde nada hasta que vuelvas a autorizar.",
          erases: "Si no vuelves a autorizar antes del 17 de abril, eliminamos tu cuenta.",
        })
      );
    })
  );

  it.effect("counts from a later withdrawal found while paused, and can be renewed", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openPaused();
      const { consent } = accounts.alice;
      const later = DateTime.addDuration(now, "2 days");

      renewConsent(consent);
      withdrawConsent({ consent, at: later.epochMilliseconds });

      expect((yield* run(refresh)).session).toMatchObject({
        withdrawnAt: later,
        erasesAt: DateTime.addDuration(later, "30 days"),
      });

      yield* run(openWindow("renew"));
      yield* run(tick);

      expect((yield* run(renew("alice"))).session).toMatchObject(signedInAsAlice);
    })
  );

  it.effect("sends no ordinary request while paused", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPaused();
      const before = network.requests().length;

      yield* Effect.forEach(
        ["inicio", "movimientos", "registrar", "presupuestos", "asistente", "ajustes"] as const,
        (route) => Effect.andThen(run(goTo(route)), run(refresh))
      );
      yield* run(goTo("recurrentes"));
      yield* run(goTo("por-revisar"));
      yield* run(EditDraft.make({ changes: { amount: "5000" } }));
      yield* run(RecordDraft.make({}));
      yield* run(become("background"));
      yield* run(become("active"));

      const sent = network.requests().slice(before);

      expect(sent.length).toBeGreaterThan(0);
      expect(sent.filter((request) => !consentRequests.includes(request))).toStrictEqual([]);
    })
  );

  it.effect("does not repeat a request that was waiting to be sent again", () =>
    Effect.gen(function* () {
      const { within, network, clock, withdrawOnWeb } = yield* openAccount({ waits: "Held" });

      network.answerNext("GET /categories", limited);

      const reading = yield* Effect.forkChild(within(DashboardModel.use(({ reload }) => reload)));

      yield* clock.nextWait.pipe(Effect.repeat({ until: Duration.equals(Duration.seconds(1)) }));
      withdrawOnWeb();

      expect(yield* within(readSession)).toMatchObject(paused);

      const before = network.sent("GET /categories");

      yield* clock.pass("1 second");
      yield* Fiber.join(reading);

      expect(network.sent("GET /categories")).toBe(before);
    })
  );

  it.effect.each([
    { name: "trying again", move: AccountModel.use((model) => model.refresh) },
    { name: "reading the state", move: readSession },
    {
      name: "returning to Fidy",
      move: AppLockModel.use(({ changePresence }) =>
        Effect.andThen(changePresence("background"), changePresence("active"))
      ),
    },
  ])("opens again after a renewal on the web, by $name", ({ move }) =>
    Effect.gen(function* () {
      const { run, within, observed, renewOnWeb, storage } = yield* openPaused();
      const kept = yield* storage.memory.read;

      renewOnWeb();
      yield* within(move);

      expect((yield* observed).session).toMatchObject(signedInAsAlice);
      expect(showsFeed(yield* run(refresh))).toBe(true);
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );

  it.effect("pauses when Fidy opens, and opens again without the login", () =>
    Effect.gen(function* () {
      const { withdrawOnWeb, renewOnWeb, reopen } = yield* openAccount();

      withdrawOnWeb();

      const reopened = yield* reopen;

      expect((yield* reopened.run(become("active"))).session).toMatchObject(paused);

      renewOnWeb();

      expect((yield* (yield* reopen).run(become("active"))).session).toMatchObject(signedInAsAlice);
    })
  );

  it.effect.each([
    Continue.make({ provider: "google", as: "alice" }),
    ContinueWithWhatsApp.make({ as: "alice" }),
  ])("is what the User finds after logging in: %j", (command) =>
    Effect.gen(function* () {
      const { run, sessions, bearer, withdrawOnWeb } = yield* openAccount({
        session: "None",
        sensor: "match",
      });

      withdrawOnWeb();

      const shown = yield* run(command);

      expect(shown.session).toMatchObject(paused);
      expect(shown.lock.screen).toBe("App");
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);

      yield* run(openWindow("renew"));
      yield* run(tick);

      expect((yield* run(renew("alice"))).lock.screen).toBe("Offer");
    })
  );
});

describe("a WebSession that the server refuses", () => {
  it.effect("is decided once for everything that was refused together", () =>
    Effect.gen(function* () {
      const { within, network, sessions, observed, storage } = yield* openAccount();
      const { asked, release } = yield* network.hold(standing);

      sessions.clear();

      const reloads = yield* within(
        DashboardModel.use(({ reload }) => Effect.all([reload, reload], { concurrency: 2 }))
      ).pipe(Effect.forkChild);

      yield* asked;
      yield* release;
      yield* Fiber.join(reloads);

      const { session, authentication } = yield* observed;

      expect(network.sent(standing)).toBe(1);
      expect(session).toStrictEqual(signedOut);
      expect(authentication).toMatchObject({ notice: SessionEnded.make({}) });
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("ends nothing until the server says why", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage } = yield* openAccount();
      const kept = yield* storage.memory.read;

      sessions.clear();
      network.answerAll(standing, noConnection);

      const shown = yield* run(refresh);

      expect(shown.session).toMatchObject(signedInAsAlice);
      expect(shown.authentication).toStrictEqual(choosingLogin);
      expect(yield* storage.memory.read).toStrictEqual(kept);

      network.answerNormally();

      expect((yield* run(refresh)).session).toStrictEqual(signedOut);
    })
  );
});

describe("Fidy opened without a connection", () => {
  it.effect.each(["ajustes", "tu-cuenta", "privacidad", "eliminar-cuenta"] as const)(
    "says that %s could not be read, and reads it on refresh",
    (route) =>
      Effect.gen(function* () {
        const { run, network } = yield* openApp();

        network.answerAll("GET /user", noConnection);

        const part = route === "privacidad" ? "consent" : "user";
        const offline = yield* run(goTo(route));

        expect(offline.session).toStrictEqual(UserUnavailable.make({}));
        expect(offline.account[part].loading).toBe("Failed");

        network.answerNormally();

        const read = yield* run(refresh);

        expect(read.account[part].loading).toBe("Ready");
      })
  );
});

describe("the lock of a paused Fidy", () => {
  it.effect("asks for the User before it reads or shows anything", () =>
    Effect.gen(function* () {
      const app = yield* openProtected({ sensor: "cancel" });

      app.accounts.alice.consent.withdrawnAt = Option.some(now.epochMilliseconds);

      const locked = yield* app.run(become("active"));

      expect(locked.lock.screen).toBe("Lock");
      expect(locked.session).toStrictEqual(signedOut);
      expect(app.network.requests()).toStrictEqual([]);

      yield* app.answerWith("match");

      const unlocked = yield* app.run(Unlock.make({}));

      expect(unlocked.lock.screen).toBe("App");
      expect(unlocked.session).toMatchObject(paused);
      expect(yield* app.showsTabs).toBe(false);

      yield* app.answerWith("cancel");
      yield* app.leaveFor("6 minutes");

      const before = app.network.requests().length;
      const returned = yield* app.run(become("active"));

      expect(returned.lock).toMatchObject({ screen: "Lock", protection: "On" });
      expect(app.network.requests()).toHaveLength(before);
    })
  );
});

describe("a WebSession refused while the phone is locked", () => {
  it.effect("waits for the User before asking the server why", () =>
    Effect.gen(function* () {
      const app = yield* openProtected();
      const { run, within, follow, network, accounts, clock, storage } = app;

      yield* run(become("active"));

      const kept = yield* storage.memory.read;
      const { asked, release } = yield* network.hold("GET /categories");
      const reading = yield* Effect.forkChild(within(DashboardModel.use(({ reload }) => reload)));

      yield* asked;
      yield* follow("background");
      clock.shiftWall("6 minutes");
      accounts.alice.consent.withdrawnAt = Option.some(now.epochMilliseconds);
      yield* release;
      yield* Fiber.join(reading);

      expect(network.sent(standing)).toBe(0);
      expect(yield* storage.memory.read).toStrictEqual(kept);
      expect((yield* run(become("active"))).session).toMatchObject(paused);
    })
  );
});

describe("Tu cuenta", () => {
  it.effect("lists every login the User has, with what the User knows of each", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openAccount();

      accounts.alice.consent.logins = {
        providers: [
          { provider: "google", contactEmail: "alice@gmail.com" },
          { provider: "microsoft", contactEmail: null },
          { provider: "apple", contactEmail: null },
        ],
        whatsapp: { phoneNumber: null },
      };

      const { account, accountView } = yield* run(goTo("tu-cuenta"));

      expect(account.user.loading).toBe("Ready");
      expect(accountView.createdOn).toStrictEqual(Option.some("31 de diciembre de 2025"));
      expect(accountView).toMatchObject({
        entersWith: "Google, Microsoft, Apple y WhatsApp",
        proof: "Para saber que eres tú, te pedimos entrar otra vez. Elige cómo.",
        trial: Option.some({ isOver: true, text: "Terminó el 7 de enero" }),
      });
      expect(
        accountView.logins.map(({ contactName, contact }) => ({ contactName, contact }))
      ).toStrictEqual([
        { contactName: "Correo", contact: Option.some("alice@gmail.com") },
        { contactName: "Correo", contact: Option.none() },
        { contactName: "Correo", contact: Option.none() },
        { contactName: "WhatsApp", contact: Option.none() },
      ]);
      expect(accountView.logins[0]).toMatchObject({
        enter: {
          Erase: "Entrar con Google y eliminar",
          Renew: "Entrar con Google y autorizar",
        },
      });
    })
  );

  it.effect("leaves a number from another country as the server wrote it", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openAccount();

      accounts.alice.consent.logins = decodeLogins({
        providers: [],
        whatsapp: { phoneNumber: "+34600111222" },
      });

      const { accountView } = yield* run(goTo("tu-cuenta"));

      expect(accountView.logins).toMatchObject([{ contact: Option.some("+34600111222") }]);
    })
  );

  it.effect("shows Apple on a phone that cannot use it, without asking to enter with it", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openAccount({ signsInWithApple: false });

      accounts.alice.consent.logins = withNumber;

      const { accountView } = yield* run(goTo("tu-cuenta"));

      expect(accountView.logins).toMatchObject([
        { method: "apple", contact: Option.some("alice@icloud.com"), usable: false },
        { method: "whatsapp", contact: Option.some("+57 300 555 0142"), usable: true },
      ]);
      expect(accountView.entersWith).toBe("Apple y WhatsApp");
      expect(accountView.proof).toBe(
        "Para saber que eres tú, te pedimos entrar otra vez con WhatsApp."
      );
    })
  );

  it.effect("counts the trial in Bogotá days for a User in another time zone", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openApp();
      const { user } = accounts.alice;

      accounts.alice.user = {
        ...user,
        timeZone: User.fields.timeZone.make("Asia/Tokyo"),
        trialPeriod: {
          startedAt: DateTime.makeUnsafe("2026-03-11T20:00:00.000Z"),
          endsAt: DateTime.makeUnsafe("2026-03-18T20:00:00.000Z"),
        },
      };

      const { session, accountView } = yield* run(goTo("tu-cuenta"));

      expect(session).toMatchObject({ user: { timeZone: "Asia/Tokyo" } });
      expect(accountView.trial).toStrictEqual(
        Option.some({ isOver: false, text: "Hasta el 18 de marzo" })
      );
    })
  );

  it.effect("sends nothing for a login that this phone cannot use", () =>
    Effect.gen(function* () {
      const { run, accounts, network } = yield* openAccount({ signsInWithApple: false });

      accounts.alice.consent.logins = withNumber;
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);
      yield* run(erase("alice", "apple"));

      expect(network.sent("POST /app/pairings")).toBe(0);
    })
  );

  it.effect("says where to go when no login works on this phone", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openAccount({ signsInWithApple: false });

      accounts.alice.consent.logins = { ...withNumber, whatsapp: null };

      const { accountView } = yield* run(goTo("eliminar-cuenta"));

      expect(accountView.logins).toMatchObject([{ method: "apple", usable: false }]);
      expect(accountView.proof).toBe(
        "Entras con Apple y este teléfono no lo permite. Hazlo desde la web de Fidy o desde un iPhone."
      );
    })
  );

  it.effect.each([...consentRequests])("ends the session when %s is refused as ended", (request) =>
    Effect.gen(function* () {
      const { run, network } = yield* openAccount();

      network.answerAll(request, unauthorized);
      network.answerAll(standing, unauthorized);

      expect((yield* run(goTo("ajustes"))).session).toStrictEqual(signedOut);
    })
  );

  it.effect("says that it did not load, and loads on retry", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openAccount();

      network.answerAll(webUser, noConnection);

      const failed = yield* run(goTo("ajustes"));

      expect(failed.account.user).toStrictEqual({ loading: "Failed", value: Option.none() });
      expect(failed.session).toMatchObject(signedInAsAlice);

      network.answerNormally();

      expect((yield* run(refresh)).account.user.loading).toBe("Ready");
    })
  );

  it.effect("shows a login added on the web when the User comes back to Ajustes", () =>
    Effect.gen(function* () {
      const { run, observed, network, accounts } = yield* openAccount();
      const before = yield* run(goTo("ajustes"));

      accounts.alice.consent.logins = withNumber;
      yield* run(goTo("inicio"));
      network.answerAll(webUser, noConnection);

      const offline = yield* run(goTo("tu-cuenta"));

      expect(offline.account.user).toStrictEqual({ ...before.account.user, loading: "Failed" });

      network.answerNormally();

      const { asked, release } = yield* network.hold(webUser);
      const retrying = yield* Effect.forkChild(run(refresh));

      yield* asked;

      expect((yield* observed).account.user.loading).toBe("Retrying");

      yield* release;
      yield* Fiber.join(retrying);

      expect((yield* run(goTo("ajustes"))).accountView.entersWith).toBe("Apple y WhatsApp");
    })
  );
});

describe("Privacidad", () => {
  it.effect("shows what the User accepted, opens the policy and the mail", () =>
    Effect.gen(function* () {
      const { run, opened } = yield* openPrivacy();
      const read = yield* run(openWindow("authorization"));

      expect(opened.accountView.acceptedOn).toStrictEqual(
        Option.some("La diste el 31 de diciembre de 2025")
      );
      expect(
        Option.flatMap(read.account.consent.value, ({ authorization }) => authorization)
      ).toMatchObject(Option.some({ disclosure: { text: "Autorizo a Fidy a tratar mis datos." } }));
      expect((yield* run(OpenPrivacyPolicy.make({}))).openedPage).toStrictEqual(
        Option.some("https://fidyapp.com/politica")
      );
      expect((yield* run(WriteToFidy.make({}))).openedPage).toStrictEqual(
        Option.some("mailto:obarboza@fidyapp.com")
      );
    })
  );

  it.effect("pauses Fidy when it finds the Consent withdrawn on the web", () =>
    Effect.gen(function* () {
      const { within, observed, withdrawOnWeb } = yield* openPrivacy();

      withdrawOnWeb();
      yield* within(AccountModel.use(({ followRoute }) => followRoute));

      expect((yield* observed).session).toMatchObject(paused);
    })
  );

  it.effect("withdraws only from its confirmation, and keeps the WebSession", () =>
    Effect.gen(function* () {
      const { run, network, storage } = yield* openPrivacy();
      const kept = yield* storage.memory.read;

      yield* run(WithdrawConsent.make({}));

      expect(network.sent(withdrawal)).toBe(0);

      yield* run(openWindow("withdraw"));

      const shown = yield* run(WithdrawConsent.make({}));

      expect(shown.session).toMatchObject(paused);
      expect(shown.account).toMatchObject({ window: Option.none(), withdrawal: "Idle" });
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );

  it.effect("says that it is being withdrawn, also on retry", () =>
    Effect.gen(function* () {
      const { run, observed, network } = yield* openPrivacy();

      yield* run(openWindow("withdraw"));

      const first = yield* network.hold(withdrawal, unavailable);
      const withdrawing = yield* Effect.forkChild(run(WithdrawConsent.make({})));

      yield* first.asked;

      const during = yield* observed;

      yield* first.release;
      yield* Fiber.join(withdrawing);

      const second = yield* network.hold(withdrawal);
      const retrying = yield* Effect.forkChild(run(RetryWithdrawal.make({})));

      yield* second.asked;

      const again = yield* observed;

      yield* second.release;
      yield* Fiber.join(retrying);

      expect([during, again].map(({ accountView }) => accountView.progress)).toStrictEqual([
        Option.some("Retirando tu autorización…"),
        Option.some("Retirando tu autorización…"),
      ]);
    })
  );

  it.effect("keeps the account from being erased while it is being withdrawn", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPrivacy();

      yield* run(openWindow("withdraw"));

      const { asked, release } = yield* network.hold(withdrawal, unavailable);
      const withdrawing = yield* Effect.forkChild(run(WithdrawConsent.make({})));

      yield* asked;
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);
      yield* run(erase("alice"));

      const during = network.sent("POST /app/pairings");

      yield* release;
      yield* Fiber.join(withdrawing);
      yield* run(tick);
      yield* run(erase("alice"));

      expect(during).toBe(0);
      expect(network.sent(erasure)).toBe(1);
    })
  );

  it.effect("finds out what happened when the answer to a withdrawal is lost", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPrivacy();

      network.answerNext(withdrawal, lostAnswer);
      yield* run(openWindow("withdraw"));

      const shown = yield* run(WithdrawConsent.make({}));

      expect(shown.session).toMatchObject(paused);
      expect(network.sent(withdrawal)).toBe(1);
    })
  );

  it.effect("says that the withdrawal failed, and withdraws on retry", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPrivacy();

      network.answerNext(withdrawal, unavailable, unavailable);
      yield* run(openWindow("withdraw"));

      const failed = yield* run(WithdrawConsent.make({}));

      expect(failed.session).toMatchObject(signedInAsAlice);
      expect(failed.account.withdrawal).toBe("Failed");
      expect((yield* run(goTo("ajustes"))).account.withdrawal).toBe("Failed");
      yield* run(goTo("privacidad"));
      expect((yield* run(HideWithdrawalFailure.make({}))).account.withdrawal).toBe("Idle");

      yield* run(openWindow("withdraw"));
      yield* run(WithdrawConsent.make({}));

      expect((yield* run(RetryWithdrawal.make({}))).session).toMatchObject(paused);
    })
  );

  it.effect("withdraws the latest decision on retry", () =>
    Effect.gen(function* () {
      const { run, network, withdrawOnWeb, renewOnWeb } = yield* openPrivacy();

      network.answerNext(withdrawal, unavailable);
      yield* run(openWindow("withdraw"));
      yield* run(WithdrawConsent.make({}));
      withdrawOnWeb();
      renewOnWeb();

      expect((yield* run(RetryWithdrawal.make({}))).session).toMatchObject(paused);
    })
  );

  it.effect("does not say whether it was withdrawn while nobody answers", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPrivacy();

      network.answerNext(withdrawal, noConnection);
      network.answerAll(standing, noConnection);
      yield* run(openWindow("withdraw"));

      const shown = yield* run(WithdrawConsent.make({}));

      expect(shown.account.withdrawal).toBe("Unknown");
      expect(shown.accountView.withdrawalFailure).toStrictEqual(
        Option.some({ tone: "warning", title: "No sabemos si se retiró tu autorización" })
      );
      expect(shown.session).toMatchObject(signedInAsAlice);

      expect((yield* run(goTo("ajustes"))).account.withdrawal).toBe("Unknown");

      network.answerNormally();

      expect((yield* run(goTo("privacidad"))).account.withdrawal).toBe("Failed");
    })
  );
});

describe("a withdrawal answered during a logout", () => {
  it.effect.each([
    { logout: "fails", answer: noConnection, told: "Unknown", session: "SignedIn", left: 1 },
    { logout: "ends the session", answer: normally, told: "Idle", session: "SignedOut", left: 0 },
  ])("claims nothing false when the logout $logout", ({ answer, told, session, left }) =>
    Effect.gen(function* () {
      const { run, observed, network, sessions } = yield* openPrivacy();

      yield* run(openWindow("withdraw"));

      const held = yield* network.holdAnswer(withdrawal);
      const withdrawing = yield* Effect.forkChild(run(WithdrawConsent.make({})));

      yield* held.asked;

      const revoked = yield* network.hold(revocation, answer);
      const leaving = yield* run(Logout.make({})).pipe(Effect.exit, Effect.forkChild);

      yield* revoked.asked;
      yield* held.release;
      yield* Fiber.join(withdrawing);
      yield* revoked.release;
      yield* Fiber.join(leaving);

      const shown = yield* observed;

      expect(shown.account.withdrawal).toBe(told);
      expect(shown.session._tag).toBe(session);
      expect(sessions.size).toBe(left);
    })
  );
});

describe("erasing the account", () => {
  it.effect("needs the checkbox, which leaving the screen clears", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();

      yield* run(goTo("tu-cuenta"));

      const back = yield* run(goTo("eliminar-cuenta"));

      yield* run(erase("alice"));

      expect(back.account.ticked).toBe(false);
      expect(network.sent("POST /app/pairings")).toBe(0);
    })
  );

  it.effect.each<LoginMethod>(["google", "microsoft", "apple", "whatsapp"])(
    "leaves nothing stored and says so until the User acknowledges it, with %s",
    (method) =>
      Effect.gen(function* () {
        const { run, storage, sessions, reopen } = yield* openErasure();
        const erased = yield* run(erase("alice", method));

        expect(erased.session).toStrictEqual(signedOut);
        expect(erased.account.erased).toBe(true);
        expect(erased.authentication).toStrictEqual(choosingLogin);
        expect(showsFeed(erased)).toBe(false);
        expect(yield* storage.memory.read).toStrictEqual(Option.none());
        expect(sessions.size).toBe(0);

        const acknowledged = yield* run(AcknowledgeErasure.make({}));

        expect(acknowledged.account.erased).toBe(false);
        expect(acknowledged.route).toStrictEqual(Inicio.make({}));
        expect((yield* (yield* reopen).run(lookAt)).session).toStrictEqual(signedOut);
      })
  );

  it.effect("works from a paused Fidy", () =>
    Effect.gen(function* () {
      const { run, storage } = yield* openPaused();

      yield* run(tick);

      expect((yield* run(erase("alice"))).account.erased).toBe(true);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("changes nothing for another User's account", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, bearer } = yield* openErasure();
      const kept = yield* storage.memory.read;
      const shown = yield* run(erase("bob"));

      expect(reasonIn(shown)).toStrictEqual(Option.some("OtherUser"));
      expect(shown.accountView.failure).toStrictEqual(
        Option.some({
          tone: "error",
          title: "Esa no es tu cuenta de Fidy",
          body: "Entra con la misma cuenta: alice@gmail.com.",
        })
      );
      expect(shown.session).toMatchObject(signedInAsAlice);
      expect(network.sent(erasure)).toBe(0);
      expect(network.sent(revocation)).toBe(1);
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);
      expect(yield* storage.memory.read).toStrictEqual(kept);
      expect(reasonIn(yield* run(goTo("tu-cuenta")))).toStrictEqual(Option.none());
    })
  );

  it.effect("asks again when its answer is lost, and says that it was done", () =>
    Effect.gen(function* () {
      const { run, network, storage } = yield* openErasure();

      network.answerNext(erasure, lostAnswer);

      const shown = yield* run(erase("alice"));

      expect(shown.account.erased).toBe(true);
      expect(network.sent(erasure)).toBe(2);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("claims nothing when the WebSessions ended before the server took it", () =>
    Effect.gen(function* () {
      const { run, network, sessions } = yield* openErasure();
      const { asked, release } = yield* network.hold(erasure, noConnection);

      network.answerAll("GET /user", noConnection);

      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;
      sessions.clear();
      yield* release;

      const shown = yield* Fiber.join(erasing);

      expect(shown.account.erased).toBe(false);
      expect(reasonIn(shown)).toStrictEqual(Option.some("Unknown"));
    })
  );

  it.effect.each([
    { refusal: "an invalid request", answer: refusedAsInvalid },
    { refusal: "a limit", answer: limited },
  ])("does not repeat an erasure that the server refused with $refusal", ({ answer }) =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();

      network.answerNext(erasure, answer);

      const shown = yield* run(erase("alice"));

      expect(reasonIn(shown)).toStrictEqual(Option.some("Failed"));
      expect(network.sent(erasure)).toBe(1);
    })
  );

  it.effect("still claims nothing when the User retries without a connection", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();

      network.answerAll(erasure, lostAnswer);
      network.answerAll(standing, noConnection);
      yield* run(erase("alice"));
      network.disconnect();
      yield* run(goTo("tu-cuenta"));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      expect(reasonIn(yield* run(erase("alice")))).toStrictEqual(Option.some("Unknown"));
    })
  );

  it.effect("says that the account is the same once the server confirms it", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();

      network.answerAll(erasure, noConnection);
      network.answerAll(standing, noConnection);

      expect(reasonIn(yield* run(erase("alice")))).toStrictEqual(Option.some("Unknown"));

      network.answerNormally();

      expect(reasonIn(yield* run(erase("deny")))).toStrictEqual(Option.some("ApprovalRefused"));

      network.disconnect();

      expect(reasonIn(yield* run(erase("alice")))).toStrictEqual(Option.some("Unavailable"));
    })
  );

  it.effect.each([
    { visits: ["tu-cuenta", "ajustes"], inAjustes: Option.none() },
    { visits: ["tu-cuenta", "privacidad"], inAjustes: Option.none() },
    { visits: ["tu-cuenta", "ajustes", "inicio"], inAjustes: Option.some("Failed") },
  ] as const)(
    "tells its failure once to a User who went back through $visits",
    ({ visits, inAjustes }) =>
      Effect.gen(function* () {
        const { run, within, observed, network } = yield* openErasure();
        const { asked, release } = yield* network.hold(erasure, unavailable);

        network.answerNext(erasure, unavailable);

        const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

        yield* asked;

        const passed = yield* Effect.forEach(visits, (visit) => run(goTo(visit)));

        yield* release;
        yield* Fiber.join(erasing);

        const ended = yield* observed;

        yield* run(goTo("movimientos"));

        const ajustes = yield* run(goTo("ajustes"));

        expect(passed[0].accountView.progress).toStrictEqual(Option.some("Eliminando tu cuenta…"));
        expect(reasonIn(ended)).toStrictEqual(Option.some("Failed"));
        expect(reasonIn(ajustes)).toStrictEqual(inAjustes);
        expect(reasonIn(yield* run(goTo("tu-cuenta")))).toStrictEqual(Option.none());
      })
  );

  it.effect.each([
    { end: "fails", answer: unavailable, erased: false, reason: Option.some("Failed") },
    { end: "is done", answer: normally, erased: true, reason: Option.none() },
  ])("is not lost in a pause that arrives while it is sent, when it $end", (expected) =>
    Effect.gen(function* () {
      const { run, within, observed, network, withdrawOnWeb } = yield* openErasure();
      const { asked, release } = yield* network.hold(erasure, expected.answer);

      network.answerNext(erasure, expected.answer);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      withdrawOnWeb();
      yield* within(readSession);

      const during = yield* run(openWindow("renew"));

      yield* release;
      yield* Fiber.join(erasing);

      const ended = yield* observed;

      expect(during.session).toMatchObject(paused);
      expect(during.account.window).toStrictEqual(Option.none());
      expect(during.accountView.progress).toStrictEqual(Option.some("Eliminando tu cuenta…"));
      expect(ended.account.erased).toBe(expected.erased);
      expect(reasonIn(ended)).toStrictEqual(expected.reason);
      expect(reasonIn(yield* run(goTo("eliminar-cuenta")))).toStrictEqual(Option.none());
    })
  );

  it.effect("tells its failure after a renewal on the web ends the pause", () =>
    Effect.gen(function* () {
      const { run, within, observed, network, renewOnWeb } = yield* openPaused();

      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked, release } = yield* network.hold(erasure, unavailable);

      network.answerNext(erasure, unavailable);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      renewOnWeb();
      yield* within(readSession);
      yield* release;
      yield* Fiber.join(erasing);

      const ended = yield* observed;

      expect(ended.session).toMatchObject(signedInAsAlice);
      expect(reasonIn(ended)).toStrictEqual(Option.some("Failed"));
    })
  );

  it.effect("keeps a withdrawal from being sent at the same time", () =>
    Effect.gen(function* () {
      const { run, within, network } = yield* openPrivacy();

      network.answerNext(withdrawal, unavailable);
      yield* run(openWindow("withdraw"));
      yield* run(WithdrawConsent.make({}));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked, release } = yield* network.hold(erasure, unavailable);

      network.answerNext(erasure, unavailable);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      yield* run(RetryWithdrawal.make({}));
      yield* run(goTo("privacidad"));
      yield* run(openWindow("withdraw"));
      yield* run(WithdrawConsent.make({}));

      expect(network.sent(withdrawal)).toBe(1);

      yield* release;
      yield* Fiber.join(erasing);
      yield* run(RetryWithdrawal.make({}));

      expect(network.sent(withdrawal)).toBe(2);
    })
  );

  it.effect("gives way, while it waits for the login, to a withdrawal tried again", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPrivacy();

      network.answerNext(withdrawal, unavailable);
      yield* run(openWindow("withdraw"));
      yield* run(WithdrawConsent.make({}));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked } = yield* network.hold("GET /app/providers/google/authorize");
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;

      expect((yield* run(RetryWithdrawal.make({}))).session).toMatchObject(paused);

      yield* Fiber.join(erasing);

      expect(network.sent(erasure)).toBe(0);
    })
  );

  it.effect("tells its failure after the window that hid it", () =>
    Effect.gen(function* () {
      const { run, within, network } = yield* openErasure();
      const { asked, release } = yield* network.hold(erasure, unavailable);

      network.answerNext(erasure, unavailable);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      yield* run(goTo("privacidad"));
      yield* run(openWindow("authorization"));
      yield* release;
      yield* Fiber.join(erasing);

      const closed = yield* run(OpenAccountWindow.make({ window: Option.none() }));

      expect(reasonIn(closed)).toStrictEqual(Option.some("Failed"));
      expect(reasonIn(yield* run(goTo("ajustes")))).toStrictEqual(Option.none());
    })
  );

  it.effect("does not tell again, after the lock, a failure read after a short absence", () =>
    Effect.gen(function* () {
      const { run, follow, within, network, clock } = yield* openProtected({
        longestWait: "14 seconds",
      });

      yield* run(become("active"));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked, release } = yield* network.hold(erasure, unavailable);

      network.answerNext(erasure, unavailable);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      yield* follow("background");
      yield* release;
      yield* Fiber.join(erasing);
      yield* clock.pass("1 minute");

      const returned = yield* follow("active");

      yield* follow("background");
      yield* clock.pass("6 minutes");
      yield* follow("active");

      expect(reasonIn(returned)).toStrictEqual(Option.some("Failed"));
      expect(reasonIn(yield* run(goTo("ajustes")))).toStrictEqual(Option.none());
    })
  );

  it.effect("tells its failure after a lock that the User had not passed", () =>
    Effect.gen(function* () {
      const { run, follow, within, network, clock, answerWith } = yield* openProtected({
        longestWait: "14 seconds",
      });

      yield* run(become("active"));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked, release } = yield* network.hold(erasure, unavailable);

      network.answerNext(erasure, unavailable);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      yield* follow("background");
      clock.shiftWall("6 minutes");
      yield* answerWith("cancel");
      yield* follow("active");
      yield* release;
      yield* Fiber.join(erasing);
      yield* answerWith("match");
      yield* run(Unlock.make({}));

      expect(reasonIn(yield* run(goTo("ajustes")))).toStrictEqual(Option.some("Failed"));
    })
  );

  it.effect("tells its failure after the lock that hid it", () =>
    Effect.gen(function* () {
      const { run, follow, within, network, clock } = yield* openProtected({
        longestWait: "14 seconds",
      });

      yield* run(become("active"));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked, release } = yield* network.hold(erasure, unavailable);

      network.answerNext(erasure, unavailable);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      yield* follow("background");
      yield* release;
      yield* Fiber.join(erasing);
      yield* clock.pass("6 minutes");
      yield* follow("active");

      expect(reasonIn(yield* run(goTo("ajustes")))).toStrictEqual(Option.some("Failed"));
    })
  );

  it.effect("does not tell again, after the lock, a failure that the User already saw", () =>
    Effect.gen(function* () {
      const { run, follow, clock } = yield* openProtected({ longestWait: "14 seconds" });

      yield* run(become("active"));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      expect(reasonIn(yield* run(erase("deny")))).toStrictEqual(Option.some("ApprovalRefused"));

      yield* follow("background");
      yield* clock.pass("6 minutes");
      yield* follow("active");

      expect(reasonIn(yield* run(goTo("ajustes")))).toStrictEqual(Option.none());
    })
  );

  it.effect("says that the account is another when nobody in Fidy has it", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();

      expect(reasonIn(yield* run(erase("carol")))).toStrictEqual(Option.some("OtherUser"));
      expect(network.sent(erasure)).toBe(0);
    })
  );

  it.effect("keeps the pause from authorizing while it is sent", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPaused();

      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked, release } = yield* network.hold(erasure);
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;

      expect((yield* run(openWindow("renew"))).account.window).toStrictEqual(Option.none());

      yield* release;

      expect((yield* Fiber.join(erasing)).account.erased).toBe(true);
    })
  );

  it.effect("is forgotten when the User goes back to the pause", () =>
    Effect.gen(function* () {
      const { run } = yield* openPaused();

      yield* run(goTo("eliminar-cuenta"));

      expect((yield* run(tick)).account.ticked).toBe(true);
      expect((yield* run(LeaveCorrection.make({}))).account.ticked).toBe(false);
    })
  );

  it.effect("leaves alone the User who logged in before its answer arrived", () =>
    Effect.gen(function* () {
      const { run, network, bearer } = yield* openErasure();
      const { asked, release } = yield* network.holdAnswer(erasure);
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;
      yield* run(Logout.make({}));
      yield* run(Continue.make({ provider: "google", as: "bob" }));

      const before = yield* bearer;

      yield* release;

      const shown = yield* Fiber.join(erasing);

      expect(Predicate.isTagged(shown.session, "SignedIn")).toBe(true);
      expect(shown.account.erased).toBe(false);
      expect(yield* bearer).toBe(before);
    })
  );

  it.effect("tells the next User nothing, and keeps no screen waiting for its answer", () =>
    Effect.gen(function* () {
      const { run, within, observed, network } = yield* openErasure();
      const { asked, release } = yield* network.hold(erasure, unavailable);

      network.answerNext(erasure, unavailable);

      const erasing = yield* Effect.forkChild(within(eraseAsScreen("alice")));

      yield* asked;
      yield* run(Logout.make({}));
      yield* run(Continue.make({ provider: "google", as: "bob" }));

      const during = yield* run(goTo("ajustes"));

      yield* release;
      yield* Fiber.join(erasing);

      const ended = yield* observed;

      expect(during.account.user.loading).toBe("Ready");
      expect([during, ended].map(stepIn)).toStrictEqual([Option.none(), Option.none()]);
      expect([during, ended].map(reasonIn)).toStrictEqual([Option.none(), Option.none()]);
    })
  );

  it.effect("leaves the next User no doubt about an erasure they did not ask for", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();

      network.answerAll(erasure, noConnection);
      network.answerAll(standing, noConnection);

      expect(reasonIn(yield* run(erase("alice")))).toStrictEqual(Option.some("Unknown"));

      network.answerNormally();
      yield* run(Logout.make({}));
      yield* run(Continue.make({ provider: "google", as: "bob" }));

      expect(reasonIn(yield* run(goTo("eliminar-cuenta")))).toStrictEqual(Option.none());

      yield* run(tick);
      network.disconnect();

      expect(reasonIn(yield* run(erase("bob")))).toStrictEqual(Option.some("Unavailable"));
    })
  );

  it.effect("is not told to the User whose login was under way", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();
      const { asked, release } = yield* network.holdAnswer(erasure);
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;
      yield* run(Logout.make({}));

      const pairing = yield* network.hold("POST /app/pairings");
      const login = Continue.make({ provider: "google", as: "bob" });
      const entering = yield* Effect.forkChild(run(login));

      yield* pairing.asked;
      yield* release;
      yield* Fiber.join(erasing);
      yield* pairing.release;

      const entered = yield* Fiber.join(entering);

      expect(Predicate.isTagged(entered.session, "SignedIn")).toBe(true);
      expect(entered.account.erased).toBe(false);
      expect((yield* run(Logout.make({}))).account.erased).toBe(false);
    })
  );

  it.effect("says that the account is the same when the server did not take it", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, bearer } = yield* openErasure();
      const kept = yield* storage.memory.read;

      network.answerNext(erasure, unavailable, unavailable);

      const shown = yield* run(erase("alice"));

      expect(reasonIn(shown)).toStrictEqual(Option.some("Failed"));
      expect(shown.accountView.failure).toStrictEqual(
        Option.some({
          tone: "error",
          title: "No pudimos eliminar tu cuenta",
          body: "Revisa tu conexión e inténtalo de nuevo. Tu cuenta sigue igual.",
        })
      );
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);
      expect(yield* storage.memory.read).toStrictEqual(kept);
      expect((yield* run(erase("alice"))).account.erased).toBe(true);
    })
  );

  it.effect("claims nothing while nobody says whether it was taken", () =>
    Effect.gen(function* () {
      const { run, network, storage } = yield* openErasure();
      const kept = yield* storage.memory.read;

      network.answerAll(erasure, lostAnswer);
      network.answerAll(standing, noConnection);

      const shown = yield* run(erase("alice"));

      expect(reasonIn(shown)).toStrictEqual(Option.some("Unknown"));
      expect(shown.account.erased).toBe(false);
      expect(shown.accountView.failure).toStrictEqual(
        Option.some({
          tone: "warning",
          title: "No sabemos si tu cuenta se eliminó",
          body: "Revisa tu conexión e inténtalo de nuevo.",
        })
      );
      expect(yield* storage.memory.read).toStrictEqual(kept);

      network.answerNormally();
      network.answerAll("GET /user", noConnection);

      const retried = yield* run(erase("deny"));

      expect(retried.session).toStrictEqual(signedOut);
      expect(retried.authentication).toMatchObject({ notice: SessionEnded.make({}) });
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );
});

describe("the login of a sensitive action", () => {
  it.effect("ends its WebSession when it is cancelled before the action", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, bearer } = yield* openErasure();
      const kept = yield* storage.memory.read;
      const { asked } = yield* network.hold(webUser);
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;

      expect(sessions.size).toBe(2);

      const shown = yield* run(Cancel.make({}));

      yield* Fiber.join(erasing);

      expect(stepIn(shown)).toStrictEqual(Option.none());
      expect(reasonIn(shown)).toStrictEqual(Option.none());
      expect(shown.session).toMatchObject(signedInAsAlice);
      expect(network.sent(erasure)).toBe(0);
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );

  it.effect("ends with the session that asked for it", () =>
    Effect.gen(function* () {
      const { run, within, network, sessions } = yield* openErasure();
      const { asked } = yield* network.hold("GET /app/providers/google/authorize");
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;
      sessions.clear();
      yield* within(DashboardModel.use(({ reload }) => reload));

      expect((yield* Fiber.join(erasing)).session).toStrictEqual(signedOut);
      expect(network.sent("POST /app/pairings/redeem")).toBe(0);
    })
  );

  it.effect("finds out that the WebSession ended when the provider refuses the login", () =>
    Effect.gen(function* () {
      const { within, observed, sessions } = yield* openErasure();

      sessions.clear();
      yield* within(eraseAsScreen("deny"));

      expect((yield* observed).session).toStrictEqual(signedOut);
    })
  );

  it.effect("leaves another User's first BackupRecoveryCode for their own login", () =>
    Effect.gen(function* () {
      const { run, accounts } = yield* openErasure();

      accounts.bob.hasRecoveryCode = false;

      expect(reasonIn(yield* run(erase("bob")))).toStrictEqual(Option.some("OtherUser"));

      yield* run(Logout.make({}));

      const entered = yield* run(Continue.make({ provider: "google", as: "bob" }));

      expect(entered.authentication).toStrictEqual(recoveryCodeShown);
    })
  );

  it.effect("ends when the server no longer knows the stored WebSession", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, bearer } = yield* openErasure();
      const stored = yield* bearer;

      network.answerAll("GET /user", noConnection);

      const { asked, release } = yield* network.hold(webUser);
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;
      sessions.delete(stored);
      yield* release;

      const shown = yield* Fiber.join(erasing);

      expect(shown.session).toStrictEqual(signedOut);
      expect(shown.authentication).toMatchObject({ notice: SessionEnded.make({}) });
      expect(network.sent(erasure)).toBe(0);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("sends nothing while the phone is locked", () =>
    Effect.gen(function* () {
      const { run, follow, network, clock } = yield* openProtected({ waits: "Skipped" });

      yield* run(become("active"));
      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const { asked, release } = yield* network.hold("GET /app/providers/google/authorize");
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;
      yield* follow("background");
      clock.shiftWall("6 minutes");
      yield* release;
      yield* Fiber.join(erasing);

      expect(network.sent("POST /app/pairings/redeem")).toBeGreaterThan(0);
      expect(network.sent(erasure)).toBe(0);
    })
  );

  it.effect("is forgotten when the User unlocks Fidy after an absence", () =>
    Effect.gen(function* () {
      const { run, follow, clock } = yield* openProtected();

      yield* run(become("active"));
      yield* run(goTo("eliminar-cuenta"));

      expect((yield* run(tick)).account.ticked).toBe(true);

      yield* follow("background");
      yield* clock.pass("6 minutes");

      expect((yield* follow("active")).account.ticked).toBe(false);
    })
  );

  it.effect("cannot be cancelled once the action was sent", () =>
    Effect.gen(function* () {
      const { run, network, storage } = yield* openErasure();
      const { asked, release } = yield* network.hold(erasure);
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;

      const cancelled = yield* run(Cancel.make({}));

      expect(stepIn(cancelled)).toStrictEqual(Option.some("Sending"));
      expect(cancelled.accountView.progress).toStrictEqual(Option.some("Eliminando tu cuenta…"));

      yield* run(erase("alice"));

      expect(network.sent("POST /app/pairings")).toBe(1);

      yield* release;

      expect((yield* Fiber.join(erasing)).account.erased).toBe(true);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );

  it.effect("tells the erasure even when another request first finds the WebSession ended", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();
      const { asked, release } = yield* network.holdAnswer(erasure);
      const erasing = yield* Effect.forkChild(run(erase("alice")));

      yield* asked;

      expect((yield* run(refresh)).session).toStrictEqual(signedOut);

      yield* release;

      const erased = yield* Fiber.join(erasing);

      expect(erased.account.erased).toBe(true);
      expect(erased.authentication).toStrictEqual(choosingLogin);
    })
  );

  it.effect("shows the WhatsApp number and code, and ends on leaving the screen", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure({ waits: "Held" });
      const waiting = yield* run(erase("dismiss", "whatsapp"));

      expect(waiting.account.login).toMatchObject(
        Option.some({
          action: "Erase",
          step: {
            publicCode: "BCDF-GHJK",
            confirmationNumber: 42,
            expiresAt: DateTime.addDuration(now, "10 minutes"),
          },
        })
      );
      expect(waiting.accountView.codeValidity).toStrictEqual(Option.some("10:00"));
      expect((yield* run(ReopenWhatsApp.make({}))).openedPage).toStrictEqual(waiting.openedPage);

      const left = yield* run(goTo("tu-cuenta"));

      expect(stepIn(left)).toStrictEqual(Option.none());
      expect(left.account.ticked).toBe(false);
      expect(network.sent(erasure)).toBe(0);
    })
  );

  it.effect(
    "stays visible behind the provider's sheet, like the login, and is covered after it",
    () =>
      Effect.gen(function* () {
        const { run, observed, network } = yield* openErasure();
        const { asked, release } = yield* network.hold("GET /app/providers/google/authorize");
        const erasing = yield* Effect.forkChild(run(erase("bob")));

        yield* asked;
        yield* run(become("inactive"));

        expect((yield* observed).lock.covered).toBe(false);

        yield* release;
        yield* Fiber.join(erasing);

        expect((yield* observed).lock.covered).toBe(true);
      })
  );

  it.effect("says nothing when the User closes the sheet, and why when it is refused", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openErasure();
      const dismissed = yield* run(erase("dismiss"));
      const refused = yield* run(erase("deny"));

      expect(reasonIn(dismissed)).toStrictEqual(Option.none());
      expect(reasonIn(refused)).toStrictEqual(Option.some("ApprovalRefused"));
      expect(refused.accountView.failure).toStrictEqual(
        Option.some({
          tone: "error",
          title: "No pudimos confirmar que eres tú",
          body: "Inténtalo de nuevo. Tu cuenta sigue igual.",
        })
      );
      expect(network.sent(erasure)).toBe(0);
    })
  );

  it.effect("keeps both bearers out of everything the app shows", () =>
    Effect.gen(function* () {
      const { run, observed, network, sessions } = yield* openErasure();
      const { asked, release } = yield* network.hold(webUser);
      const erasing = yield* Effect.forkChild(run(erase("bob")));

      yield* asked;

      const secrets = [...sessions.keys()];
      const during = encodeJson(yield* observed);

      yield* release;

      const after = encodeJson(yield* Fiber.join(erasing));

      expect(secrets).toHaveLength(2);
      expect(secrets.filter((secret) => `${during}${after}`.includes(secret))).toStrictEqual([]);
    })
  );
});

const openUnsent = Effect.fnUntraced(function* () {
  const app = yield* openAccount({ session: "Protected", sensor: "match" });

  yield* app.run(become("active"));

  const sending = yield* app.network.hold(recordings);

  yield* app.run(EditDraft.make({ changes: { amount: "7000" } }));
  yield* app.run(RecordDraft.make({}));
  yield* sending.asked;
  app.withdrawOnWeb();
  yield* sending.release;
  yield* app.until(({ session }) => Predicate.isTagged(session, "Paused"));
  yield* app.run(openWindow("renew"));
  yield* app.run(tick);

  return app;
});

describe("authorizing again", () => {
  it.effect("changes only the bearer, and sends what was waiting", () =>
    Effect.gen(function* () {
      const { run, until, observed, network, sessions, storage, bearer, accounts } =
        yield* openUnsent();

      expect((yield* observed).quickRecord.pending).toStrictEqual([]);

      const before = Option.getOrThrow(yield* storage.memory.read);
      const saved = accounts.alice.ledger.transactions.length;
      const sending = yield* network.hold(recordings);
      const renewing = yield* Effect.forkChild(run(renew("alice")));

      yield* sending.asked;

      const after = Option.getOrThrow(yield* storage.memory.read);

      expect(before.outbox).toHaveLength(1);
      expect(after).toMatchObject({ isProtected: true, outbox: before.outbox });
      expect(Redacted.value(after.bearer)).not.toBe(Redacted.value(before.bearer));

      yield* sending.release;

      expect((yield* Fiber.join(renewing)).session).toMatchObject(signedInAsAlice);

      yield* until(({ quickRecord }) => quickRecord.pending.length === 0);

      expect(accounts.alice.ledger.transactions).toHaveLength(saved + 1);
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);
    })
  );

  it.effect("keeps its window open while it is sent, and says there that it failed", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openRenewal();
      const { asked, release } = yield* network.hold(renewal, unavailable);
      const renewing = yield* Effect.forkChild(run(renew("alice")));

      yield* asked;
      yield* run(OpenAccountWindow.make({ window: Option.none() }));
      yield* release;

      const shown = yield* Fiber.join(renewing);

      expect(shown.account.window).toStrictEqual(Option.some("renew"));
      expect(reasonIn(shown)).toStrictEqual(Option.some("Failed"));
    })
  );

  it.effect("opens Fidy without its User when only the User does not load", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openRenewal();

      network.answerAll("GET /user", noConnection);

      expect((yield* run(renew("alice"))).session).toStrictEqual(UserUnavailable.make({}));
    })
  );

  it.effect("loads again for a User who logged out while it was loading", () =>
    Effect.gen(function* () {
      const { within, until, network, withdrawOnWeb } = yield* openAccount();

      withdrawOnWeb();

      const { asked, release } = yield* network.holdAnswer("GET /web/consent/authorization");

      yield* within(DashboardModel.use(({ reload }) => reload));
      yield* asked;
      yield* within(AppLockModel.use(({ logout }) => Effect.orDie(logout)));
      yield* release;
      yield* within(loginAsScreen("alice"));

      const shown = yield* until(({ account }) => account.consent.loading === "Ready");

      expect(shown.session).toMatchObject(paused);
      expect(shown.accountView.logins).toHaveLength(1);
    })
  );

  it.effect("does not say that it was not saved when its new session ended", () =>
    Effect.gen(function* () {
      const { within, observed, network } = yield* openRenewal();

      network.answerNext(renewal, lostAnswer);
      network.answerAll(standing, unauthorized);
      yield* within(renewAsScreen("alice"));

      expect(reasonIn(yield* observed)).toStrictEqual(Option.some("Unknown"));
    })
  );

  it.effect("does not say that Fidy is still in pause while nobody answers", () =>
    Effect.gen(function* () {
      const { run, within, observed, network } = yield* openRenewal();

      network.answerAll(renewal, lostAnswer);
      network.answerAll(standing, noConnection);

      expect(reasonIn(yield* run(renew("alice")))).toStrictEqual(Option.some("Unknown"));

      network.disconnect();

      expect(reasonIn(yield* run(renew("alice")))).toStrictEqual(Option.some("Unknown"));

      network.answerNormally();
      yield* within(renewAsScreen("deny"));

      expect((yield* observed).session).toMatchObject(signedInAsAlice);
    })
  );

  it.effect.each([renewal, "GET /user"])(
    "opens Fidy when a logout asked for before the answer to %s fails",
    (request) =>
      Effect.gen(function* () {
        const { run, observed, network } = yield* openRenewal();
        const held = yield* network.holdAnswer(request);
        const renewing = yield* Effect.forkChild(run(renew("alice")));

        yield* held.asked;

        const revoked = yield* network.hold(revocation, noConnection);
        const leaving = yield* run(Logout.make({})).pipe(Effect.exit, Effect.forkChild);

        yield* revoked.asked;
        yield* held.release;
        yield* Fiber.join(renewing);
        yield* revoked.release;
        yield* Fiber.join(leaving);

        expect((yield* observed).session).toMatchObject(signedInAsAlice);
      })
  );

  it.effect.each(["before", "after"] as const)(
    "forgets its failure when a renewal on the web opens Fidy %s it arrives",
    (moment) =>
      Effect.gen(function* () {
        const { run, within, until, network, renewOnWeb, withdrawOnWeb } = yield* openRenewal();
        const { asked, release } = yield* network.hold(renewal, noConnection);

        const open = Effect.andThen(Effect.sync(renewOnWeb), within(readSession));

        const renewing = yield* Effect.forkChild(within(renewAsScreen("alice")));

        yield* asked;

        const ending = Effect.gen(function* () {
          network.answerAll(standing, noConnection);
          yield* release;
          yield* Fiber.join(renewing);
          network.answerNormally();
        });

        yield* Effect.all(moment === "before" ? [open, ending] : [ending, open]);

        const opened = yield* until(({ account }) => Option.isNone(account.failure));

        withdrawOnWeb();

        const again = yield* run(refresh);

        expect(opened.session).toMatchObject(signedInAsAlice);
        expect([opened, again].map(reasonIn)).toStrictEqual([Option.none(), Option.none()]);

        yield* run(openWindow("renew"));
        yield* run(tick);
        network.disconnect();

        expect(reasonIn(yield* run(renew("alice")))).toStrictEqual(Option.some("Unavailable"));
      })
  );

  it.effect("forgets its failure when Fidy opens without its User", () =>
    Effect.gen(function* () {
      const { run, within, until, network, renewOnWeb } = yield* openRenewal();

      network.answerNext(renewal, unavailable);

      expect(reasonIn(yield* run(renew("alice")))).toStrictEqual(Option.some("Failed"));

      renewOnWeb();
      network.answerAll("GET /user", noConnection);
      yield* within(readSession);

      const opened = yield* until(({ account }) => Option.isNone(account.failure));

      expect(opened.session).toStrictEqual(UserUnavailable.make({}));
    })
  );

  it.effect("keeps no screen waiting for its answer once a renewal on the web opens Fidy", () =>
    Effect.gen(function* () {
      const { run, within, network, renewOnWeb } = yield* openRenewal();
      const { asked, release } = yield* network.holdAnswer(renewal);
      const renewing = yield* Effect.forkChild(within(renewAsScreen("alice")));

      yield* asked;
      renewOnWeb();
      yield* within(readSession);

      const during = yield* run(goTo("tu-cuenta"));

      yield* release;
      yield* Fiber.join(renewing);

      expect(during.session).toMatchObject(signedInAsAlice);
      expect(during.account.user.loading).toBe("Ready");
    })
  );

  it.effect("stays in doubt after the server answers about an erasure", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openRenewal();

      network.answerAll(renewal, noConnection);
      network.answerAll(erasure, noConnection);
      network.answerAll(standing, noConnection);

      const renewed = yield* run(renew("alice"));

      yield* run(goTo("eliminar-cuenta"));
      yield* run(tick);

      const unanswered = yield* run(erase("alice"));

      network.answerNormally();
      network.answerNext(erasure, unavailable, unavailable);

      const answered = yield* run(erase("alice"));

      yield* run(openWindow("renew"));
      yield* run(tick);
      network.disconnect();

      const again = yield* run(renew("alice"));

      expect([renewed, unanswered, answered, again].map(reasonIn)).toStrictEqual([
        Option.some("Unknown"),
        Option.some("Unknown"),
        Option.some("Failed"),
        Option.some("Unknown"),
      ]);
    })
  );

  it.effect("leaves the lock usable when it ends after the User cancelled the check", () =>
    Effect.gen(function* () {
      const { run, follow, network, clock, accounts, answerWith } = yield* openProtected({
        longestWait: "14 seconds",
      });

      yield* run(become("active"));
      withdrawConsent({ consent: accounts.alice.consent, at: now.epochMilliseconds });
      yield* run(refresh);
      yield* run(openWindow("renew"));
      yield* run(tick);

      const { asked, release } = yield* network.holdAnswer(renewal);
      const renewing = yield* Effect.forkChild(run(renew("alice")));

      yield* asked;
      yield* follow("background");
      clock.shiftWall("6 minutes");
      yield* answerWith("cancel");
      yield* follow("active");
      yield* release;
      yield* Fiber.join(renewing);

      expect((yield* run(lookAt)).lock).toMatchObject({ screen: "Lock", asking: false });
    })
  );

  it.effect("needs its window and its checkbox", () =>
    Effect.gen(function* () {
      const { run, network } = yield* openPaused();

      yield* run(openWindow("renew"));
      yield* run(renew("alice"));
      yield* run(tick);
      yield* run(OpenAccountWindow.make({ window: Option.none() }));
      yield* run(tick);
      yield* run(renew("alice"));

      expect(network.sent("POST /app/pairings")).toBe(0);
    })
  );

  it.effect("waits for the disclosure that the User has to read", () =>
    Effect.gen(function* () {
      const { run, network, withdrawOnWeb } = yield* openAccount();

      network.answerAll("GET /web/consent/authorization", noConnection);
      withdrawOnWeb();
      yield* run(refresh);
      yield* run(openWindow("renew"));
      yield* run(tick);
      yield* run(renew("alice"));

      expect(network.sent("POST /app/pairings")).toBe(0);
    })
  );

  it.effect.each(["logout", "renewal"] as const)(
    "gives way to a logout asked for while it is sent, when the %s is answered first",
    (first) =>
      Effect.gen(function* () {
        const { run, network, sessions, storage } = yield* openRenewal();
        const renewed = yield* network.holdAnswer(renewal);
        const renewing = yield* Effect.forkChild(run(renew("alice")));

        yield* renewed.asked;

        const revoked = yield* network.hold(revocation);
        const leaving = yield* Effect.forkChild(run(Logout.make({})));

        yield* revoked.asked;

        const logout = Effect.andThen(revoked.release, Fiber.join(leaving));
        const answer = Effect.andThen(renewed.release, Fiber.join(renewing));

        yield* Effect.all(first === "logout" ? [logout, answer] : [answer, logout]);

        const shown = yield* run(lookAt);

        expect(shown.session).toStrictEqual(signedOut);
        expect(shown.authentication).toStrictEqual(choosingLogin);
        expect(yield* storage.memory.read).toStrictEqual(Option.none());
        expect(sessions.size).toBe(0);
      })
  );

  it.effect("gives way to a logout asked for while the User loads", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage } = yield* openRenewal();
      const user = yield* network.hold("GET /user");
      const renewing = yield* Effect.forkChild(run(renew("alice")));

      yield* user.asked;

      const revoked = yield* network.hold(revocation);
      const leaving = yield* Effect.forkChild(run(Logout.make({})));

      yield* revoked.asked;
      yield* user.release;
      yield* Fiber.join(renewing);
      yield* revoked.release;

      const shown = yield* Fiber.join(leaving);

      expect(shown.session).toStrictEqual(signedOut);
      expect(shown.authentication).toStrictEqual(choosingLogin);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
      expect(sessions.size).toBe(0);
    })
  );

  it.effect("is not undone by what the server said about the earlier bearer", () =>
    Effect.gen(function* () {
      const { run, within, network } = yield* openRenewal();
      const before = yield* network.holdAnswer(standing);
      const reading = yield* Effect.forkChild(within(readSession));

      yield* before.asked;

      const user = yield* network.hold("GET /user");
      const renewing = yield* Effect.forkChild(run(renew("alice")));

      yield* user.asked;
      yield* before.release;
      yield* Fiber.join(reading);
      yield* user.release;

      const shown = yield* Fiber.join(renewing);

      expect(shown.session).toMatchObject(signedInAsAlice);
      expect(showsFeed(shown)).toBe(true);
    })
  );

  it.effect("is not ended by a refusal of the earlier bearer", () =>
    Effect.gen(function* () {
      const { run, within, network } = yield* openRenewal();
      const before = yield* network.hold(standing, unauthorized);
      const reading = yield* Effect.forkChild(within(readSession));

      yield* before.asked;

      const user = yield* network.hold("GET /user");
      const renewing = yield* Effect.forkChild(run(renew("alice")));

      yield* user.asked;
      yield* before.release;
      yield* Fiber.join(reading);
      yield* user.release;

      expect((yield* Fiber.join(renewing)).session).toMatchObject(signedInAsAlice);
    })
  );

  it.effect("tells its failure only once after the lock that hid it", () =>
    Effect.gen(function* () {
      const app = yield* openProtected({ longestWait: "14 seconds" });
      const { run, follow, within, network, accounts, clock } = app;

      yield* run(become("active"));
      accounts.alice.consent.withdrawnAt = Option.some(now.epochMilliseconds);
      yield* run(refresh);
      yield* run(openWindow("renew"));
      yield* run(tick);

      const { asked, release } = yield* network.hold(renewal, unavailable);
      const renewing = yield* Effect.forkChild(within(renewAsScreen("alice")));

      yield* asked;
      yield* follow("background");
      yield* release;
      yield* Fiber.join(renewing);
      yield* clock.pass("6 minutes");

      expect(reasonIn(yield* follow("active"))).toStrictEqual(Option.some("Failed"));
      expect(reasonIn(yield* run(goTo("eliminar-cuenta")))).toStrictEqual(Option.none());
    })
  );

  it.effect("changes nothing for another User's account", () =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, bearer } = yield* openRenewal();
      const kept = yield* storage.memory.read;
      const shown = yield* run(renew("bob"));

      expect(reasonIn(shown)).toStrictEqual(Option.some("OtherUser"));
      expect(shown.session).toMatchObject(paused);
      expect(network.sent(renewal)).toBe(0);
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );

  it.effect("opens Fidy when its answer is lost but the server took it", () =>
    Effect.gen(function* () {
      const { run, network, sessions, bearer } = yield* openRenewal();

      network.answerNext(renewal, lostAnswer);

      const shown = yield* run(renew("alice"));

      expect(shown.session).toMatchObject(signedInAsAlice);
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);
    })
  );

  it.effect.each([
    { reason: "Failed", read: 0 },
    { reason: "Unknown", read: 1 },
  ])("stays paused with the same bearer when it is $reason", ({ reason, read }) =>
    Effect.gen(function* () {
      const { run, network, sessions, storage, bearer } = yield* openRenewal();
      const kept = yield* storage.memory.read;

      network.answerNext(renewal, unavailable);

      if (read > 0) network.answerAll(standing, noConnection);

      const shown = yield* run(renew("alice"));

      expect(reasonIn(shown)).toStrictEqual(Option.some(reason));
      expect(shown.session).toMatchObject(paused);
      expect([...sessions.keys()]).toStrictEqual([yield* bearer]);
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );
});
