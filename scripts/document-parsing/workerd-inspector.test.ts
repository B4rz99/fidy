import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { heapUsage, profileWorkerRequest } from "./workerd-inspector";

const Command = Schema.fromJsonString(Schema.Struct({ id: Schema.Finite, method: Schema.String }));

const profile = {
  nodes: [
    { id: 1, callFrame: { functionName: "(idle)" } },
    { id: 2, callFrame: { functionName: "parse" } },
  ],
  samples: [1, 2, 2],
  timeDeltas: [1000, 2000, 3500],
};

const missingProfile: unknown = expect.stringContaining(`["result"]["profile"]`);

const malformedProfile: unknown = expect.objectContaining({ message: missingProfile });

const profilerReady = { "Profiler.enable": {}, "Profiler.start": {} };

const startInspector = Effect.fnUntraced(function* (
  results: Readonly<Record<string, Schema.Json>>,
  closesOn = ""
) {
  const silent = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<void>();

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request, upgrading) =>
          upgrading.upgrade(request) ? undefined : new Response(null, { status: 400 }),
        websocket: {
          message: (socket, message): void => {
            const { id, method } = Schema.decodeUnknownSync(Command)(message);

            if (method === closesOn) socket.close();
            else if (method in results) {
              socket.send(JSON.stringify({ id, result: results[method] }));
            } else silent.resolve(method);
          },
          close: (): void => closed.resolve(),
        },
      })
    ),
    (running) => Effect.tryPromise(() => running.stop(true)).pipe(Effect.orDie)
  );

  return {
    debuggerUrl: `ws://127.0.0.1:${server.port}/`,
    silent: Effect.tryPromise(() => silent.promise),
    closed: Effect.tryPromise(() => closed.promise),
  };
});

const newCaller = (): AbortController => new AbortController();

type TrackedResponse = Readonly<{ response: Response; cancelled: () => boolean }>;

const trackedResponse = (): TrackedResponse => {
  let cancelled = false;

  const response = new Response(
    new ReadableStream({
      cancel: (): Promise<void> => {
        cancelled = true;

        return Promise.withResolvers<void>().promise;
      },
    })
  );

  return { response, cancelled: () => cancelled };
};

type TrackedRequest = Readonly<{
  sendRequest: (signal: AbortSignal) => Promise<Response>;
  sent: Promise<void>;
  aborted: () => ReadonlyArray<boolean>;
}>;

const trackedRequest = (response: Promise<Response>): TrackedRequest => {
  const signals: Array<AbortSignal> = [];
  const sent = Promise.withResolvers<void>();

  return {
    sendRequest: (signal): Promise<Response> => {
      signals.push(signal);
      sent.resolve();

      return response;
    },
    sent: sent.promise,
    aborted: () => signals.map((signal) => signal.aborted),
  };
};

it.effect("gives a silent heap inspection 30 seconds", () =>
  Effect.gen(function* () {
    const inspector = yield* startInspector({});

    const failing = yield* heapUsage({
      debuggerUrl: inspector.debuggerUrl,
      signal: Option.none(),
    }).pipe(Effect.flip, Effect.forkChild);

    expect(yield* inspector.silent).toBe("Runtime.getHeapUsage");
    yield* TestClock.adjust("29999 millis");
    expect(failing.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 millis");

    const failure = yield* Fiber.join(failing);
    expect(failure._tag).toBe("InspectorIoError");
    expect(Cause.isTimeoutError(failure.cause)).toBe(true);
    yield* inspector.closed;
  })
);

it.effect("gives a silent profile 30 seconds and releases its request", () =>
  Effect.gen(function* () {
    const inspector = yield* startInspector(profilerReady);
    const { response, cancelled } = trackedResponse();
    const request = trackedRequest(Promise.resolve(response));

    const failing = yield* profileWorkerRequest({
      debuggerUrl: inspector.debuggerUrl,
      sendRequest: request.sendRequest,
      signal: Option.none(),
    }).pipe(Effect.flip, Effect.forkChild);

    expect(yield* inspector.silent).toBe("Profiler.stop");
    yield* TestClock.adjust("29999 millis");
    expect([request.aborted(), cancelled()]).toEqual([[false], false]);
    yield* TestClock.adjust("1 millis");

    const failure = yield* Fiber.join(failing);
    expect(failure._tag).toBe("InspectorIoError");
    expect(Cause.isTimeoutError(failure.cause)).toBe(true);
    expect([request.aborted(), cancelled()]).toEqual([[true], true]);
    yield* inspector.closed;
  })
);

it.effect("cancels a response that arrives after the profile was aborted", () =>
  Effect.gen(function* () {
    const inspector = yield* startInspector(profilerReady);
    const late = Promise.withResolvers<Response>();
    const request = trackedRequest(late.promise);
    const caller = newCaller();

    const failing = yield* profileWorkerRequest({
      debuggerUrl: inspector.debuggerUrl,
      sendRequest: request.sendRequest,
      signal: Option.some(caller.signal),
    }).pipe(Effect.flip, Effect.forkChild);

    yield* Effect.tryPromise(() => request.sent);
    caller.abort();

    expect(yield* Fiber.join(failing)).toMatchObject({
      name: "InspectorIoError",
      cause: { cause: new Error("Worker inspector interrupted") },
    });
    expect(request.aborted()).toEqual([true]);
    yield* inspector.closed;

    const { response, cancelled } = trackedResponse();
    late.resolve(response);
    yield* Effect.tryPromise(() => late.promise);
    expect(cancelled()).toBe(true);
  })
);

it.effect("returns the active CPU time and a response that can still be read", () =>
  Effect.gen(function* () {
    const inspector = yield* startInspector({ ...profilerReady, "Profiler.stop": { profile } });
    const request = trackedRequest(Promise.resolve(new Response("parsed")));

    const { cpuMilliseconds, response } = yield* profileWorkerRequest({
      debuggerUrl: inspector.debuggerUrl,
      sendRequest: request.sendRequest,
      signal: Option.none(),
    });

    yield* inspector.closed;
    expect(cpuMilliseconds).toBe(5.5);
    expect(request.aborted()).toEqual([false]);
    expect(yield* Effect.tryPromise(() => response.text())).toBe("parsed");
  })
);

it.effect("refuses a malformed CPU profile and cancels the response", () =>
  Effect.gen(function* () {
    const inspector = yield* startInspector({ ...profilerReady, "Profiler.stop": {} });
    const { response, cancelled } = trackedResponse();

    const failure = yield* Effect.flip(
      profileWorkerRequest({
        debuggerUrl: inspector.debuggerUrl,
        sendRequest: () => Promise.resolve(response),
        signal: Option.none(),
      })
    );

    expect(failure).toMatchObject({
      name: "InspectorIoError",
      cause: { cause: malformedProfile },
    });
    expect(cancelled()).toBe(true);
  })
);

it.effect("fails when the inspector closes the socket", () =>
  Effect.gen(function* () {
    const { debuggerUrl } = yield* startInspector({}, "Runtime.getHeapUsage");

    expect(yield* Effect.flip(heapUsage({ debuggerUrl, signal: Option.none() }))).toMatchObject({
      name: "InspectorIoError",
      cause: { cause: new Error("Worker inspector disconnected") },
    });
  })
);
