import { it } from "@effect/vitest";
import { type Cause, Effect, Exit, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  authenticationChannelName,
  authenticationEndedEvent,
} from "@/session/authentication-channel";
import { observeInitialBrowserRequest } from "@/session/initial-request";
import {
  type InitialBrowserRequest,
  beginInitialBrowserRequest,
} from "@/transport/initial-request";
import {
  type InitialBrowserSession,
  beginInitialBrowserSession,
} from "@/transport/initial-session";
import { initialRequestFetch, loadBrowserSessionEntry } from "@/transport/session-entry";
import { nativeFetch } from "../transport/stand-in-http";

const apiOrigin = "https://api.test.fidyapp.com";

const bindingUrl = `${apiOrigin}/web/session/binding`;

const receivedAt = 1_700_000_000_000;

const session = "20000000-0000-4000-8000-000000000001";

const otherSession = "20000000-0000-4000-8000-000000000002";

const missingConsent = { status: "Missing", withdrawal: null };

type Sent = Readonly<{ url: string; init: RequestInit }>;

const network = {
  respond: (_url: string, _init: RequestInit): Promise<Response> =>
    Promise.reject(new Error("No reply was arranged")),
};

const standInFetch = nativeFetch((url, init) => network.respond(url, init));

const answerWith = (...replies: ReadonlyArray<unknown>): ReadonlyArray<Sent> => {
  const sent: Array<Sent> = [];
  network.respond = (url, init): Promise<Response> => {
    const reply = replies[sent.push({ url, init }) - 1];

    return reply === undefined
      ? Promise.withResolvers<Response>().promise
      : Promise.resolve(Response.json(reply));
  };

  return sent;
};

const started: Array<InitialBrowserRequest> = [];

const beginRequest = (
  options: Partial<Readonly<{ context: boolean; transactions: boolean }>> = {}
): InitialBrowserRequest => {
  const request = observeInitialBrowserRequest(
    beginInitialBrowserRequest({ apiOrigin, context: false, transactions: false, ...options })
  );

  started.push(request);

  return request;
};

const ready = ({ ready }: InitialBrowserSession): Effect.Effect<void, Cause.UnknownError> =>
  Effect.tryPromise(() => ready);

const beginSession = (request: InitialBrowserRequest): InitialBrowserSession =>
  beginInitialBrowserSession({ apiOrigin, context: request.context, request });

beforeEach(() => {
  vi.stubGlobal("fetch", standInFetch);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { Uint8Array }));
  vi.spyOn(Date, "now").mockReturnValue(receivedAt);
});

afterEach(() => {
  for (const request of started.splice(0)) request.cancel();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.effect("sends the initial request at once and hands its response to one fetch of its URL", () =>
  Effect.gen(function* () {
    const sent = answerWith({ binding: session }, "elsewhere", "posted", "reread");
    const request = beginRequest();
    const [initial] = sent;

    expect(sent).toHaveLength(1);
    expect(initial).toMatchObject({
      url: bindingUrl,
      init: { credentials: "include", cache: "no-store", redirect: "error" },
    });
    expect(initial?.init.signal?.aborted).toBe(false);

    const fetch = initialRequestFetch(request);

    const read = (
      url: string,
      init: RequestInit = {}
    ): Effect.Effect<unknown, Cause.UnknownError> =>
      Effect.tryPromise(() => fetch(url, init).then((response) => response.json()));

    const elsewhere = `${bindingUrl}/other`;
    yield* read(elsewhere);
    yield* read(bindingUrl, { method: "POST" });
    expect(sent.map(({ url }) => url)).toStrictEqual([bindingUrl, elsewhere, bindingUrl]);
    expect(yield* read(bindingUrl)).toStrictEqual({ binding: session });
    expect(sent).toHaveLength(3);
    expect(yield* read(bindingUrl)).toBe("reread");
    expect(sent).toHaveLength(4);

    request.cancel();
    expect(initial?.init.signal?.aborted).toBe(true);
    expect((yield* read(bindingUrl).pipe(Effect.asVoid, Effect.flip)).cause).toMatchObject({
      name: "AbortError",
    });
    expect(sent).toHaveLength(4);
  })
);

it.effect(
  "fails the session entry through the declared codec when the prepared binding is invalid",
  () =>
    Effect.gen(function* () {
      const sent = answerWith({ binding: "not-a-session" });
      const prepared = beginSession(beginRequest());
      yield* ready(prepared);
      const work = Option.getOrThrow(prepared.take({}));
      const error = yield* work.result.pipe(Effect.flatten, Effect.flip);

      expect(Schema.isSchemaError(error)).toBe(true);
      expect(sent).toHaveLength(1);
    })
);

it.effect.each([
  { prepared: true, latest: session, binding: session, retained: true },
  { prepared: true, latest: otherSession, binding: otherSession, retained: false },
  { prepared: false, latest: session, binding: session, retained: true },
  { prepared: false, latest: null, binding: "none", retained: false },
])(
  "keeps private context only for an unchanged binding: %j",
  ({ prepared, latest, binding, retained }) =>
    Effect.gen(function* () {
      const sent = answerWith({ binding: session, initial: missingConsent }, { binding: latest });

      yield* TestClock.setTime(receivedAt);

      const request = prepared
        ? Option.some(beginRequest({ context: true, transactions: true }))
        : Option.none();

      const entry = yield* loadBrowserSessionEntry({ apiOrigin, context: true, request });

      expect(entry).toStrictEqual({
        binding,
        initial: retained ? Option.some(missingConsent) : Option.none(),
        receivedAt,
      });
      expect(sent.map(({ url }) => url)).toStrictEqual([
        `${bindingUrl}?context=${prepared ? "transactions" : "application"}`,
        bindingUrl,
      ]);
    })
);

const endInThisTab = (): void => {
  window.dispatchEvent(new Event(authenticationEndedEvent));
};

const endInAnotherTab = (): void => {
  const channel = new BroadcastChannel(authenticationChannelName);
  channel.postMessage("changed");
  channel.close();
};

it.effect.each([
  { moment: "before a response arrives", reply: undefined, end: endInThisTab },
  { moment: "before a response arrives", reply: undefined, end: endInAnotherTab },
  { moment: "once the entry is ready", reply: { binding: session }, end: endInThisTab },
  { moment: "once the entry is ready", reply: { binding: session }, end: endInAnotherTab },
])("an authentication transition $moment retires the prepared entry", ({ reply, end }) =>
  Effect.gen(function* () {
    const sent = answerWith(reply);
    const request = beginRequest();
    const prepared = beginSession(request);

    if (reply !== undefined) yield* ready(prepared);
    const aborted = Promise.withResolvers<Event>();
    request.signal.addEventListener("abort", aborted.resolve);
    end();
    yield* Effect.tryPromise(() => aborted.promise);
    yield* ready(prepared);

    expect(prepared.take({})).toStrictEqual(Option.none());
    expect(sent.map(({ init }) => init.signal?.aborted)).toStrictEqual([true]);
  })
);

it.effect("gives the prepared entry to its first owner until another owner asks for it", () =>
  Effect.gen(function* () {
    answerWith({ binding: session });
    const request = beginRequest();
    const prepared = beginSession(request);
    const owner = {};
    yield* ready(prepared);
    const work = Option.getOrThrow(prepared.take(owner));

    expect(yield* work.result).toStrictEqual(
      Exit.succeed({ binding: session, initial: Option.none(), receivedAt })
    );
    expect(Option.getOrThrow(prepared.take(owner))).toBe(work);
    endInThisTab();
    expect(request.signal.aborted).toBe(false);

    expect(prepared.take({})).toStrictEqual(Option.none());
    expect(request.signal.aborted).toBe(true);
    expect(prepared.take(owner)).toStrictEqual(Option.none());
  })
);
