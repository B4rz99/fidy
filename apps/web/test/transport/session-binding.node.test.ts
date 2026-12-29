import { browserClientLayer } from "@/transport/browser-client-layer";
import type { BrowserHttpBoundary } from "@/transport/browser-http-policy";
import "@/transport/browser-http-refusal";
import { type BrowserSessionLifetime, bindBrowserSession } from "@/transport/session-binding";
import { loadBrowserSessionBinding } from "@/transport/session-entry";
import { it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { FetchHttpClient, HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { makeTally } from "../support/transitions";
import {
  type StandInNetwork,
  apiOrigin,
  clientFrom,
  getFrom,
  nativeBody,
  nativeFetch,
  postTo,
  resourceRefusal,
  standInNetwork,
  tallyingRefusalWaits,
  transportError,
} from "./stand-in-http";

const binding = "10000000-0000-4000-8000-000000000001";

const sessionEnded = Exit.fail(
  transportError({ description: "browser authentication lifetime ended" })
);

const forkNow = Effect.forkChild({ startImmediately: true });

type StandInSession = Readonly<{
  end: () => void;
  recheck: ReturnType<typeof vi.fn<() => void>>;
  lifetime: BrowserSessionLifetime;
}>;

const makeSession = (bound = binding): StandInSession => {
  const controller = new AbortController();
  const recheck = vi.fn<() => void>();

  return {
    end: () => controller.abort(),
    recheck,
    lifetime: { binding: bound, signal: controller.signal, recheck },
  };
};

const sessionClient = ({
  network,
  session,
  boundary = "canonical",
}: Readonly<{ network: StandInNetwork; session: StandInSession }> &
  Partial<Readonly<{ boundary: BrowserHttpBoundary }>>): ReturnType<typeof clientFrom> =>
  clientFrom({
    layer: browserClientLayer({
      apiOrigin,
      boundary,
      httpClient: network.layer,
      session: session.lifetime,
    }),
  });

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.effect.each([
  [binding, 200, 0],
  [binding, 401, 1],
  [binding, 403, 0],
  ["none", 401, 0],
] as const)(
  "binds a request to %s and answers a %d with %d rechecks",
  ([bound, status, rechecks]) =>
    Effect.gen(function* () {
      const session = makeSession(bound);
      const network = standInNetwork(() => Effect.succeed(Response.json("reply", { status })));
      const client = yield* sessionClient({ network, session });

      const response = yield* postTo("/user").pipe(
        HttpClientRequest.setHeader("fidy-session-binding", "chosen-by-caller"),
        client.execute
      );

      expect([response.status, yield* response.json]).toStrictEqual([status, "reply"]);
      expect(network.requests.map(({ headers }) => headers["fidy-session-binding"])).toStrictEqual([
        bound,
      ]);
      expect(session.recheck).toHaveBeenCalledTimes(rechecks);
    })
);

it.effect("repeats a refused request of a session once, and not after an interruption", () =>
  Effect.gen(function* () {
    const waits = yield* makeTally;

    const network = standInNetwork(({ count }) =>
      Effect.succeed(count === 2 ? Response.json("read") : resourceRefusal("1"))
    );

    const client = yield* sessionClient({ network, session: makeSession() });
    const read = client.execute(getFrom("/user")).pipe(tallyingRefusalWaits(waits), forkNow);
    const repeated = yield* read;
    yield* waits.reaches(1);
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(repeated)).status).toBe(200);
    const interrupted = yield* read;
    yield* waits.reaches(2);
    yield* Fiber.interrupt(interrupted);
    yield* TestClock.adjust("10 seconds");
    expect(network.requests).toHaveLength(3);
  })
);

it.effect("shares two request slots between the clients of a session until it ends", () =>
  Effect.gen(function* () {
    const session = makeSession();
    const firstReply = yield* Deferred.make<Response>();
    const thirdSent = yield* Deferred.make<void>();

    const network = standInNetwork(({ count }) => {
      if (count === 1) return Deferred.await(firstReply);

      return count === 3
        ? Deferred.succeed(thirdSent, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.never;
    });

    const canonical = yield* sessionClient({ network, session });
    const webAuth = yield* sessionClient({ network, session, boundary: "web-auth" });
    const first = yield* forkNow(canonical.execute(getFrom("/first")));
    const second = yield* forkNow(webAuth.execute(getFrom("/second")));
    const third = yield* forkNow(webAuth.execute(getFrom("/third")));
    const fourth = yield* forkNow(canonical.execute(getFrom("/fourth")));
    expect(network.requests).toHaveLength(2);
    yield* Deferred.succeed(firstReply, Response.json("read"));
    yield* Fiber.join(first);
    yield* Deferred.await(thirdSent);
    session.end();
    expect(yield* Effect.forEach([second, third, fourth], Fiber.await)).toStrictEqual([
      sessionEnded,
      sessionEnded,
      sessionEnded,
    ]);
    expect(network.requests.map(({ url }) => url)).toStrictEqual([
      `${apiOrigin}/first`,
      `${apiOrigin}/second`,
      `${apiOrigin}/third`,
    ]);
  })
);

it.effect("leaves both slots to canonical requests while a hosted turn is unanswered", () =>
  Effect.gen(function* () {
    const session = makeSession();
    const network = standInNetwork(() => Effect.never);
    const hosted = yield* sessionClient({ network, session, boundary: "hosted-turn" });
    const canonical = yield* sessionClient({ network, session });

    const work = [
      yield* forkNow(hosted.execute(postTo("/web/hosted-turns"))),
      yield* forkNow(canonical.execute(getFrom("/user"))),
      yield* forkNow(canonical.execute(getFrom("/categories"))),
    ];

    expect(network.requests).toHaveLength(3);
    yield* Fiber.interruptAll(work);
  })
);

it.effect("cancels a body in flight when the session ends and sends nothing afterwards", () =>
  Effect.gen(function* () {
    const session = makeSession();
    const body = nativeBody({ cancel: () => Promise.resolve() });
    const network = standInNetwork(() => Effect.succeed(body.response));
    const client = yield* sessionClient({ network, session });
    const work = yield* forkNow(client.execute(getFrom("/user")));
    yield* Effect.tryPromise(() => body.reading);
    session.end();
    expect(yield* Fiber.await(work)).toStrictEqual(sessionEnded);
    yield* Effect.tryPromise(() => body.cancelled);
    expect(body.cancellations()).toBe(1);
    expect(yield* Effect.exit(client.execute(getFrom("/user")))).toStrictEqual(sessionEnded);
    expect(network.requests).toHaveLength(1);
  })
);

it.effect("refuses a reply that completes in the step in which the session ends", () =>
  Effect.gen(function* () {
    const session = makeSession();

    const network = standInNetwork(() =>
      Effect.sync(() => {
        session.end();

        return Response.json("late", { status: 401 });
      })
    );

    const client = yield* clientFrom({
      layer: bindBrowserSession({ transport: network.layer, lifetime: session.lifetime }),
    });

    expect(yield* Effect.exit(client.execute(getFrom("/user")))).toStrictEqual(sessionEnded);
    expect(network.requests).toHaveLength(1);
    expect(session.recheck).not.toHaveBeenCalled();
  })
);

it.effect.each([
  [binding, binding],
  [null, "none"],
] as const)("reads the session binding %s with credentials as %s", ([reply, expected]) =>
  Effect.gen(function* () {
    const respond = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(Response.json({ binding: reply }))
    );

    const loaded = yield* loadBrowserSessionBinding({ apiOrigin }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, nativeFetch(respond))
    );

    expect(loaded).toBe(expected);
    expect(respond.mock.calls).toStrictEqual([
      [
        `${apiOrigin}/web/session/binding`,
        expect.objectContaining({ method: "GET", credentials: "include" }),
      ],
    ]);
  })
);
