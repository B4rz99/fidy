import { expect, it, layer } from "@effect/vitest";
import { type Cause, Effect, Exit, Fiber, Layer, Option, type Scope } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { vi } from "vitest";
import { ProofHttpLive, requestWorkerd } from "./local-workerd-http";
import { inspectorTarget } from "./workerd-inspector";

type Handler = (request: Request) => Response | Promise<Response>;

const never = Promise.withResolvers<never>().promise;

const serve = (handler: Handler): Effect.Effect<number, Cause.NoSuchElementError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })),
    (server) => Effect.tryPromise(() => server.stop(true)).pipe(Effect.orDie)
  ).pipe(Effect.flatMap((server) => Effect.fromNullishOr(server.port)));

const send = (
  options: Parameters<typeof requestWorkerd>[0]
): Effect.Effect<Response, Cause.UnknownError> => Effect.tryPromise(() => requestWorkerd(options));

const newCaller = (): AbortController => new AbortController();

const { signal: unaborted } = newCaller();

const get = (
  port: number,
  path = "/",
  signal = unaborted
): Effect.Effect<Response, Cause.UnknownError> => send({ method: "GET", port, path, signal });

const fakeTimers = Effect.acquireRelease(
  Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
  () => Effect.sync(() => vi.useRealTimers())
);

const stallingServer = Effect.fnUntraced(function* (phase: "headers" | "body") {
  const stalled = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();

  const port = yield* serve((request) => {
    if (new URL(request.url).pathname === "/ready") return new Response("ready");

    if (phase === "headers") {
      request.signal.addEventListener("abort", () => released.resolve());
      stalled.resolve();

      return never;
    }

    let pulls = 0;

    return new Response(
      new ReadableStream({
        pull: (controller): Promise<void> => {
          pulls += 1;

          if (pulls === 1) {
            controller.enqueue(new Uint8Array([1]));

            return Promise.resolve();
          }

          stalled.resolve();

          return never;
        },
        cancel: (): void => released.resolve(),
      })
    );
  });

  return {
    port,
    stalled: Effect.tryPromise(() => stalled.promise).pipe(Effect.andThen(get(port, "/ready"))),
    released: Effect.tryPromise(() => released.promise),
  };
});

it.effect("returns a redirect without sending the proof key anywhere else", () =>
  Effect.gen(function* () {
    const visited: Array<string> = [];

    const other = yield* serve(() => {
      visited.push("other");

      return new Response("followed");
    });

    const port = yield* serve(() => {
      visited.push("proof");

      return Response.redirect(`http://127.0.0.1:${other}/`, 307);
    });

    const response = yield* send({
      method: "POST",
      port,
      path: "/statement-work",
      body: "Date,Amount",
      headers: { "x-proof-key": "proof" },
      signal: unaborted,
    });

    expect([response.status, response.headers.get("location")]).toEqual([
      307,
      `http://127.0.0.1:${other}/`,
    ]);
    expect(visited).toEqual(["proof"]);
  })
);

it.effect("passes body bytes and content types unchanged in both directions", () =>
  Effect.gen(function* () {
    const sent = new Uint8Array([0, 255, 128, 13, 10]);
    const answered = new Uint8Array([254, 0, 192, 10, 13]);
    const received: Array<unknown> = [];

    const port = yield* serve((request) =>
      request.bytes().then((bytes) => {
        received.push([request.method, request.headers.get("content-type"), bytes]);

        return new Response(answered, { headers: { "content-type": "application/x-answer" } });
      })
    );

    const response = yield* send({
      method: "POST",
      port,
      path: "/",
      body: sent,
      headers: { "content-type": "application/x-question" },
      signal: unaborted,
    });

    expect(received).toEqual([["POST", "application/x-question", sent]]);
    expect(response.headers.get("content-type")).toBe("application/x-answer");
    expect(yield* Effect.tryPromise(() => response.bytes())).toEqual(answered);
  })
);

it.effect("accepts a response of 1 MiB and refuses one byte more", () =>
  Effect.gen(function* () {
    const port = yield* serve(
      (request) => new Response(new Uint8Array(Number(new URL(request.url).pathname.slice(1))))
    );

    const largest = yield* get(port, "/1048576");
    expect((yield* Effect.tryPromise(() => largest.bytes())).byteLength).toBe(1_048_576);
    expect(yield* Effect.flip(get(port, "/1048577"))).toMatchObject({
      cause: { name: "WorkerdResponseTooLarge", maximumBytes: 1_048_576 },
    });
  })
);

it.effect.each(["headers", "body"] as const)(
  "ends a request that stalls in its %s when the caller aborts",
  (phase) =>
    Effect.gen(function* () {
      const server = yield* stallingServer(phase);
      const caller = newCaller();
      const pending = yield* Effect.forkChild(get(server.port, "/", caller.signal));
      yield* server.stalled;
      caller.abort();

      expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true);
      yield* server.released;
    })
);

it.effect.each(["headers", "body"] as const)(
  "gives a request that stalls in its %s 30 seconds",
  (phase) =>
    Effect.gen(function* () {
      yield* fakeTimers;
      const server = yield* stallingServer(phase);
      const pending = yield* Effect.forkChild(get(server.port).pipe(Effect.flip));
      yield* server.stalled;
      yield* Effect.tryPromise(() => vi.advanceTimersByTimeAsync(29_999));
      expect(pending.pollUnsafe()).toBeUndefined();
      yield* Effect.tryPromise(() => vi.advanceTimersByTimeAsync(1));

      expect(yield* Fiber.join(pending)).toMatchObject({
        cause: { name: "TimeoutError" },
      });
      yield* server.released;
    })
);

it.effect("returns the debugger URL of the first inspector target", () =>
  Effect.gen(function* () {
    const port = yield* serve((request) =>
      Response.json(
        new URL(request.url).pathname === "/json"
          ? [{ webSocketDebuggerUrl: "ws://first" }, { webSocketDebuggerUrl: "ws://second" }]
          : []
      )
    );

    expect(yield* inspectorTarget({ port, signal: Option.none() })).toBe("ws://first");
  })
);

const answering = (body: ReadableStream | string): typeof fetch =>
  Object.assign(() => Promise.resolve(new Response(body)), { preconnect: fetch.preconnect });

layer(
  ProofHttpLive.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, answering("built with the layer")))
  )
)((it) => {
  it.effect("uses the Fetch of the request and releases a body it leaves unread", () =>
    Effect.gen(function* () {
      let cancelled = false;

      const body = new ReadableStream({
        cancel: (): Promise<void> => {
          cancelled = true;

          return never;
        },
      });

      const client = HttpClient.withScope(yield* HttpClient.HttpClient);

      yield* client
        .get("http://127.0.0.1/")
        .pipe(Effect.scoped, Effect.provideService(FetchHttpClient.Fetch, answering(body)));

      expect({ cancelled, locked: body.locked }).toEqual({ cancelled: true, locked: false });
    })
  );
});
