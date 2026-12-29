import { it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import {
  awaitRequestAbort,
  boundedJsonBody,
  collectBoundedRequestBody,
  readBoundedRequestBody,
} from "./http";
import {
  BoundedBodyReadFailed,
  RequestBodyCapacityExceeded,
  RequestBodyDeadlineExceeded,
  RequestBodyPolicy,
} from "./http-contract";

const deadline = 50;

const policyFor = (maximumBytes: number): RequestBodyPolicy =>
  Schema.decodeSync(RequestBodyPolicy)({ maximumBytes, deadlineMilliseconds: deadline });

const never = (): Promise<void> => Promise.withResolvers<void>().promise;

type Incoming = Readonly<{
  chunks: ReadonlyArray<ReadonlyArray<number>>;
  ends: boolean;
  type: string;
}>;

const makeAbortController = (): AbortController => new AbortController();

const incoming = Effect.fn(function* ({
  chunks,
  ends = false,
  type = "",
}: Pick<Incoming, "chunks"> & Partial<Incoming>) {
  const controller = makeAbortController();
  const stalled = yield* Deferred.make<void>();
  const cancelled = vi.fn(never);
  const seen = { pulls: 0 };

  const body = new ReadableStream<Uint8Array>(
    {
      pull: (stream): Promise<void> => {
        const chunk = chunks[seen.pulls];
        seen.pulls += 1;

        if (chunk !== undefined) {
          stream.enqueue(Uint8Array.from(chunk));

          return Promise.resolve();
        }

        if (!ends) {
          Deferred.doneUnsafe(stalled, Effect.void);

          return never();
        }

        stream.close();

        return Promise.resolve();
      },
      cancel: cancelled,
    },
    { highWaterMark: 0 }
  );

  const request = new Request("https://api.fidyapp.com/body", {
    method: "POST",
    body,
    signal: controller.signal,
    headers: type === "" ? {} : { "content-type": type },
  });

  return {
    request,
    body,
    seen,
    cancelled,
    abort: (): void => controller.abort(),
    stalled: Deferred.await(stalled),
  };
});

const Named = Schema.Struct({ name: Schema.String });

const named = [...new TextEncoder().encode('{"name":"a"}')];

const readName = (request: Request): Effect.Effect<Option.Option<typeof Named.Type>> =>
  boundedJsonBody({ request, policy: policyFor(named.length), schema: Named });

it.effect.each([
  { cancellation: "never settles", cancel: never },
  { cancellation: "rejects", cancel: (): Promise<void> => Promise.reject(new Error("refused")) },
  {
    cancellation: "throws",
    cancel: (): Promise<void> => {
      throw new Error("refused");
    },
  },
])("ends an aborted read in an interruption when the cancel $cancellation", ({ cancel }) =>
  Effect.gen(function* () {
    const cancelReader = vi
      .spyOn(ReadableStreamDefaultReader.prototype, "cancel")
      .mockImplementation(cancel);

    const { request, body, abort, stalled } = yield* incoming({ chunks: [[1]] });
    const fiber = yield* Effect.forkScoped(readBoundedRequestBody(request, policyFor(4)));
    yield* stalled;
    abort();
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(cancelReader).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  })
);

it.effect("gives no JSON value at the deadline of the Effect Clock", () =>
  Effect.gen(function* () {
    const { request, body, cancelled, stalled } = yield* incoming({
      chunks: [named],
      type: "application/json",
    });

    const fiber = yield* Effect.forkScoped(readName(request));
    yield* stalled;
    yield* TestClock.adjust(deadline - 1);
    expect(cancelled).not.toHaveBeenCalled();
    yield* TestClock.adjust(1);
    expect(Option.isNone(yield* Fiber.join(fiber))).toBe(true);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  })
);

it.effect.each([
  { content: "a value of exactly the byte limit", bytes: named, value: { name: "a" } },
  { content: "invalid UTF-8", bytes: named.with(9, 0xff) },
  { content: "invalid JSON", bytes: named.slice(0, -1) },
  { content: "a refused value", bytes: [...new TextEncoder().encode('{"name":1}')] },
  { content: "a body over the byte limit", bytes: [...named, 0x20] },
])("reads JSON from $content and unlocks the body", ({ bytes, value }) =>
  Effect.gen(function* () {
    const { request, body } = yield* incoming({
      chunks: [bytes],
      ends: true,
      type: "application/json",
    });

    expect(Option.getOrUndefined(yield* readName(request))).toEqual(value);
    expect(body.locked).toBe(false);
  })
);

it.effect.each([
  { type: "Application/JSON", value: { name: "a" }, pulls: 2 },
  { type: "application/json; charset=utf-8", value: { name: "a" }, pulls: 2 },
  ...["text/plain", "application/json-invalid", "application/problem+json", ""].map((type) => ({
    type,
    value: undefined,
    pulls: 0,
  })),
])("pulls a '$type' body $pulls times to read JSON", ({ type, value, pulls }) =>
  Effect.gen(function* () {
    const { request, seen } = yield* incoming({ chunks: [named], ends: true, type });
    expect(Option.getOrUndefined(yield* readName(request))).toEqual(value);
    expect(seen.pulls).toBe(pulls);
  })
);

it.effect("reports a request aborted before anyone listened", () =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(awaitRequestAbort({ signal: AbortSignal.abort() }));
    expect(exit).toStrictEqual(Exit.fail(new BoundedBodyReadFailed({ reason: "cancelled" })));
  })
);

it.effect.each([
  { reason: "resource-limit", chunks: [[1, 2, 3]], aborts: false },
  { reason: "cancelled", chunks: [[1]], aborts: true },
] as const)("releases a document body refused as $reason", ({ reason, chunks, aborts }) =>
  Effect.gen(function* () {
    const { request, body, cancelled, abort, stalled } = yield* incoming({ chunks });
    const fiber = yield* Effect.forkScoped(collectBoundedRequestBody(request, 2));

    if (aborts) {
      yield* stalled;
      abort();
    }

    expect(yield* fiber.pipe(Fiber.join, Effect.flip)).toStrictEqual(
      new BoundedBodyReadFailed({ reason })
    );
    expect(cancelled).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  })
);

it("rejects a body policy without a positive deadline or a finite limit", () => {
  const accepts = (policy: typeof RequestBodyPolicy.Encoded): boolean =>
    Option.isSome(Schema.decodeOption(RequestBodyPolicy)(policy));

  expect(accepts({ maximumBytes: 1, deadlineMilliseconds: 1 })).toBe(true);
  expect(accepts({ maximumBytes: 1, deadlineMilliseconds: 0 })).toBe(false);
  expect(accepts({ maximumBytes: Number.POSITIVE_INFINITY, deadlineMilliseconds: 1 })).toBe(false);
  expect(accepts({ maximumBytes: Number.NaN, deadlineMilliseconds: 1 })).toBe(false);
});

it.effect("returns a body of exactly the limit and stops at the first chunk over it", () =>
  Effect.gen(function* () {
    const exact = yield* incoming({
      chunks: [
        [1, 2],
        [3, 4, 5],
      ],
      ends: true,
    });

    expect([...(yield* readBoundedRequestBody(exact.request, policyFor(5)))]).toEqual([
      1, 2, 3, 4, 5,
    ]);

    const over = yield* incoming({ chunks: [[1, 2], [3, 4, 5, 6], [7]] });
    expect(yield* Effect.flip(readBoundedRequestBody(over.request, policyFor(5)))).toStrictEqual(
      new RequestBodyCapacityExceeded()
    );
    expect(over.cancelled).toHaveBeenCalledOnce();
    expect(over.seen.pulls).toBe(2);
  })
);

it.effect.each([{ chunks: [] }, { chunks: [[1]] }])(
  "fails a body that stalls after $chunks.length chunks at the deadline",
  ({ chunks }) =>
    Effect.gen(function* () {
      const { request, body, cancelled, stalled } = yield* incoming({ chunks });
      const fiber = yield* Effect.forkScoped(readBoundedRequestBody(request, policyFor(4)));
      yield* stalled;
      yield* TestClock.adjust(deadline - 1);
      expect(cancelled).not.toHaveBeenCalled();
      yield* TestClock.adjust(1);
      expect(yield* fiber.pipe(Fiber.join, Effect.flip)).toStrictEqual(
        new RequestBodyDeadlineExceeded()
      );
      expect(cancelled).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    })
);
