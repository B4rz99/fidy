import type { BrowserHttpBoundary } from "@/transport/browser-http-policy";
import "@/transport/browser-http-refusal";
import { browserApiOrigin, parseApiOrigin } from "@/transport/origin";
import { it } from "@effect/vitest";
import { ownNativeResponse } from "@fidy/server/native-http";
import { Array as Arr, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
  type HttpMethod,
} from "effect/http";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { makeTally } from "../support/transitions";
import {
  type NativeBody,
  type StandInNetwork,
  apiOrigin,
  getFrom,
  nativeBody,
  nativeFetch,
  policyClient,
  postTo,
  rateLimitedBody,
  resourceRefusal,
  standInNetwork,
  tallyingRefusalWaits,
  transportError,
} from "./stand-in-http";

const kibibyte = 1_024;

const webAuthCap = 64 * kibibyte;

const deadlineFailure = (
  method: HttpMethod.HttpMethod = "GET"
): Exit.Exit<never, HttpClientError.HttpClientError> =>
  Exit.fail(transportError({ method, description: "browser request deadline exceeded" }));

const forkNow = Effect.forkChild({ startImmediately: true });

const bareRequest = HttpClientRequest.get("https://browser-api.invalid");

type ResponseFailure = Readonly<{
  reason: string;
  description: Option.Option<string>;
  hasCause: boolean;
  request: HttpClientRequest.HttpClientRequest;
  status: number;
  headers: Readonly<Record<string, string>>;
}>;

const responseFailure = (error: HttpClientError.HttpClientError): ResponseFailure => {
  const response = Option.getOrThrow(Option.fromUndefinedOr(error.response));

  return {
    reason: error.reason._tag,
    description: Option.fromUndefinedOr(error.reason.description),
    hasCause: error.cause !== undefined || error.reason.cause !== undefined,
    request: error.request,
    status: response.status,
    headers: { ...response.headers },
  };
};

const refusedResponse = (expected: Partial<ResponseFailure> = {}): ResponseFailure => ({
  reason: "DecodeError",
  description: Option.none(),
  hasCause: false,
  request: bareRequest,
  status: 200,
  headers: {},
  ...expected,
});

const readJson = (
  response: HttpClientResponse.HttpClientResponse
): HttpClientResponse.HttpClientResponse["json"] => response.json;

const preparing = (
  network: StandInNetwork,
  prepare: HttpClient.HttpClient.Preprocess<never, never>
): StandInNetwork => ({
  ...network,
  layer: HttpClient.HttpClient.pipe(
    Effect.map(HttpClient.mapRequestEffect(prepare)),
    Layer.effect(HttpClient.HttpClient),
    Layer.provide(network.layer)
  ),
});

const info = vi.fn<(...entries: ReadonlyArray<unknown>) => void>();

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(info);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.effect("keeps a canonical transfer slot until its response body has been read", () =>
  Effect.gen(function* () {
    const reading = yield* makeTally;
    const bodies: Array<ReadableStreamDefaultController<unknown>> = [];

    const pull = (controller: ReadableStreamDefaultController<unknown>): void => {
      bodies.push(controller);
      reading.addNow();
    };

    const network = standInNetwork(() => Effect.succeed(nativeBody({ pull }).response));
    const client = yield* policyClient(network);

    const work = yield* Effect.forEach(
      Arr.range(1, 8),
      (index) => client.execute(postTo(`/${index}`)).pipe(Effect.flatMap(readJson)),
      { concurrency: "unbounded" }
    ).pipe(forkNow);

    yield* Effect.forEach(
      [2, 4, 6, 8],
      Effect.fnUntraced(function* (held) {
        yield* reading.reaches(held);
        expect(network.requests).toHaveLength(held);

        for (const [index, body] of bodies.slice(-2).entries()) {
          body.enqueue(new TextEncoder().encode(String(held - 1 + index)));
          body.close();
        }
      })
    );
    expect(yield* Fiber.join(work)).toStrictEqual(Arr.range(1, 8));
    expect(network.requests.map((request) => request.url)).toStrictEqual(
      Arr.range(1, 8).map((index) => `${apiOrigin}/${index}`)
    );
  })
);

it.effect("never sends a canonical request interrupted while it queues for a slot", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();

    const network = standInNetwork(() => Effect.as(Deferred.await(release), Response.json("done")));

    const client = yield* policyClient(network);
    const first = yield* forkNow(client.execute(getFrom("/first")));
    const second = yield* forkNow(client.execute(getFrom("/second")));
    const queued = yield* forkNow(client.execute(getFrom("/queued")));
    yield* Fiber.interrupt(queued);
    const next = yield* forkNow(client.execute(getFrom("/next")));
    expect(network.requests).toHaveLength(2);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.joinAll([first, second, next]);
    expect(network.requests.map((request) => request.url)).toStrictEqual([
      `${apiOrigin}/first`,
      `${apiOrigin}/second`,
      `${apiOrigin}/next`,
    ]);
  })
);

it.effect("lets other canonical requests out while refused ones wait to be repeated", () =>
  Effect.gen(function* () {
    const waits = yield* makeTally;

    const network = standInNetwork(({ count }) =>
      Effect.succeed(count <= 2 ? resourceRefusal("1") : Response.json(count))
    );

    const client = yield* policyClient(network);

    const refused = yield* Effect.forEach(["/a", "/b"], (path) =>
      client.execute(getFrom(path)).pipe(tallyingRefusalWaits(waits), forkNow)
    );

    yield* waits.reaches(2);
    const other = yield* client.execute(getFrom("/other"));
    expect(yield* other.json).toBe(3);
    yield* TestClock.adjust("1 second");
    const repeated = yield* Fiber.joinAll(refused);
    expect(repeated.map((response) => response.status)).toStrictEqual([200, 200]);
    expect(network.requests).toHaveLength(5);
  })
);

it.effect("counts time spent queueing against the canonical deadline", () =>
  Effect.gen(function* () {
    const network = standInNetwork(() => Effect.never);
    const client = yield* policyClient(network);
    const first = yield* forkNow(client.execute(getFrom("/first")));
    const second = yield* forkNow(client.execute(postTo("/second")));
    const queued = yield* forkNow(client.execute(postTo("/queued")));
    yield* TestClock.adjust("14999 millis");
    expect([first, second, queued].some((fiber) => fiber.pollUnsafe())).toBe(false);
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.await(first)).toStrictEqual(deadlineFailure("GET"));
    expect(yield* Fiber.await(second)).toStrictEqual(deadlineFailure("POST"));
    const failure = yield* queued.pipe(Fiber.join, Effect.flip);
    expect([failure.reason._tag, failure.request]).toStrictEqual([
      "TransportError",
      transportError({ method: "POST" }).request,
    ]);
    expect(info).toHaveBeenCalledWith(
      "fidy.browser.transport",
      expect.objectContaining({ attempts: 0, outcome: "failed", error: "timeout" })
    );
    expect(network.requests).toHaveLength(2);
  })
);

it.effect("interrupts request preparation at the deadline without sending", () =>
  Effect.gen(function* () {
    const interrupted = vi.fn<() => void>();
    const network = standInNetwork(() => Effect.succeed(Response.json({})));
    const unprepared = Effect.onInterrupt(Effect.never, () => Effect.sync(interrupted));
    const client = yield* policyClient(preparing(network, () => unprepared));
    const work = yield* forkNow(client.execute(postTo("/slow")));
    yield* TestClock.adjust("14999 millis");
    expect(interrupted).not.toHaveBeenCalled();
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.await(work)).toStrictEqual(deadlineFailure("POST"));
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(network.requests).toHaveLength(0);
  })
);

it.effect.each<readonly [BrowserHttpBoundary, string, number]>([
  ["canonical", "/subscription/status", 13],
  ["web-auth", "/web/consent", 8],
  ["web-auth", "/web/connections/begin", 33],
  ["web-auth", "/web/connections/review", 33],
  ["canonical", "/web/connections/begin", 13],
  ["enrollment", "/web/subscription", 18],
  ["hosted-turn", "/web/hosted-turns", 33],
])("leaves a prepared %s request to %s the remaining %d seconds", ([boundary, path, remaining]) =>
  Effect.gen(function* () {
    const network = standInNetwork(() => Effect.never);

    const prepared = preparing(network, (request) =>
      request.pipe(Effect.succeed, Effect.delay("2 seconds"))
    );

    const client = yield* policyClient({ ...prepared, boundary });
    const work = yield* forkNow(client.execute(postTo(path)));
    yield* TestClock.adjust("1999 millis");
    expect(network.requests).toHaveLength(0);
    yield* TestClock.adjust("1 millis");
    expect(network.requests).toHaveLength(1);
    yield* TestClock.adjust(`${remaining - 1} seconds`);
    expect(work.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.await(work)).toStrictEqual(deadlineFailure("POST"));
  })
);

it.effect.each<readonly [BrowserHttpBoundary, HttpMethod.HttpMethod, string, number]>([
  ["canonical", "POST", "/dashboard/initialize", 1],
  ["web-auth", "POST", "/web/connections/begin", 2],
  ["web-auth", "GET", "/web/consent", 5],
])("repeats a refused %s %s %s after the declared delay", ([boundary, method, path, seconds]) =>
  Effect.gen(function* () {
    const waits = yield* makeTally;

    const network = standInNetwork(({ count }) =>
      Effect.succeed(count === 1 ? resourceRefusal(String(seconds)) : Response.json({ ok: "sí" }))
    );

    const client = yield* policyClient({ ...network, boundary });

    const work = yield* getFrom(path).pipe(
      HttpClientRequest.setMethod(method),
      client.execute,
      tallyingRefusalWaits(waits),
      forkNow
    );

    yield* waits.reaches(1);
    yield* TestClock.adjust(seconds * 1_000 - 1);
    expect(network.requests).toHaveLength(1);
    yield* TestClock.adjust(1);
    const response = yield* Fiber.join(work);
    expect([response.status, yield* response.json]).toStrictEqual([200, { ok: "sí" }]);
    expect(network.requests.map((request) => request.method)).toStrictEqual([method, method]);
  })
);

it.effect.each<readonly [BrowserHttpBoundary, number, string, string]>([
  ["canonical", 503, "unavailable", "1"],
  ["canonical", 503, "rate_limited", "1"],
  ["canonical", 429, "quota_exhausted", "1"],
  ["canonical", 429, "rate_limited", "invalid"],
  ["canonical", 429, "rate_limited", "3600"],
  ["canonical", 429, "rate_limited", "6"],
  ["canonical", 429, "rate_limited", "0"],
  ["canonical", 429, "rate_limited", "1.5"],
  ["web-auth", 429, "rate_limited", "1"],
  ["enrollment", 429, "rate_limited", "1"],
])("hands a %s POST its %d %s with retry-after %s", ([boundary, status, code, retryAfter]) =>
  Effect.gen(function* () {
    const body = { error: { code, message: "No capacity." }, next: [] };

    const network = standInNetwork(() =>
      Effect.succeed(Response.json(body, { status, headers: { "retry-after": retryAfter } }))
    );

    const client = yield* policyClient({ ...network, boundary });
    const response = yield* client.execute(postTo("/web/consent/withdraw"));
    expect([response.status, yield* response.json]).toStrictEqual([status, body]);
    expect(network.requests).toHaveLength(1);
  })
);

it.effect("hands over the refusal that follows six repetitions of a safe canonical read", () =>
  Effect.gen(function* () {
    const waits = yield* makeTally;

    const network = standInNetwork(({ count }) =>
      count % 2 === 1 ? Effect.fail(transportError()) : Effect.succeed(resourceRefusal("1"))
    );

    const client = yield* policyClient(network);

    const work = yield* client.execute(getFrom("/user")).pipe(tallyingRefusalWaits(waits), forkNow);

    yield* Effect.forEach(Arr.range(1, 6), (round) =>
      Effect.andThen(waits.reaches(round), TestClock.adjust("1 second"))
    );
    const response = yield* Fiber.join(work);
    expect([response.status, yield* response.json]).toStrictEqual([429, rateLimitedBody]);
    expect(network.requests).toHaveLength(14);
  })
);

it.effect("stops repeating a refused request at its deadline and at an interruption", () =>
  Effect.gen(function* () {
    const waits = yield* makeTally;
    const network = standInNetwork(() => Effect.succeed(resourceRefusal("5")));
    const client = yield* policyClient(network);
    const send = client.execute(postTo("/user")).pipe(tallyingRefusalWaits(waits), forkNow);
    const expiring = yield* send;
    yield* Effect.forEach([1, 2, 3], (round) =>
      Effect.andThen(waits.reaches(round), TestClock.adjust("5 seconds"))
    );
    expect(yield* Fiber.await(expiring)).toStrictEqual(deadlineFailure("POST"));
    expect(network.requests).toHaveLength(3);
    const interrupted = yield* send;
    yield* waits.reaches(4);
    yield* Fiber.interrupt(interrupted);
    yield* TestClock.adjust("10 seconds");
    expect(network.requests).toHaveLength(4);
  })
);

it.effect.each<readonly [HttpMethod.HttpMethod, number]>([
  ["GET", 2],
  ["HEAD", 2],
  ["POST", 1],
])("sends a %s whose transport keeps failing %d times, without its secrets", ([method, sends]) =>
  Effect.gen(function* () {
    const network = standInNetwork(({ request }) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error("secret cause"),
            description: "secret description",
          }),
        })
      )
    );

    const client = yield* policyClient(network);

    const exit = yield* getFrom("/user").pipe(
      HttpClientRequest.setMethod(method),
      HttpClientRequest.bearerToken("secret"),
      client.execute,
      Effect.exit
    );

    expect(exit).toStrictEqual(Exit.fail(transportError({ method })));
    expect(network.requests).toHaveLength(sends);
  })
);

it.effect.each<readonly [string, string]>([
  ["https://api.test.fidyapp.com:8443/user", "request destination origin refused"],
  ["http://api.test.fidyapp.com/user", "request destination origin refused"],
  ["https://api.test.fidyapp.com.evil.test/user", "request destination origin refused"],
  ["not a destination", "request destination invalid"],
])("refuses to send a request to %s", ([url, description]) =>
  Effect.gen(function* () {
    const network = standInNetwork(() => Effect.succeed(Response.json({})));
    const client = yield* policyClient(network);
    expect(yield* Effect.exit(client.get(url))).toStrictEqual(
      Exit.fail(transportError({ description }))
    );
    expect(network.requests).toHaveLength(0);
  })
);

it.effect.each([300, 302, 399])("refuses a %d reply and aborts its request", (status) =>
  Effect.gen(function* () {
    const signals: Array<AbortSignal> = [];

    const network = standInNetwork(({ signal }) => {
      signals.push(signal);

      return Effect.succeed(
        new Response("moved", {
          status,
          headers: { location: "https://evil.test/?token=secret", "content-type": "text/plain" },
        })
      );
    });

    const client = yield* policyClient(network);
    const failure = yield* Effect.flip(client.execute(getFrom("/user")));
    expect(responseFailure(failure)).toStrictEqual(
      refusedResponse({
        description: Option.some("redirect response refused"),
        status,
        headers: { "content-type": "text/plain" },
      })
    );
    expect(signals.map((signal) => signal.aborted)).toStrictEqual([true]);
  })
);

const chunksThenEnd = (
  ...chunks: Array<unknown>
): ((controller: ReadableStreamDefaultController<unknown>) => void) => {
  const remaining = [...chunks];

  return (controller) => {
    if (remaining.length === 0) controller.close();
    else controller.enqueue(remaining.shift());
  };
};

it.effect("reads a body of exactly the web-auth cap and refuses one more byte", () =>
  Effect.gen(function* () {
    const atCap = [Uint8Array.of(1, 2, 3), new Uint8Array(), new Uint8Array(webAuthCap - 4)];

    const network = standInNetwork(({ count }) =>
      Effect.succeed(
        nativeBody({
          headers: { "content-type": "application/json", "set-cookie": "session=secret" },
          pull: chunksThenEnd(...atCap, count === 1 ? Uint8Array.of(9) : Uint8Array.of(9, 7)),
          cancel: () => Promise.resolve(),
        }).response
      )
    );

    const client = yield* policyClient({ ...network, boundary: "web-auth" });
    const whole = yield* client.execute(getFrom("/web/consent"));
    const bytes = new Uint8Array(yield* whole.arrayBuffer);
    expect(bytes).toHaveLength(webAuthCap);
    expect([...bytes.slice(0, 4), bytes.at(-1)]).toStrictEqual([1, 2, 3, 0, 9]);
    expect({ ...whole.headers }).toStrictEqual({ "content-type": "application/json" });
    const failure = yield* Effect.flip(client.execute(getFrom("/web/consent")));
    expect(responseFailure(failure)).toStrictEqual(
      refusedResponse({ headers: { "content-type": "application/json" } })
    );
  })
);

it.effect.each<readonly [BrowserHttpBoundary, number]>([
  ["canonical", 1_024 * kibibyte],
  ["web-auth", webAuthCap],
  ["enrollment", 256 * kibibyte],
  ["hosted-turn", 1_024 * kibibyte],
])("refuses a %s reply that declares more than %d bytes", ([boundary, cap]) =>
  Effect.gen(function* () {
    const network = standInNetwork(({ count }) =>
      Effect.succeed(
        new Response("{}", {
          headers: {
            "content-type": "application/json",
            "content-length": String(cap + count - 1),
          },
        })
      )
    );

    const client = yield* policyClient({ ...network, boundary });
    const accepted = yield* client.execute(getFrom("/user"));
    expect(yield* accepted.json).toStrictEqual({});
    const failure = yield* Effect.flip(client.execute(getFrom("/user")));
    expect(responseFailure(failure)).toStrictEqual(
      refusedResponse({ headers: { "content-type": "application/json" } })
    );
  })
);

it.effect("keeps an encoding failure distinct without its cause", () =>
  Effect.gen(function* () {
    const network = standInNetwork(({ request }) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.EncodeError({ request, cause: new Error("secret") }),
        })
      )
    );

    const client = yield* policyClient(network);
    expect(yield* Effect.exit(client.execute(getFrom("/user")))).toStrictEqual(
      Exit.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.EncodeError({ request: bareRequest }),
        })
      )
    );
    expect(network.requests).toHaveLength(1);
  })
);

it.effect("decodes a repeated reply in a browser realm with its own Uint8Array", () =>
  Effect.gen(function* () {
    class RealmUint8Array extends Uint8Array {}

    vi.stubGlobal("window", { Uint8Array: RealmUint8Array });
    const waits = yield* makeTally;

    const network = standInNetwork(({ count }) =>
      Effect.succeed(count === 1 ? resourceRefusal("1") : Response.json({ ready: true }))
    );

    const client = yield* policyClient(network);

    const work = yield* client.execute(getFrom("/user")).pipe(tallyingRefusalWaits(waits), forkNow);

    yield* waits.reaches(1);
    yield* TestClock.adjust("1 second");
    const response = yield* Fiber.join(work);
    expect(yield* response.json).toStrictEqual({ ready: true });
  })
);

const expectReleased = (body: NativeBody, cancellations: number): void => {
  expect({ cancellations: body.cancellations(), locked: body.response.body?.locked }).toStrictEqual(
    {
      cancellations,
      locked: false,
    }
  );
};

const executeNatively = (
  respond: Parameters<typeof nativeFetch>[0],
  boundary: BrowserHttpBoundary = "web-auth"
): ReturnType<HttpClient.HttpClient["execute"]> =>
  policyClient({ layer: FetchHttpClient.layer, boundary }).pipe(
    Effect.flatMap((client) => client.execute(getFrom("/web/consent"))),
    Effect.provideService(FetchHttpClient.Fetch, nativeFetch(respond)),
    Effect.scoped
  );

const readNatively = (body: NativeBody): ReturnType<typeof executeNatively> =>
  executeNatively(() => Promise.resolve(body.response));

it.effect.each(["canonical", "web-auth", "enrollment"] as const)(
  "sends %s requests with the cookie, unfollowed redirects and no cache",
  (boundary) =>
    Effect.gen(function* () {
      const respond = vi.fn((_url: string, _init: RequestInit) =>
        Promise.resolve(Response.json({}))
      );

      yield* executeNatively(respond, boundary);
      expect(respond.mock.calls).toStrictEqual([
        [
          `${apiOrigin}/web/consent`,
          expect.objectContaining({
            credentials: "include",
            redirect: "manual",
            cache: "no-store",
          }),
        ],
      ]);
    })
);

it.effect("uses the fetch supplied with each request and releases both oversized bodies", () =>
  Effect.gen(function* () {
    const unused = vi.fn(() => Promise.resolve(Response.json({})));

    const client = yield* policyClient({
      layer: FetchHttpClient.layer,
      boundary: "web-auth",
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch(unused)));

    const bodies = Arr.makeBy(2, () =>
      nativeBody({ pull: chunksThenEnd(new Uint8Array(webAuthCap + 1)) })
    );

    const failures = yield* Effect.forEach(bodies, ({ response }) => {
      const supplied = nativeFetch(() => Promise.resolve(response));

      return client
        .execute(getFrom("/web/consent"))
        .pipe(Effect.provideService(FetchHttpClient.Fetch, supplied), Effect.flip);
    });

    expect(failures.map(responseFailure)).toStrictEqual([refusedResponse(), refusedResponse()]);
    bodies.forEach((body) => expectReleased(body, 1));
    expect(unused).not.toHaveBeenCalled();
  })
);

it.effect("accepts a 204 without a body", () =>
  Effect.gen(function* () {
    const response = yield* executeNatively(() =>
      Promise.resolve(new Response(null, { status: 204 }))
    );

    expect([response.status, yield* response.text]).toStrictEqual([204, ""]);
  })
);

it.effect("discards a body whose headers arrive after the request was interrupted", () =>
  Effect.gen(function* () {
    const headers = Promise.withResolvers<Response>();
    const body = nativeBody({ cancel: () => Promise.reject(new Error("cancel refused")) });
    const work = yield* forkNow(executeNatively(() => headers.promise));
    yield* Fiber.interrupt(work);
    const exit = yield* Fiber.await(work);
    expect(Exit.hasInterrupts(exit)).toBe(true);
    headers.resolve(body.response);
    yield* Effect.tryPromise(() => body.cancelled);
    expectReleased(body, 1);
  })
);

it.effect.each<readonly [string, () => NativeBody, Partial<ResponseFailure>]>([
  [
    "a chunk that is not bytes",
    (): NativeBody => nativeBody({ pull: chunksThenEnd("secret chunk") }),
    {},
  ],
  [
    "a body over the cap",
    (): NativeBody => nativeBody({ pull: chunksThenEnd(new Uint8Array(webAuthCap + 1)) }),
    {},
  ],
  [
    "a declared length over the cap",
    (): NativeBody => nativeBody({ headers: { "content-length": String(webAuthCap + 1) } }),
    {},
  ],
  [
    "a redirect",
    (): NativeBody => nativeBody({ status: 302 }),
    { status: 302, description: Option.some("redirect response refused") },
  ],
])(
  "fails on %s and releases its reader although cancellation never settles",
  ([, make, expected]) =>
    Effect.gen(function* () {
      const body = make();
      const failure = yield* Effect.flip(readNatively(body));
      expect(responseFailure(failure)).toStrictEqual(refusedResponse(expected));
      expectReleased(body, 1);
    })
);

it.effect("releases the reader of a completed body and of one that breaks off", () =>
  Effect.gen(function* () {
    const complete = nativeBody({
      pull: chunksThenEnd(new Uint8Array(), new TextEncoder().encode("{}")),
    });

    const response = yield* readNatively(complete);
    expect(yield* response.json).toStrictEqual({});
    expectReleased(complete, 0);
    const broken = nativeBody({ pull: (controller) => controller.error(new Error("secret")) });
    const failure = yield* Effect.flip(readNatively(broken));
    expect(responseFailure(failure)).toStrictEqual(refusedResponse());
    expectReleased(broken, 0);
  })
);

it.effect("settles a body read at the deadline or an interruption before cancellation does", () =>
  Effect.gen(function* () {
    const expiringBody = nativeBody();
    const expiring = yield* forkNow(readNatively(expiringBody));
    yield* Effect.tryPromise(() => expiringBody.reading);
    yield* TestClock.adjust("9999 millis");
    expect([expiring.pollUnsafe(), expiringBody.cancellations()]).toStrictEqual([undefined, 0]);
    yield* TestClock.adjust("1 millis");
    expect(yield* Fiber.await(expiring)).toStrictEqual(deadlineFailure());
    expectReleased(expiringBody, 1);
    const interruptedBody = nativeBody();
    const interrupted = yield* forkNow(readNatively(interruptedBody));
    yield* Effect.tryPromise(() => interruptedBody.reading);
    yield* Fiber.interrupt(interrupted);
    expect(Exit.hasInterrupts(yield* Fiber.await(interrupted))).toBe(true);
    expectReleased(interruptedBody, 1);
  })
);

const makeLifetime = (): AbortController => new AbortController();

type PendingRead = PromiseWithResolvers<ReadableStreamReadResult<Uint8Array>>;

const lateEvents: ReadonlyArray<(read: PendingRead) => void> = [
  (read): void => read.resolve({ done: false, value: Uint8Array.of(1) }),
  (read): void => read.resolve({ done: true, value: undefined }),
  (read): void => read.reject(new Error("late error")),
];

const bodyAborted = new TypeError("Response body aborted");

it.effect.each<readonly [string, (abort: () => void) => Promise<void>]>([
  [
    "throws",
    (): never => {
      throw new Error("cancel threw");
    },
  ],
  ["rejects", (): Promise<void> => Promise.reject(new Error("cancel rejected"))],
  ["never settles", (): Promise<void> => Promise.withResolvers<void>().promise],
  [
    "aborts again",
    (abort): Promise<void> => {
      abort();

      return Promise.resolve();
    },
  ],
])(
  "keeps an aborted body aborted when its native cancel %s and a late event follows",
  ([, cancel]) =>
    Effect.forEach(
      lateEvents,
      Effect.fnUntraced(function* (settle) {
        const lifetime = makeLifetime();
        const pending: PendingRead = Promise.withResolvers();
        const stream = new ReadableStream<Uint8Array>();
        const reader = stream.getReader();
        const abort = (): void => lifetime.abort();
        const cancelReader = vi.spyOn(reader, "cancel").mockImplementation(() => cancel(abort));
        const releaseReader = vi.spyOn(reader, "releaseLock");
        const nativeRead = yield* Deferred.make<void>();
        Object.assign(reader, {
          read: () => {
            Deferred.doneUnsafe(nativeRead, Effect.void);

            return pending.promise;
          },
        });
        Object.defineProperty(stream, "getReader", { value: () => reader });
        const response = Object.defineProperty(new Response(), "body", { value: stream });
        const owned = ownNativeResponse({ response, signal: Option.some(lifetime.signal) });
        const outstanding = Option.getOrThrow(Option.fromNullishOr(owned.body)).getReader();
        const read = outstanding.read();
        const next = Effect.flip(Effect.tryPromise(() => outstanding.read()));
        yield* Deferred.await(nativeRead);
        abort();
        expect((yield* Effect.flip(Effect.tryPromise(() => read))).cause).toStrictEqual(
          bodyAborted
        );
        settle(pending);
        expect((yield* next).cause).toStrictEqual(bodyAborted);
        yield* Effect.yieldNow;
        expect((yield* next).cause).toStrictEqual(bodyAborted);
        expect(cancelReader).toHaveBeenCalledTimes(1);
        expect(releaseReader).toHaveBeenCalledTimes(1);
        expect(stream.locked).toBe(false);
      })
    )
);

it.each(["https://api.test.fidyapp.com", "http://localhost:8787"])(
  "accepts %s as the API origin",
  (configured) => {
    expect(parseApiOrigin(configured)).toBe(configured);
    expect(browserApiOrigin({ configured, browserOrigin: "https://other.test" })).toBe(configured);
  }
);

it.each([
  undefined,
  "",
  "api.test.fidyapp.com",
  "ftp://api.test.fidyapp.com",
  "https://user@api.test.fidyapp.com",
  "https://:password@api.test.fidyapp.com",
  "https://api.test.fidyapp.com/v1",
  "https://api.test.fidyapp.com/?a=1",
  "https://api.test.fidyapp.com/#a",
])("refuses %s as the API origin", (configured) => {
  expect(() => parseApiOrigin(configured)).toThrow(
    new Error("VITE_API_ORIGIN must be an HTTP origin")
  );
});

it("pairs the production browser origin with the installed API", () => {
  expect(
    browserApiOrigin({ configured: "installed", browserOrigin: "https://app.fidyapp.com" })
  ).toBe("https://api.fidyapp.com");
});

it.each([
  "http://app.fidyapp.com",
  "https://www.fidyapp.com",
  "https://app.fidyapp.com:8443",
  "https://storage-acceptance.fidyapp.com",
])("refuses %s as the browser origin of the installed API", (browserOrigin) => {
  expect(() => browserApiOrigin({ configured: "installed", browserOrigin })).toThrow(
    new Error("Unexpected installed browser origin")
  );
});
