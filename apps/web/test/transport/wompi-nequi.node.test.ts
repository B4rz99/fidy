import { NequiAuthorizationFailed, withApprovedNequiWithWompi } from "@/transport/wompi-nequi";
import { it } from "@effect/vitest";
import { Cause, Clock, Data, Duration, Effect, Exit, Fiber, Queue, Redacted, Result } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import { type Mock, expect, vi } from "vitest";

class SubmissionFailed extends Data.TaggedError("SubmissionFailed")<{ readonly step: string }> {}

type Answer = (signal: AbortSignal) => Promise<Response>;

const token = "nequi_test_token-1";

const pauseMillis = 3_000;

const failed = (
  reason: NequiAuthorizationFailed["reason"]
): Exit.Exit<never, NequiAuthorizationFailed> =>
  Exit.fail(new NequiAuthorizationFailed({ reason }));

const unsettled = <A>(): Promise<A> => Promise.withResolvers<A>().promise;

const isWiped = (secret: Redacted.Redacted<string>): boolean =>
  Result.isFailure(Result.try(() => Redacted.value(secret)));

const replyText = (status: string, id = token): string => JSON.stringify({ data: { id, status } });

const answers =
  (...reply: ConstructorParameters<typeof Response>): Answer =>
  () =>
    Promise.resolve(new Response(...reply));

const replies = (status: string, id = token): Answer => answers(replyText(status, id));

const refuses = (status: number): Answer => answers(replyText("APPROVED"), { status });

const never: Answer = () => unsettled();

const oversized = answers(replyText("APPROVED").padEnd(16_385, " "));

type BlockedBody = Readonly<{
  answer: Answer;
  cancel: Mock<() => Promise<void>>;
  locked: () => boolean;
  reading: Promise<void>;
}>;

const blockedBody = (whenCancelled = unsettled<void>, status = 200): BlockedBody => {
  const reading = Promise.withResolvers<void>();
  const cancel = vi.fn(whenCancelled);

  const pull = (): Promise<void> => {
    reading.resolve();

    return unsettled();
  };

  const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
  const answer = answers(stream, { status });

  return { answer, cancel, locked: () => stream.locked, reading: reading.promise };
};

const expectReleased = ({ cancel, locked }: BlockedBody): void => {
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(locked()).toBe(false);
};

const cutOff: Answer = (signal) =>
  answers(
    new ReadableStream({
      pull: (controller): void => controller.error(new Error("connection lost")),
    })
  )(signal);

const rejecting = (): Promise<never> => Promise.reject(new Error("private detail"));

const transientFailures: ReadonlyArray<readonly [string, Answer, string, number]> = [
  ["a rejected request", rejecting, "transport", 1],
  ["an unanswered request", never, "timeout", 15_000],
  ["a body cut off", cutOff, "transport", 1],
  ["status 408", refuses(408), "408", 1],
  ["status 429", refuses(429), "429", 1],
  ["status 500", refuses(500), "5xx", 1],
  ["status 503", refuses(503), "5xx", 1],
];

const toleratedRecord = (error: string): ReadonlyArray<unknown> => [
  "fidy.browser.transport",
  {
    component: "browser",
    operation: "browser.transport",
    boundary: "wompi-nequi-status",
    outcome: "tolerated",
    error,
  },
];

type AuthorizationExit = Exit.Exit<string, NequiAuthorizationFailed | SubmissionFailed>;

type Fields = Partial<
  Readonly<{
    publicKey: string;
    phoneNumber: string;
    consume: (token: Redacted.Redacted<string>) => Effect.Effect<string, SubmissionFailed>;
    onCallback: () => void;
  }>
>;

const authorize = Effect.fnUntraced(function* (
  replyWith: ReadonlyArray<Answer>,
  {
    publicKey = "pub_test_key",
    phoneNumber = "3001234567",
    consume = (borrowed): Effect.Effect<string> =>
      Effect.sync(() => `submitted ${Redacted.value(borrowed)}`),
    onCallback = (): void => {},
  }: Fields = {}
) {
  const clock = yield* Clock.Clock;
  const asked = yield* Queue.unbounded<void>();
  const paused = yield* Queue.unbounded<void>();
  const requests: Array<Readonly<{ url: string; init: RequestInit }>> = [];
  const signals: Array<AbortSignal> = [];
  const borrowed: Array<Redacted.Redacted<string>> = [];
  const phone = Redacted.make(phoneNumber);
  const called = { clearPhone: 0, awaiting: 0 };
  let ahead = 0;
  const now = (): number => clock.currentTimeMillisUnsafe() + ahead;

  const count = (callback: keyof typeof called) => (): void => {
    called[callback] += 1;
    onCallback();
  };

  const fiber = yield* withApprovedNequiWithWompi(
    {
      publicKey,
      phoneNumber: phone,
      fetchImplementation: (url, { signal, ...init } = {}): Promise<Response> => {
        const current = signal ?? AbortSignal.abort();
        signals.push(current);
        const index = requests.push({ url: String(url), init }) - 1;
        Queue.offerUnsafe(asked, undefined);

        return (replyWith[index] ?? replyWith.at(-1) ?? never)(current);
      },
      clearPhone: count("clearPhone"),
      onAwaiting: count("awaiting"),
    },
    (approved) =>
      Effect.suspend(() => {
        borrowed.push(approved);

        return consume(approved);
      })
  ).pipe(
    Effect.provideService(Clock.Clock, {
      ...clock,
      currentTimeMillisUnsafe: now,
      currentTimeMillis: Effect.sync(now),
      sleep: (duration) =>
        Duration.toMillis(duration) === pauseMillis
          ? Effect.andThen(Queue.offer(paused, undefined), clock.sleep(duration))
          : clock.sleep(duration),
    }),
    Effect.forkScoped
  );

  return {
    requests,
    signalOf: (request: number): AbortSignal =>
      signals[request - 1] ?? AbortSignal.abort("never requested"),
    borrowed,
    asked: Queue.take(asked),
    nextRead: Effect.andThen(Queue.take(paused), TestClock.adjust(pauseMillis)),
    advanceClockAlone: (milliseconds: number): void => {
      ahead = milliseconds;
    },
    runsUntil: (duration: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* TestClock.adjust(duration - 1);

        expect(fiber.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust(1);
      }),
    interrupt: Fiber.interrupt(fiber),
    end: Fiber.await(fiber).pipe(
      Effect.map((exit) => ({
        exit,
        requests: requests.length,
        awaiting: called.awaiting,
        uses: borrowed.length,
        tokenWiped: borrowed.every(isWiped),
        phoneCleared: called.clearPhone,
        phoneWiped: isWiped(phone),
      }))
    ),
  };
});

const unused = { awaiting: 0, uses: 0, tokenWiped: true, phoneCleared: 1, phoneWiped: true };

const submitted: AuthorizationExit = Exit.succeed(`submitted ${token}`);

const isInterruption = (exit: AuthorizationExit): boolean =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);

it.effect.each([
  { input: "a public key of no environment", fields: { publicKey: "pub_stage_key" } },
  { input: "a phone number that is no mobile", fields: { phoneNumber: "2001234567" } },
  { input: "a phone number that is too short", fields: { phoneNumber: "300123456" } },
  { input: "a phone number that is too long", fields: { phoneNumber: "30012345678" } },
])("refuses $input before any request", ({ fields }) =>
  Effect.gen(function* () {
    const run = yield* authorize([replies("APPROVED")], fields);

    expect(yield* run.end).toStrictEqual({ ...unused, exit: failed("unavailable"), requests: 0 });
  })
);

const requestInit = {
  headers: { authorization: "Bearer pub_test_key", "content-type": "application/json" },
  credentials: "omit",
  redirect: "manual",
  cache: "no-store",
  referrerPolicy: "no-referrer",
};

it.effect.each([
  { environment: "test", origin: "https://sandbox.wompi.co" },
  { environment: "prod", origin: "https://production.wompi.co" },
])("hands an immediately approved $environment token to its consumer", (example) =>
  Effect.gen(function* () {
    const { environment, origin } = example;
    const approved = `nequi_${environment}_token-1`;
    const publicKey = `pub_${environment}_key`;
    const run = yield* authorize([replies("APPROVED", approved)], { publicKey });
    const exit = Exit.succeed(`submitted ${approved}`);

    expect(yield* run.end).toStrictEqual({ ...unused, exit, requests: 1, uses: 1 });
    expect(run.requests).toStrictEqual([
      {
        url: `${origin}/v1/tokens/nequi`,
        init: {
          ...requestInit,
          method: "POST",
          headers: { ...requestInit.headers, authorization: `Bearer ${publicKey}` },
          body: `{"phone_number":"3001234567"}`,
        },
      },
    ]);
  })
);

const refusedReplies: ReadonlyArray<readonly [string, "declined" | "unavailable", Answer]> = [
  ["DECLINED", "declined", replies("DECLINED")],
  ["ERROR", "unavailable", replies("ERROR")],
  ["an unknown status", "unavailable", replies("VOIDED")],
  ["a production token", "unavailable", replies("APPROVED", "nequi_prod_token-1")],
  ["invalid JSON", "unavailable", answers("{private")],
  ["a body over 16,384 bytes", "unavailable", oversized],
  ["status 403 with a body", "unavailable", refuses(403)],
  ["status 403 without a body", "unavailable", answers(null, { status: 403 })],
];

it.effect.each(refusedReplies)("answers a first reply of %s only with: %s", ([, reason, answer]) =>
  Effect.gen(function* () {
    const run = yield* authorize([answer]);

    expect(yield* run.end).toStrictEqual({ ...unused, exit: failed(reason), requests: 1 });
  })
);

it.effect.each([
  { status: 422, cancellation: "never settles", cancel: unsettled<void> },
  { status: 403, cancellation: "rejects", cancel: rejecting },
])("refuses status $status although its body cancellation $cancellation", ({ status, cancel }) =>
  Effect.gen(function* () {
    const body = blockedBody(cancel, status);
    const run = yield* authorize([body.answer]);

    expect(yield* run.end).toStrictEqual({ ...unused, exit: failed("unavailable"), requests: 1 });
    expectReleased(body);
  })
);

const statusReplies: ReadonlyArray<readonly [string, Answer, AuthorizationExit, number]> = [
  ["APPROVED", replies("APPROVED"), submitted, 1],
  ["DECLINED", replies("DECLINED"), failed("declined"), 0],
  ["ERROR", replies("ERROR"), failed("unavailable"), 0],
  ["another token", replies("APPROVED", "nequi_test_token-2"), failed("unavailable"), 0],
  ["a body over 16,384 bytes", oversized, failed("unavailable"), 0],
  ["status 404", refuses(404), failed("unavailable"), 0],
  ["a redirect", refuses(302), failed("unavailable"), 0],
];

it.effect.each(statusReplies)(
  "reads the status three seconds after PENDING and ends on %s",
  ([, answer, exit, uses]) =>
    Effect.gen(function* () {
      const run = yield* authorize([replies("PENDING"), answer]);
      yield* run.nextRead;

      expect(yield* run.end).toStrictEqual({ ...unused, exit, requests: 2, awaiting: 1, uses });
      expect(run.requests[1]).toStrictEqual({
        url: `https://sandbox.wompi.co/v1/tokens/nequi/${token}`,
        init: { ...requestInit, method: "GET" },
      });
    })
);

it.effect.each(transientFailures)(
  "tolerates and records %s while reading the status",
  ([, answer, error, lasts]) =>
    Effect.gen(function* () {
      const run = yield* authorize([replies("PENDING"), answer, replies("APPROVED")]);
      yield* run.asked;
      yield* run.nextRead;
      yield* run.asked;
      yield* TestClock.adjust(lasts);
      yield* run.nextRead;
      const end = { ...unused, exit: submitted, requests: 3, awaiting: 1, uses: 1 };

      expect(yield* run.end).toStrictEqual(end);
      expect(yield* TestConsole.infoLines).toStrictEqual(toleratedRecord(error));
    })
);

it.effect.each(transientFailures)(
  "never repeats the first request after %s",
  ([, answer, error, lasts]) =>
    Effect.gen(function* () {
      const run = yield* authorize([answer, replies("APPROVED")]);
      yield* run.asked;
      yield* TestClock.adjust(lasts - 1);

      expect(run.signalOf(1).aborted).toBe(false);

      yield* TestClock.adjust(1);

      expect(yield* run.end).toStrictEqual({ ...unused, exit: failed("unavailable"), requests: 1 });
      expect(run.signalOf(1).aborted).toBe(error === "timeout");
      expect(yield* TestConsole.infoLines).toStrictEqual([]);
    })
);

const pending = replies("PENDING");

it.effect.each([
  { reads: "stay PENDING", read: pending, last: pending, error: [], approved: 0 },
  { reads: "end APPROVED", read: pending, last: replies("APPROVED"), error: [], approved: 1 },
  { reads: "keep failing", read: refuses(503), last: refuses(503), error: ["5xx"], approved: 0 },
])("allows 100 requests in five minutes when status reads $reads", (example) =>
  Effect.gen(function* () {
    const reads = Array.from({ length: 98 }, () => example.read);
    const run = yield* authorize([pending, ...reads, example.last]);
    yield* run.nextRead.pipe(Effect.repeat({ times: 98 }));

    if (example.approved === 0) yield* run.runsUntil(pauseMillis);

    const exit = example.approved === 1 ? submitted : failed("expired");
    const end = { ...unused, exit, requests: 100, awaiting: 1, uses: example.approved };

    const records = example.error.flatMap((error) =>
      Array.from({ length: 99 }, () => toleratedRecord(error)).flat()
    );

    expect(yield* run.end).toStrictEqual(end);
    expect(yield* TestConsole.infoLines).toStrictEqual(records);
  })
);

it.effect("counts a slow first request toward the five minutes and aborts the last read", () =>
  Effect.gen(function* () {
    const first = Promise.withResolvers<Response>();
    const slow: Answer = () => first.promise;
    const run = yield* authorize([slow, ...Array.from({ length: 95 }, () => pending), never]);
    yield* run.asked;
    yield* TestClock.adjust("10 seconds");
    first.resolve(new Response(replyText("PENDING")));
    yield* run.nextRead.pipe(Effect.repeat({ times: 95 }));

    expect(run.signalOf(97).aborted).toBe(false);

    yield* run.runsUntil(2_000);
    const end = { ...unused, exit: failed("expired"), requests: 97, awaiting: 1 };

    expect(yield* run.end).toStrictEqual(end);
    expect(run.signalOf(97).aborted).toBe(true);
  })
);

it.effect.each([
  { arrival: "just before", at: 299_999, exit: submitted, uses: 1 },
  { arrival: "at", at: 300_000, exit: failed("expired"), uses: 0 },
])("judges an approval that arrives $arrival the deadline by the clock", ({ at, exit, uses }) =>
  Effect.gen(function* () {
    const reply = Promise.withResolvers<Response>();
    const late: Answer = () => reply.promise;
    const run = yield* authorize([late]);
    yield* run.asked;
    run.advanceClockAlone(at);
    reply.resolve(new Response(replyText("APPROVED")));

    expect(yield* run.end).toStrictEqual({ ...unused, exit, requests: 1, uses });
  })
);

it.effect(
  "interrupts a request or a body read without the provider's detail and releases both",
  () =>
    Effect.gen(function* () {
      const reply = Promise.withResolvers<Response>();

      const abortable: Answer = (signal) => {
        signal.addEventListener("abort", () => reply.reject(new Error("private detail")));

        return reply.promise;
      };

      const body = blockedBody();
      const requesting = yield* authorize([abortable]);
      const reading = yield* authorize([body.answer]);
      yield* requesting.asked;
      yield* Effect.tryPromise(() => body.reading);
      yield* requesting.interrupt;
      yield* reading.interrupt;
      const { exit, ...end } = yield* requesting.end;
      const { exit: readingExit, ...readingEnd } = yield* reading.end;

      expect([exit, readingExit].map(isInterruption)).toStrictEqual([true, true]);
      expect([end, readingEnd]).toStrictEqual([
        { ...unused, requests: 1 },
        { ...unused, requests: 1 },
      ]);
      expect(requesting.signalOf(1).aborted).toBe(true);
      expectReleased(body);
    })
);

it.effect("wipes the borrowed token when its consumer fails or is interrupted", () =>
  Effect.gen(function* () {
    const working = Promise.withResolvers<void>();
    const failure = new SubmissionFailed({ step: "submission" });
    const failing = { consume: (): Effect.Effect<never, SubmissionFailed> => Effect.fail(failure) };
    const rejected = yield* authorize([replies("APPROVED")], failing);
    const exit = Exit.fail(failure);

    expect(yield* rejected.end).toStrictEqual({ ...unused, exit, requests: 1, uses: 1 });

    const consume = (): Effect.Effect<never> =>
      Effect.andThen(Effect.sync(working.resolve), Effect.never);

    const run = yield* authorize([replies("APPROVED")], { consume });
    yield* Effect.tryPromise(() => working.promise);
    yield* run.runsUntil(360_000);

    expect(run.borrowed.map(Redacted.value)).toStrictEqual([token]);

    yield* run.interrupt;
    const { exit: interrupted, ...end } = yield* run.end;

    expect(isInterruption(interrupted)).toBe(true);
    expect(end).toStrictEqual({ ...unused, requests: 1, uses: 1 });
  })
);

it.effect("continues when its progress callbacks throw", () =>
  Effect.gen(function* () {
    const onCallback = (): void => {
      throw new Error("callback failed");
    };

    const run = yield* authorize([replies("PENDING"), replies("APPROVED")], { onCallback });
    yield* run.nextRead;
    const end = { ...unused, exit: submitted, requests: 2, awaiting: 1, uses: 1 };

    expect(yield* run.end).toStrictEqual(end);
  })
);
