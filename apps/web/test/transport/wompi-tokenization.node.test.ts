import {
  type CardFields,
  CardTokenizationFailed,
  type WompiFetch,
  tokenizeCardWithWompi,
} from "@/transport/wompi-tokenization";
import { it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { type Mock, expect, vi } from "vitest";

const maximumResponseBytes = 16_384;

const refused = Exit.fail(new CardTokenizationFailed());

const unsettled = <A>(): Promise<A> => Promise.withResolvers<A>().promise;

const tokenBody = ({ id = "tok_test_1", brand = "VISA" } = {}): string =>
  JSON.stringify({ data: { id, brand } });

const oversized = [tokenBody(), " ".repeat(maximumResponseBytes - tokenBody().length + 1)];

type Answer = () => Promise<Response>;

type Provider = Readonly<{
  calls: Array<Readonly<{ url: string; init: RequestInit }>>;
  signals: Array<AbortSignal>;
  fetch: WompiFetch;
}>;

type NativeBody = Readonly<{
  response: Response;
  cancel: Mock<() => Promise<void>>;
  reading: Promise<void>;
}>;

const nativeBody = (
  init: ResponseInit = {},
  chunks: ReadonlyArray<string> = [],
  whenCancelled = unsettled<void>
): NativeBody => {
  const reading = Promise.withResolvers<void>();
  const cancel = vi.fn(whenCancelled);

  const pull = (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
    reading.resolve();

    return unsettled();
  };

  const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });

  return { response: new Response(stream, init), cancel, reading: reading.promise };
};

const expectReleased = ({ response, cancel }: NativeBody): void => {
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(response.body?.locked).toBe(false);
};

const wompi = (answer: Answer): Provider => {
  const calls: Provider["calls"] = [];
  const signals: Array<AbortSignal> = [];

  return {
    calls,
    signals,
    fetch: (url, { signal, ...init } = {}): Promise<Response> => {
      calls.push({ url: String(url), init });
      signals.push(signal ?? AbortSignal.abort("no signal"));

      return answer();
    },
  };
};

const visa: CardFields = {
  number: "4242 4242 4242 4242",
  cvc: "123",
  expirationMonth: "8",
  expirationYear: "2030",
  cardholderName: "Ada Lovelace",
};

const tokenize = (
  fetchImplementation: WompiFetch,
  { publicKey = "pub_test_key", card = visa } = {}
): Effect.Effect<string, CardTokenizationFailed> =>
  tokenizeCardWithWompi(publicKey, card, fetchImplementation);

it.effect.each([
  {
    publicKey: "pub_test_key",
    card: visa,
    reply: { id: "tok_test_visa", brand: "VISA" },
    url: "https://sandbox.wompi.co/v1/tokens/cards",
    body: `{"number":"4242424242424242","cvc":"123","exp_month":"08","exp_year":"30","card_holder":"Ada Lovelace"}`,
  },
  {
    publicKey: "pub_prod_key",
    card: { ...visa, number: "5555-4444-3333-1111", expirationMonth: "12", expirationYear: "31" },
    reply: { id: "tok_prod_master", brand: "MASTERCARD" },
    url: "https://production.wompi.co/v1/tokens/cards",
    body: `{"number":"5555444433331111","cvc":"123","exp_month":"12","exp_year":"31","card_holder":"Ada Lovelace"}`,
  },
])("exchanges a card for its token at $url", ({ publicKey, card, reply, url, body }) =>
  Effect.gen(function* () {
    const provider = wompi(() => Promise.resolve(Response.json({ data: reply })));
    const token = yield* tokenize(provider.fetch, { publicKey, card });

    expect(token).toBe(reply.id);
    expect(provider.calls).toStrictEqual([
      {
        url,
        init: {
          method: "POST",
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          headers: { authorization: `Bearer ${publicKey}`, "content-type": "application/json" },
          body,
        },
      },
    ]);
  })
);

const answers =
  (...reply: ConstructorParameters<typeof Response>): Answer =>
  () =>
    Promise.resolve(new Response(...reply));

const offline: Answer = () => Promise.reject(new Error("offline"));

const unusableReplies: ReadonlyArray<readonly [string, number, Answer]> = [
  ["a key of an unknown environment", 0, answers(tokenBody())],
  ["a rejected request", 1, offline],
  ["no body", 1, answers(null)],
  ["another card brand", 1, answers(tokenBody({ brand: "AMEX" }))],
  ["missing fields", 1, answers(`{"data":{"brand":"VISA"}}`)],
  ["an empty token", 1, answers(tokenBody({ id: "" }))],
  ["a token over 4,096 characters", 1, answers(tokenBody({ id: "t".repeat(4_097) }))],
  ["text that is not JSON", 1, answers("{")],
];

it.effect.each(unusableReplies)("fails for %s after %s requests", ([, requests, answer]) =>
  Effect.gen(function* () {
    const provider = wompi(answer);
    const publicKey = requests === 0 ? "pub_stage_key" : "pub_test_key";

    expect(yield* Effect.exit(tokenize(provider.fetch, { publicKey }))).toStrictEqual(refused);
    expect(provider.calls).toHaveLength(requests);
  })
);

const declaring = (byteLength: number): ResponseInit => ({
  headers: { "content-length": String(byteLength) },
});

const cancelledReplies: ReadonlyArray<readonly [string, ResponseInit, ReadonlyArray<string>]> = [
  ["a rejection status", { status: 422 }, [tokenBody()]],
  ["an undeclared oversized body", {}, oversized],
  ["an oversized body that declares less", declaring(2), oversized],
  ["a declared length over the limit", declaring(maximumResponseBytes + 1), [tokenBody()]],
];

it.effect.each(cancelledReplies)(
  "fails for %s without awaiting the body's cancellation",
  ([, init, chunks]) =>
    Effect.gen(function* () {
      const body = nativeBody(init, chunks);

      expect(yield* Effect.exit(tokenize(() => Promise.resolve(body.response)))).toStrictEqual(
        refused
      );
      expectReleased(body);
    })
);

it.effect("accepts a body of exactly 16,384 bytes with a token of 4,096 characters", () =>
  Effect.gen(function* () {
    const token = "t".repeat(4_096);
    const text = tokenBody({ id: token }).padEnd(maximumResponseBytes, " ");

    const stream = new ReadableStream<Uint8Array>({
      start: (controller): void => {
        controller.enqueue(new TextEncoder().encode(text.slice(0, 3_000)));
        controller.enqueue(new TextEncoder().encode(text.slice(3_000)));
        controller.close();
      },
    });

    const response = new Response(stream, declaring(maximumResponseBytes));

    expect(yield* tokenize(() => Promise.resolve(response))).toBe(token);
  })
);

it.effect.each([
  { cancellation: "never settles", cancel: (): Promise<void> => unsettled() },
  {
    cancellation: "rejects",
    cancel: (): Promise<void> => Promise.reject(new Error("cancel failed")),
  },
])("interrupts a body read cleanly when its cancellation $cancellation", ({ cancel }) =>
  Effect.gen(function* () {
    const body = nativeBody({}, [], cancel);
    const fiber = yield* Effect.forkChild(tokenize(() => Promise.resolve(body.response)));
    yield* Effect.tryPromise(() => body.reading);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expectReleased(body);
  })
);

it.effect.each([{ missing: "headers" }, { missing: "the end of the body" }])(
  "gives up on $missing at 15 seconds and aborts the native request",
  ({ missing }) =>
    Effect.gen(function* () {
      const body = nativeBody();
      const requested = Promise.withResolvers<void>();
      const headersArrive = missing !== "headers";

      const provider = wompi(() => {
        requested.resolve();

        return headersArrive ? Promise.resolve(body.response) : unsettled();
      });

      const fiber = yield* Effect.forkChild(tokenize(provider.fetch));
      yield* Effect.tryPromise(() => (headersArrive ? body.reading : requested.promise));
      yield* TestClock.adjust("14999 millis");

      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(provider.signals[0]?.aborted).toBe(false);

      yield* TestClock.adjust("1 millis");

      expect(yield* Fiber.await(fiber)).toStrictEqual(refused);
      expect(provider.signals[0]?.aborted).toBe(true);

      if (headersArrive) expectReleased(body);
    })
);
