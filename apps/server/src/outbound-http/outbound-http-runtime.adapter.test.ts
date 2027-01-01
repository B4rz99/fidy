import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient, Headers } from "effect/http";
import { BancolombiaSandboxHttpRequest, OutboundHttpFailure } from "./declarations";
import { BancolombiaSandboxHttp } from "./operations";
import { OutboundHttpLive } from "./outbound-http-runtime";

const limit = 65_536;

type NativeBody = Readonly<{
  response: Response;
  pulling: Deferred.Deferred<void>;
  cancelled: () => boolean;
}>;

const nativeBody = (
  chunks: ReadonlyArray<unknown>,
  end: "closes" | "hangs",
  init: ResponseInit = {}
): NativeBody => {
  const pulling = Deferred.makeUnsafe<void>();
  const pending = chunks.values();
  let cancelled = false;

  const body = new ReadableStream<unknown>(
    {
      pull: (controller): void => {
        const next = pending.next();

        if (next.done !== true) controller.enqueue(next.value);
        else if (end === "closes") controller.close();
        else Deferred.doneUnsafe(pulling, Effect.void);
      },
      cancel: (): Promise<void> => {
        cancelled = true;

        return Promise.withResolvers<void>().promise;
      },
    },
    { highWaterMark: 0 }
  );

  return { response: new Response(body, init), pulling, cancelled: () => cancelled };
};

const fetching = (respond: () => Promise<Response>): typeof fetch =>
  Object.assign(respond, { preconnect: (): void => undefined });

const discover = Effect.fnUntraced(function* (native: typeof fetch, captured: typeof fetch) {
  const context = yield* Layer.build(OutboundHttpLive).pipe(
    Effect.provideService(FetchHttpClient.Fetch, captured)
  );

  return yield* BancolombiaSandboxHttp.make.pipe(
    Effect.flatMap((service) => service.execute(BancolombiaSandboxHttpRequest.Discovery())),
    Effect.provideContext(context),
    Effect.provideService(FetchHttpClient.Fetch, native)
  );
});

const unused = fetching(() => Promise.reject(new Error("unexpected Fetch")));

const receive = (response: Response): ReturnType<typeof discover> =>
  discover(
    fetching(() => Promise.resolve(response)),
    unused
  );

const failure = (reason: OutboundHttpFailure["reason"]): OutboundHttpFailure =>
  new OutboundHttpFailure({
    reason,
    responseStatus: Option.some(200),
    responseHeaders: Headers.empty,
  });

it.effect.each([
  {
    refused: "a declared overflow",
    chunks: [],
    init: { headers: { "content-length": String(limit + 1) } },
    expected: failure("response-too-large"),
  },
  {
    refused: "a streamed overflow",
    chunks: [new Uint8Array(limit), new Uint8Array(1)],
    init: {},
    expected: failure("response-too-large"),
  },
  {
    refused: "a chunk that is not bytes",
    chunks: ["text"],
    init: {},
    expected: failure("response-body-failed"),
  },
])(
  "releases the native body on $refused although its cancellation never settles",
  ({ chunks, init, expected }) =>
    Effect.gen(function* () {
      const native = nativeBody(chunks, "hangs", init);

      expect(yield* receive(native.response).pipe(Effect.flip)).toStrictEqual(expected);
      expect(native.cancelled()).toBe(true);
      expect(native.response.body?.locked).toBe(false);
    })
);

it.effect("releases a stalled native body when the call times out", () =>
  Effect.gen(function* () {
    const native = nativeBody([], "hangs");
    const fiber = yield* receive(native.response).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(native.pulling);
    yield* TestClock.adjust("10 seconds");

    expect(Cause.isTimeoutError(yield* Fiber.join(fiber))).toBe(true);
    expect(native.cancelled()).toBe(true);
    expect(native.response.body?.locked).toBe(false);
  })
);

it.effect("releases a stalled native body when the caller is interrupted", () =>
  Effect.gen(function* () {
    const native = nativeBody([], "hangs");
    const fiber = yield* Effect.forkChild(receive(native.response));
    yield* Deferred.await(native.pulling);
    yield* Fiber.interrupt(fiber);

    expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
    expect(native.cancelled()).toBe(true);
    expect(native.response.body?.locked).toBe(false);
  })
);

it.effect("releases a native body that arrives after the caller was interrupted", () =>
  Effect.gen(function* () {
    const native = nativeBody([], "hangs");
    const requested = yield* Deferred.make<void>();
    const arrival = Promise.withResolvers<Response>();

    const fiber = yield* Effect.forkChild(
      discover(
        fetching(() => {
          Deferred.doneUnsafe(requested, Effect.void);

          return arrival.promise;
        }),
        unused
      )
    );

    yield* Deferred.await(requested);
    yield* Fiber.interrupt(fiber);
    arrival.resolve(native.response);
    yield* Effect.tryPromise(() => arrival.promise);

    expect(native.cancelled()).toBe(true);
    expect(native.response.body?.locked).toBe(false);
  })
);

it.effect.each([204, 205, 304])(
  "returns empty bytes and cancels an unexpected body on status %i",
  (status) =>
    Effect.gen(function* () {
      const native = nativeBody([Uint8Array.of(1)], "hangs");
      Object.defineProperty(native.response, "status", { value: status });

      expect(yield* receive(native.response)).toStrictEqual({
        status,
        headers: Headers.empty,
        body: new Uint8Array(0),
      });
      expect(native.cancelled()).toBe(true);
      expect(native.response.body?.locked).toBe(false);
    })
);

it.effect("reads and releases the body of the Fetch supplied by the request", () =>
  Effect.gen(function* () {
    const native = nativeBody([Uint8Array.of(1, 2), Uint8Array.of(3)], "closes", { status: 201 });

    expect(yield* receive(native.response)).toStrictEqual({
      status: 201,
      headers: Headers.empty,
      body: Uint8Array.of(1, 2, 3),
    });
    expect(native.cancelled()).toBe(false);
    expect(native.response.body?.locked).toBe(false);
  })
);
