import { expect, layer } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Option, Predicate, Redacted, Schema, Tracer } from "effect";
import { TestClock } from "effect/testing";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { requestLocalConfirmationBridge } from "./native-confirmation-hosts";
import { VerificationHttpLive } from "./verification-http";

const contentMarker = "content-marker";

const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

type TrackedBody = Readonly<{
  stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  drained: Promise<void>;
  state: () => Readonly<{ cancelled: boolean; locked: boolean; unread: number }>;
}>;

const trackedBody = (...chunks: ReadonlyArray<Uint8Array<ArrayBuffer>>): TrackedBody => {
  const pending = [...chunks];
  const drained = Promise.withResolvers<void>();
  const never = Promise.withResolvers<void>().promise;
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull: (controller): Promise<void> => {
        const chunk = pending.shift();

        if (chunk === undefined) {
          drained.resolve();

          return never;
        }

        controller.enqueue(chunk);

        return Promise.resolve();
      },
      cancel: (): Promise<void> => {
        cancelled = true;

        return never;
      },
    },
    { highWaterMark: 0 }
  );

  return {
    stream,
    drained: drained.promise,
    state: () => ({ cancelled, locked: stream.locked, unread: pending.length }),
  };
};

const released = { cancelled: true, locked: false, unread: 0 };

const addressOf = (input: string | URL | Request): string =>
  Predicate.isString(input) || !("url" in input) ? input.toString() : input.url;

type BridgeCall = Readonly<{
  requests: ReadonlyArray<Request>;
  spans: ReadonlyArray<string>;
  reply: Effect.Effect<Readonly<{ note: string }>, Option.Option<unknown>, HttpClient.HttpClient>;
}>;

const callBridge = (
  response: Response,
  path: "/reset" | "/status" | "/finish" = "/status"
): BridgeCall => {
  const requests: Array<Request> = [];
  const spans: Array<string> = [];

  const answer = Object.assign(
    (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      requests.push(new Request(addressOf(input), init));

      return Promise.resolve(response);
    },
    { preconnect: fetch.preconnect }
  );

  const tracer = Tracer.make({
    span: (options) => {
      spans.push(options.name);

      return new Tracer.NativeSpan(options);
    },
  });

  return {
    requests,
    spans,
    reply: requestLocalConfirmationBridge({
      path,
      codec: Schema.Struct({ note: Schema.String }),
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, answer),
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.mapError((failure) => {
        expect(failure.message).toBe("Local fixture bridge unavailable");
        expect(Bun.inspect(failure, { depth: 20 })).not.toContain(contentMarker);

        return Option.map(failure.cause, Redacted.value);
      })
    ),
  };
};

const exceeded = Option.some(
  expect.objectContaining({ message: "Local fixture bridge response exceeded limit" })
);

layer(VerificationHttpLive)((it) => {
  it.effect.each(["/reset", "/status", "/finish"] as const)(
    "asks the loopback bridge for %s without redirects or tracing",
    (path) =>
      Effect.gen(function* () {
        const { requests, spans, reply } = callBridge(Response.json({ note: "ready" }), path);

        expect(yield* reply).toEqual({ note: "ready" });
        expect(
          requests.map(({ method, url, redirect, headers }) => [
            method,
            url,
            redirect,
            headers.get("traceparent"),
          ])
        ).toEqual([["GET", `http://127.0.0.1:19488${path}`, "manual", null]]);
        expect(spans).toEqual([]);
      })
  );

  it.effect("refuses a redirect", () =>
    Effect.gen(function* () {
      const redirect = new Response(contentMarker, {
        status: 302,
        headers: { location: "http://127.0.0.1:19488/reset" },
      });

      expect(yield* Effect.flip(callBridge(redirect).reply)).toEqual(
        Option.some(expect.objectContaining({ message: "Local fixture bridge refused" }))
      );
    })
  );

  it.effect("accepts a response of 64 KiB and refuses one byte more", () =>
    Effect.gen(function* () {
      const largest = encode(`{"note":"${contentMarker}"}`.padEnd(65_536));
      const accepted = new Response(largest, { headers: { "content-length": "65536" } });
      expect(yield* callBridge(accepted).reply).toEqual({ note: contentMarker });

      const streamed = trackedBody(largest, encode(" "), encode(" "));
      const overflow = callBridge(new Response(streamed.stream));
      expect(yield* Effect.flip(overflow.reply)).toEqual(exceeded);
      expect(streamed.state()).toEqual({ ...released, unread: 1 });

      const declared = trackedBody(encode(contentMarker));

      const early = callBridge(
        new Response(declared.stream, { headers: { "content-length": "65537" } })
      );

      expect(yield* Effect.flip(early.reply)).toEqual(exceeded);
      expect(declared.state()).toEqual({ ...released, unread: 1 });
    })
  );

  it.effect.each([contentMarker, JSON.stringify({ note: [contentMarker] })])(
    "hides the malformed response %s",
    (body) =>
      Effect.gen(function* () {
        const cause = yield* Effect.flip(callBridge(new Response(body)).reply);
        expect(Option.exists(cause, Schema.isSchemaError)).toBe(true);
      })
  );

  it.effect("gives a stalled response 10 seconds", () =>
    Effect.gen(function* () {
      const body = trackedBody();

      const failing = yield* callBridge(new Response(body.stream)).reply.pipe(
        Effect.flip,
        Effect.forkChild
      );

      yield* Effect.tryPromise(() => body.drained);
      yield* TestClock.adjust("9999 millis");
      expect(body.state()).toEqual({ cancelled: false, locked: true, unread: 0 });
      yield* TestClock.adjust("1 millis");

      expect(Option.exists(yield* Fiber.join(failing), Cause.isTimeoutError)).toBe(true);
      expect(body.state()).toEqual(released);
    })
  );

  it.effect("ends an interrupted request as an interruption", () =>
    Effect.gen(function* () {
      const body = trackedBody();
      const asking = yield* Effect.forkChild(callBridge(new Response(body.stream)).reply);
      yield* Effect.tryPromise(() => body.drained);
      yield* Fiber.interrupt(asking);

      const exit = yield* Fiber.await(asking);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(body.state()).toEqual(released);
    })
  );
});
