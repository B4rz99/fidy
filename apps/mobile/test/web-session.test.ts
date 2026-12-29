import { describe, expect, it } from "@effect/vitest";
import {
  Context,
  Effect,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Atom } from "effect/reactivity";
import {
  type AppCommand,
  Continue,
  ContinueWithWhatsApp,
  Login,
  Logout,
  State,
} from "@/commands/catalog";
import {
  ChooseIntent,
  ChoosingLogin,
  ChoosingSignup,
  DisclosureReady,
  SessionEnded,
} from "@/features/authentication/contract";
import { SessionFailure, SignedIn, SignedInUser, signedOut } from "@/session/contract";
import { WebSessionOwner, sessionAtom } from "@/session/owner";
import { BearerMissing, BearerSource, BearerTransport } from "@/transport/http";
import { alice, bob } from "./fixtures";
import {
  type Answer,
  answering,
  limitedFor,
  lostAnswer,
  noConnection,
  normally,
  pendingFor,
  refusedPairing,
  unavailable,
  unreadable,
} from "./network";
import { type Opening, openApp } from "./open-app";

const redeem = "POST /app/pairings/redeem";

const logIn = Login.make({ as: "alice" });

const failed = (reason: SessionFailure["reason"]): Result.Result<never, SessionFailure> =>
  Result.fail(SessionFailure.make({ reason }));

const openLogin = (opening: Partial<Opening> = {}): ReturnType<typeof openApp> =>
  openApp({ session: "None", longestWait: "14 seconds", ...opening });

const signedInAs = (id: string): typeof SignedIn.Type =>
  SignedIn.make({
    user: Schema.decodeSync(SignedInUser)({
      id,
      serviceMarket: "CO",
      locale: "es-CO",
      timeZone: "America/Bogota",
    }),
  });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe("the WebSession", () => {
  it.effect.each<AppCommand>([
    logIn,
    Continue.make({ provider: "google", as: "alice" }),
    ContinueWithWhatsApp.make({ as: "alice" }),
  ])("keeps the bearer of a login only in secure storage: %j", (command) =>
    Effect.gen(function* () {
      const { run, observed, sessions, storage } = yield* openLogin();
      const state = yield* run(command);
      const { bearer } = Option.getOrThrow(yield* storage.memory.read);
      const secret = Redacted.value(bearer);

      expect([...sessions.keys()]).toStrictEqual([secret]);
      expect(state.session).toStrictEqual(signedInAs(alice));
      expect((yield* observed).session).toStrictEqual(signedInAs(alice));
      expect(encodeJson(state)).not.toContain(secret);
    })
  );

  it.effect("refuses a second login while one is stored", () =>
    Effect.gen(function* () {
      const { run, network, storage } = yield* openApp();
      const kept = yield* storage.memory.read;
      const second = yield* Effect.result(run(Login.make({ as: "bob" })));

      expect(second).toStrictEqual(failed("AlreadySignedIn"));
      expect(network.requests()).toStrictEqual([]);
      expect(yield* storage.memory.read).toStrictEqual(kept);
    })
  );

  it.effect("leaves nothing of the User after logging out", () =>
    Effect.gen(function* () {
      const { run, within, storage } = yield* openApp();

      yield* run(State.make({}));

      const registry = within(WebSessionOwner.use((owner) => owner.registry));
      const before = yield* registry;
      const loggedOut = yield* run(Logout.make({}));

      expect(loggedOut.session).toStrictEqual(signedOut);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
      expect(() => before.get(Atom.make(0))).toThrow("disposed");
      expect((yield* registry).get(sessionAtom)).toStrictEqual(signedOut);
    })
  );

  it.effect("signs out with a notice once the server ended it, until signup is chosen", () =>
    Effect.gen(function* () {
      const { run, sessions, storage } = yield* openApp();

      yield* run(State.make({}));
      sessions.clear();

      const ended = yield* run(State.make({}));

      expect(ended.session).toStrictEqual(signedOut);
      expect(ended.authentication).toStrictEqual(
        ChoosingLogin.make({ intent: "login", notice: SessionEnded.make({}) })
      );
      expect(yield* storage.memory.read).toStrictEqual(Option.none());

      const signup = yield* run(ChooseIntent.make({ intent: "signup" }));

      expect(signup.authentication).toStrictEqual(
        ChoosingSignup.make({
          intent: "signup",
          disclosure: DisclosureReady.make({
            disclosure: {
              revision: "consent-1",
              text: "Fidy guarda tus movimientos.",
              policyUrl: "https://fidyapp.com/privacidad",
            },
            accepted: false,
          }),
        })
      );
    })
  );

  it.effect("lets the next User log in over a stored one that the server ended", () =>
    Effect.gen(function* () {
      const { run, sessions, storage } = yield* openApp();

      sessions.clear();

      const { session } = yield* run(Continue.make({ provider: "google", as: "bob" }));
      const { bearer } = Option.getOrThrow(yield* storage.memory.read);

      expect(session).toStrictEqual(signedInAs(bob));
      expect([...sessions.keys()]).toStrictEqual([Redacted.value(bearer)]);
    })
  );

  it.effect("asks for no WebSession when the server refuses the approval", () =>
    Effect.gen(function* () {
      const { run, network, storage } = yield* openLogin();
      const refused = yield* Effect.result(run(Login.make({ as: "carol" })));

      expect(refused).toStrictEqual(failed("ApprovalRefused"));
      expect(network.sent(redeem)).toBe(0);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());
    })
  );
});

const html: Answer = answering(
  () => new Response("<html></html>", { status: 502, headers: { "content-type": "text/html" } })
);

const missing: Answer = answering(() =>
  Response.json({ error: { code: "not_found", message: "Missing." }, next: [] }, { status: 404 })
);

const cutOff: Answer = answering(
  () =>
    new Response(
      new ReadableStream({
        start: (body): void => {
          body.enqueue(new TextEncoder().encode('{"status":'));
          body.error(new Error("connection lost"));
        },
      })
    )
);

const afterTwoSeconds =
  (answer: Answer): Answer =>
  (exchange) =>
    Effect.delay(answer(exchange), "2 seconds");

type Lines = ReadonlyArray<string>;

const redeeming = Effect.fnUntraced(function* (
  answers: ReadonlyArray<Answer>,
  opening: Partial<Opening> = {}
) {
  const app = yield* openLogin(opening);
  const lines: Array<string> = [];
  const recorder = Logger.map(Logger.formatJson, (line) => lines.push(line));

  app.network.answerNext(redeem, ...answers);

  return {
    ...app,
    warnings: (): Lines => lines.filter((line) => line.includes('"WARN"')),
    login: Effect.result(app.run(logIn)).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([recorder]))
    ),
  };
});

describe("redeeming a BrowserLoginPairing", () => {
  it.effect("asks at once and then at the interval that the server gives", () =>
    Effect.gen(function* () {
      const { login, secondsOf } = yield* redeeming([pendingFor(5), pendingFor(8)]);

      expect(Result.isSuccess(yield* login)).toBe(true);
      expect(secondsOf(redeem)).toStrictEqual([0, 5, 13]);
    })
  );

  it.effect.each<Readonly<{ name: string; answer: Answer }>>([
    { name: "no connection", answer: noConnection },
    { name: "a 503", answer: unavailable },
    { name: "a 502 with HTML", answer: html },
    { name: "an answer cut off", answer: cutOff },
  ])("asks again one interval after $name", ({ answer }) =>
    Effect.gen(function* () {
      const { login, secondsOf, warnings } = yield* redeeming([answer]);

      expect(Result.isSuccess(yield* login)).toBe(true);
      expect(secondsOf(redeem)).toStrictEqual([0, 5]);
      expect(warnings()).toHaveLength(1);
    })
  );

  it.effect("gives up a poll without an answer after 15 seconds", () =>
    Effect.gen(function* () {
      const { login, network, clock, secondsOf } = yield* redeeming([]);
      const { asked } = yield* network.hold(redeem);
      const waiting = yield* Effect.forkChild(login);

      yield* asked;
      yield* clock.startsWaiting("15 seconds");
      yield* clock.pass("15 seconds");

      expect(Result.isSuccess(yield* Fiber.join(waiting))).toBe(true);
      expect(secondsOf(redeem)).toStrictEqual([0, 20]);
    })
  );

  it.effect("fails without telling a secret when the answer with the bearer was lost", () =>
    Effect.gen(function* () {
      const { login, secondsOf, sessions, storage, warnings } = yield* redeeming([lostAnswer]);

      expect(yield* login).toStrictEqual(failed("RefusedAfterLostAnswer"));
      expect(secondsOf(redeem)).toStrictEqual([0, 5]);
      expect(yield* storage.memory.read).toStrictEqual(Option.none());

      const [bearer = ""] = sessions.keys();
      const told = warnings();

      expect(bearer).toContain("session-1");
      expect(told).toHaveLength(2);
      expect(told.join("\n")).not.toContain(bearer);
      expect(told.join("\n")).not.toContain("v".repeat(43));
    })
  );

  it.effect.each<Readonly<{ name: string; answer: Answer; reason: SessionFailure["reason"] }>>([
    { name: "a refusal", answer: refusedPairing, reason: "PairingRefused" },
    { name: "an unreadable answer", answer: unreadable, reason: "Unavailable" },
    { name: "a 404", answer: missing, reason: "Unavailable" },
  ])("fails at once after $name", ({ answer, reason }) =>
    Effect.gen(function* () {
      const { login, secondsOf } = yield* redeeming([answer]);

      expect(yield* login).toStrictEqual(failed(reason));
      expect(secondsOf(redeem)).toStrictEqual([0]);
    })
  );

  it.effect("keeps the delay of a rate limit after a lost connection", () =>
    Effect.gen(function* () {
      const { login, secondsOf } = yield* redeeming([limitedFor(10), noConnection]);

      expect(Result.isSuccess(yield* login)).toBe(true);
      expect(secondsOf(redeem)).toStrictEqual([0, 10, 20]);
    })
  );

  it.effect("expires with the pairing, three seconds after its last poll", () =>
    Effect.gen(function* () {
      const { login, network, clock, secondsOf } = yield* redeeming([noConnection, noConnection], {
        pairingLifetime: "17 seconds",
      });

      const { asked } = yield* network.hold(redeem);
      const waiting = yield* Effect.forkChild(login);

      yield* asked;

      expect(secondsOf(redeem)).toStrictEqual([0, 5, 14]);

      yield* clock.pass("2999 millis");

      expect(waiting.pollUnsafe()).toBeUndefined();

      yield* clock.pass("1 millis");

      expect(yield* Fiber.join(waiting)).toStrictEqual(failed("PairingExpired"));
    })
  );

  it.effect("signs in through a server that takes 2 seconds within a 15-second pairing", () =>
    Effect.gen(function* () {
      const { login, secondsOf } = yield* redeeming(
        [afterTwoSeconds(pendingFor(5)), afterTwoSeconds(normally)],
        { pairingLifetime: "15 seconds" }
      );

      expect(Result.isSuccess(yield* login)).toBe(true);
      expect(secondsOf(redeem)).toStrictEqual([0, 12]);
    })
  );

  it.effect("lets the pairing expire rather than ask sooner than the server allows", () =>
    Effect.gen(function* () {
      const { login, clock, secondsOf } = yield* redeeming([limitedFor(20)], {
        pairingLifetime: "17 seconds",
      });

      const waiting = yield* Effect.forkChild(login);

      yield* clock.startsWaiting("20 seconds");
      yield* clock.pass("17 seconds");

      expect(yield* Fiber.join(waiting)).toStrictEqual(failed("PairingExpired"));
      expect(secondsOf(redeem)).toStrictEqual([0]);
    })
  );
});

const mebibyte = 1_048_576;

const streaming = (size: number): Response =>
  new Response(
    Stream.toReadableStream(Stream.make(new Uint8Array(mebibyte / 2), new Uint8Array(size)))
  );

const wholeOnly = (size: number): Response =>
  Object.defineProperty(new Response("é".repeat(mebibyte / 4) + "a".repeat(size)), "body", {
    value: null,
  });

const transportOver = (
  answer: () => Response
): Effect.Effect<BearerTransport["Service"], never, Scope.Scope> =>
  BearerTransport.layer.pipe(
    Layer.provide(Layer.succeed(BearerSource, { read: Effect.succeedNone })),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => HttpClientResponse.fromWeb(request, answer()))
        )
      )
    ),
    Layer.build,
    Effect.map(Context.get(BearerTransport))
  );

describe("the transport", () => {
  it.effect.each([
    { name: "streams", answer: streaming },
    { name: "is only given whole", answer: wholeOnly },
  ])("refuses a body over 1 MiB that $name", ({ answer }) =>
    Effect.gen(function* () {
      const largest = yield* transportOver(() => answer(mebibyte / 2));
      const tooLarge = yield* transportOver(() => answer(mebibyte / 2 + 1));
      const received = yield* largest.anonymous.get("http://api.test/");
      const refused = yield* Effect.flip(tooLarge.anonymous.get("http://api.test/"));

      expect((yield* received.arrayBuffer).byteLength).toBe(mebibyte);
      expect(refused.reason).toMatchObject({ description: "response body too large" });
    })
  );

  it.effect("sends nothing that needs a bearer when none is stored", () =>
    Effect.gen(function* () {
      const answers: Array<Response> = [];

      const { client } = yield* transportOver(() => {
        const answer = new Response();

        answers.push(answer);

        return answer;
      });

      const sent = yield* Effect.result(client.get("http://api.test/user"));

      expect(sent).toStrictEqual(Result.fail(BearerMissing.make({})));
      expect(answers).toHaveLength(0);
    })
  );
});
