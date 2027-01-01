import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Queue } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { checkDependencyUpdates } from "./check-dependency-updates";

const byteBudget = 64 * 1024 * 1024;

const overBudget = "CheckFailed: Registry response exceeded its byte budget";

const unreadable = (name: string): string =>
  `CheckFailed: Could not read ${name} from the npm registry within the request policy`;

const failureAgainst = (
  respond: (name: string, signal: AbortSignal) => Effect.Effect<Response>
): Effect.Effect<string, boolean> =>
  checkDependencyUpdates.pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request, url, signal) =>
        Effect.map(respond(decodeURIComponent(url.pathname.slice(1)), signal), (response) =>
          HttpClientResponse.fromWeb(request, response)
        )
      )
    ),
    Effect.flip,
    Effect.map(({ _tag, message }) => `${_tag}: ${message}`)
  );

type Pull = (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void>;

const silent: Pull = () => Promise.withResolvers<void>().promise;

const body = (cancel: () => void, pull: Pull): ReadableStream<Uint8Array> =>
  new ReadableStream({ pull, cancel }, { highWaterMark: 0 });

const sendingAfter = (ready: Promise<void>, chunks: ReadonlyArray<Uint8Array>): Pull => {
  const remaining = chunks.values();

  return (controller) =>
    ready.then(() => {
      const next = remaining.next();

      if (next.done === true) controller.close();
      else controller.enqueue(next.value);
    });
};

const invalidText = new Uint8Array(byteBudget).fill(0xff);

const oneByteMore = [invalidText, new Uint8Array(1)];

it.effect.each([
  {
    sent: "one byte more without a length",
    headers: {},
    chunks: oneByteMore,
    reason: overBudget,
    cancelled: 8,
  },
  {
    sent: "one byte more behind a small length",
    headers: { "content-length": "10" },
    chunks: oneByteMore,
    reason: overBudget,
    cancelled: 8,
  },
  {
    sent: "exactly the budget",
    headers: { "content-length": String(byteBudget) },
    chunks: [invalidText],
    reason: "CheckFailed: Registry response contained invalid text",
    cancelled: 7,
  },
])("bounds a response by the bytes received: $sent", ({ headers, chunks, reason, cancelled }) =>
  Effect.gen(function* () {
    const eightOpen = Promise.withResolvers<void>();
    const bodies = { opened: 0, cancelled: 0 };

    const cancel = (): void => {
      bodies.cancelled += 1;
    };

    const failure = yield* failureAgainst(() =>
      Effect.sync(() => {
        bodies.opened += 1;

        if (bodies.opened === 8) eightOpen.resolve();

        return bodies.opened === 1
          ? new Response(body(cancel, sendingAfter(eightOpen.promise, chunks)), { headers })
          : new Response(body(cancel, silent));
      })
    );

    expect(failure).toBe(reason);
    expect(bodies).toStrictEqual({ opened: 8, cancelled });
  })
);

const ignoreCancel = (): void => undefined;

const stillOpen = (signals: ReadonlyArray<AbortSignal>): ReadonlyArray<AbortSignal> =>
  signals.filter(({ aborted }) => !aborted);

it.effect("releases each refused response before the next attempt, and all at the end", () =>
  Effect.gen(function* () {
    const rounds = yield* Effect.forEach([429, 500, 503, 200], (status) =>
      Effect.map(Deferred.make<boolean>(), (complete) => ({ status, complete }))
    );

    const signals: Array<AbortSignal> = [];
    const openAtOnce: Array<number> = [];

    const failure = yield* failureAgainst((_, signal) =>
      Effect.gen(function* () {
        const round = rounds[Math.floor(signals.length / 8)];

        if (round === undefined) return yield* Effect.die("a fifth attempt");
        signals.push(signal);
        openAtOnce.push(stillOpen(signals).length);

        if (signals.length % 8 === 0) yield* Deferred.succeed(round.complete, true);
        yield* Deferred.await(round.complete);

        return new Response(body(ignoreCancel, silent), {
          status: round.status,
          headers: { "content-length": String(byteBudget + 1) },
        });
      })
    );

    expect(failure).toBe(overBudget);
    expect(signals).toHaveLength(32);
    expect(Math.max(...openAtOnce)).toBe(8);
    expect(stillOpen(signals)).toStrictEqual([]);
  })
);

it.effect("gives a silent body 30 seconds, and each of 8 packages 4 attempts", () =>
  Effect.gen(function* () {
    const opened = yield* Queue.unbounded<string>();
    let cancelled = 0;

    const cancel = (): void => {
      cancelled += 1;
    };

    const check = yield* Effect.forkChild(
      failureAgainst((name) =>
        Effect.succeed(
          new Response(
            body(cancel, (controller) => {
              Queue.offerUnsafe(opened, name);

              return silent(controller);
            })
          )
        )
      )
    );

    const round = Effect.gen(function* () {
      const names = yield* Queue.takeN(opened, 8);
      const before = cancelled;
      yield* TestClock.adjust(29_999);
      const early = cancelled - before;
      yield* TestClock.adjust(1);

      return { names: names.toSorted(), early, late: cancelled - before };
    });

    const first = yield* round;
    const later = yield* Effect.all([round, round, round]);
    const failure = yield* Fiber.join(check);

    expect(first).toMatchObject({ early: 0, late: 8 });
    expect(later).toStrictEqual([first, first, first]);
    expect(yield* Queue.size(opened)).toBe(0);
    expect(first.names.map(unreadable)).toContain(failure);
  })
);
