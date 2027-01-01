import {
  type ProviderEndpoints,
  awaitProviderVerification,
  closeProviderPopup,
  makeProviderPoller,
} from "@/features/provider-sign-in/popup";
import { ProviderReturnFeature } from "@/app/provider-return-page";
import type { ProviderPairing } from "@/browser/pairing-proof";
import { browserClientLayer } from "@/transport/browser-client-layer";
import { it } from "@effect/vitest";
import { StartedBrowserLoginPairing, WebAuthApi } from "@fidy/server/client";
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Queue, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { TestClock } from "effect/testing";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";

type Answer = Effect.Effect<Response, HttpClientError.HttpClientError>;

type Network = {
  answers: Array<Answer>;
  reads: Array<Readonly<{ at: number; path: string; body: unknown }>>;
};

const apiOrigin = "https://api.test.fidyapp.com";

const channelName = "fidy:provider-return";

const pairingId = "0190f3f0-6f5c-7c4e-8a55-0c5a1d0f2b11";

const privateVerifier = "v".repeat(43);

const events: Array<string> = [];

const openChannels = new Set<StandInChannel>();

class StandInChannel {
  onmessage: (event: MessageEvent<unknown>) => void = () => {};

  readonly name: string;

  constructor(name: string) {
    this.name = name;
    openChannels.add(this);
  }

  postMessage(data: unknown): void {
    events.push(`${this.name}: ${String(data)}`);

    for (const channel of openChannels) {
      if (channel !== this && channel.name === this.name) {
        channel.onmessage(new MessageEvent("message", { data }));
      }
    }
  }

  close(): void {
    openChannels.delete(this);
  }
}

const announce = (data: unknown = "returned"): void => {
  const channel = new StandInChannel(channelName);
  channel.postMessage(data);
  channel.close();
};

const network: Network = { answers: [], reads: [] };

const readTimes = (): ReadonlyArray<number> => network.reads.map(({ at }) => at);

const verifiedAfter = (fiber: Fiber.Fiber<void, "rejected">): Effect.Effect<unknown, "rejected"> =>
  fiber.pipe(Fiber.join, Effect.map(readTimes));

const transport = HttpClient.make((request, url) =>
  Effect.gen(function* () {
    const web = yield* request.pipe(HttpClientRequest.toWeb, Effect.orDie);
    const body: unknown = yield* Effect.orDie(Effect.tryPromise(() => web.json()));
    network.reads.push({ at: yield* Clock.currentTimeMillis, path: url.pathname, body });
    const answer = network.answers.shift() ?? Effect.die("unexpected status read");

    return HttpClientResponse.fromWeb(request, yield* answer);
  })
);

const status: ProviderEndpoints["status"] = Effect.runSync(
  HttpApiClient.make(WebAuthApi, { baseUrl: apiOrigin }).pipe(
    Effect.map((client) => client.providerAuthentication.status),
    Effect.provide(
      browserClientLayer({
        apiOrigin,
        boundary: "web-auth",
        httpClient: Layer.succeed(HttpClient.HttpClient, transport),
      })
    )
  )
);

const pairingUntil = (expiresAt: string): ProviderPairing =>
  Schema.decodeSync(StartedBrowserLoginPairing)({
    pairingId,
    privateVerifier,
    publicCode: "BCDF-GHJK",
    confirmationNumber: 42,
    expiresAt,
    pollingIntervalSeconds: 5,
  });

const pairing = pairingUntil("1970-01-01T00:10:00.000Z");

const answered = (value: "pending" | "verified" | "rejected"): Answer =>
  Effect.sync(() => Response.json({ status: value }));

const pending = answered("pending");

const verified = answered("verified");

const refusing = (status: number, body: Schema.Json): Answer =>
  Effect.sync(() => Response.json(body, { status }));

const limited = refusing(429, { error: { code: "rate_limited", retryAfterSeconds: 30 } });

const watchingWaits = Effect.fnUntraced(function* <A, E>(effect: Effect.Effect<A, E>) {
  const clock = yield* Clock.Clock;
  const begun = yield* Queue.unbounded<number>();

  const fiber = yield* effect.pipe(
    Effect.provideService(Clock.Clock, {
      ...clock,
      sleep: (duration) =>
        Effect.andThen(Queue.offer(begun, Duration.toMillis(duration)), clock.sleep(duration)),
    }),
    Effect.forkScoped
  );

  const waits = (duration: Duration.Input): Effect.Effect<void> =>
    Queue.take(begun).pipe(
      Effect.repeat({ until: (wait) => wait === Duration.toMillis(duration) }),
      Effect.asVoid
    );

  return {
    fiber,
    waits,
    passes: (duration: Duration.Input): Effect.Effect<void> =>
      Effect.andThen(waits(duration), TestClock.adjust(duration)),
  };
});

const verifying = (
  answers: ReadonlyArray<Answer>,
  until = pairing
): ReturnType<typeof watchingWaits<void, "rejected">> => {
  network.answers = [...answers];

  return watchingWaits(
    awaitProviderVerification({ status, pairing: until, poll: makeProviderPoller() })
  );
};

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", StandInChannel);
  network.answers = [];
  network.reads = [];
  events.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  document.body.replaceChildren();
});

const slowly = Effect.andThen(Effect.sleep("300 millis"), pending);

it.effect.each([
  { took: "nothing", answer: pending, answerWait: [], next: 1_000 },
  { took: "300 ms", answer: slowly, answerWait: [300], next: 1_300 },
])("reads the status again one second after an answer that took $took", (example) =>
  Effect.gen(function* () {
    network.answers = [example.answer, pending];
    const reading = makeProviderPoller()(status, { pairing });
    const { fiber, passes } = yield* watchingWaits(Effect.all([reading, reading]));
    yield* Effect.forEach(example.answerWait, passes);
    yield* passes("1 second");
    const read = { path: "/web/providers/google/status", body: { pairingId, privateVerifier } };

    expect(yield* Fiber.join(fiber)).toStrictEqual([{ status: "pending" }, { status: "pending" }]);
    expect(network.reads).toStrictEqual([
      { at: 0, ...read },
      { at: example.next, ...read },
    ]);
  })
);

it.effect("reads the status at once when the provider return page announces and closes", () =>
  Effect.gen(function* () {
    vi.spyOn(window, "close").mockImplementation(() => {
      events.push("window closed");
    });

    const { fiber, waits } = yield* verifying([pending, verified]);
    yield* waits("5 seconds");
    yield* TestClock.adjust("2 seconds");

    const root = createRoot(document.body);
    flushSync(() => root.render(createElement(ProviderReturnFeature)));

    expect(events).toStrictEqual([`${channelName}: returned`, "window closed"]);
    expect(yield* verifiedAfter(fiber)).toStrictEqual([0, 2_000]);
  })
);

it.effect.each([
  { situation: "without a return signal", channel: StandInChannel, messages: [] },
  { situation: "without BroadcastChannel", channel: undefined, messages: [] },
  {
    situation: "after other messages on the return channel",
    channel: StandInChannel,
    messages: ["verified", "", null, 1, { status: "returned" }, ["returned"]],
  },
])("reads the status again after five seconds $situation", ({ channel, messages }) =>
  Effect.gen(function* () {
    vi.stubGlobal("BroadcastChannel", channel);
    const { fiber, waits } = yield* verifying([pending, verified]);
    yield* waits("5 seconds");
    yield* TestClock.adjust("2 seconds");
    messages.forEach(announce);
    yield* TestClock.adjust("3 seconds");

    expect(yield* verifiedAfter(fiber)).toStrictEqual([0, 5_000]);
  })
);

it.effect("reads one second after the last answer however many return signals arrive", () =>
  Effect.gen(function* () {
    const { fiber, waits, passes } = yield* verifying([pending, slowly, pending, verified]);
    yield* waits("5 seconds");
    yield* TestClock.adjust("400 millis");
    announce();
    announce();
    announce();
    yield* passes("600 millis");
    yield* waits("300 millis");
    yield* TestClock.adjust("100 millis");
    announce();
    announce();
    yield* TestClock.adjust("200 millis");
    yield* passes("1 second");
    yield* passes("5 seconds");

    expect(yield* verifiedAfter(fiber)).toStrictEqual([0, 1_000, 2_300, 7_300]);
  })
);

const unreachable = new HttpClientError.HttpClientError({
  reason: new HttpClientError.TransportError({ request: HttpClientRequest.post(apiOrigin) }),
});

const cutOff = (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull: (controller): void => controller.error(new Error("connection lost")),
    }),
    { headers: { "content-type": "application/json" } }
  );

it.effect.each<Readonly<{ outcome: string; answer: Answer }>>([
  { outcome: "unavailable", answer: refusing(503, { status: "unavailable" }) },
  { outcome: "unreachable", answer: Effect.fail(unreachable) },
  { outcome: "cut off", answer: Effect.sync(cutOff) },
])("keeps waiting while the status is $outcome", ({ answer }) =>
  Effect.gen(function* () {
    const { fiber, passes } = yield* verifying([answer, answer, verified]);
    yield* passes("5 seconds");
    yield* passes("5 seconds");

    expect(yield* verifiedAfter(fiber)).toStrictEqual([0, 5_000, 10_000]);
  })
);

it.effect("waits out a rate limit even after a return signal", () =>
  Effect.gen(function* () {
    const { fiber, waits } = yield* verifying([limited, verified]);
    yield* waits("30 seconds");
    announce();
    yield* TestClock.adjust("30 seconds");

    expect(yield* verifiedAfter(fiber)).toStrictEqual([0, 30_000]);
  })
);

it.effect.each([
  { ending: "succeeds on verified", answer: verified, exit: Exit.void },
  { ending: "fails on rejected", answer: answered("rejected"), exit: Exit.fail("rejected") },
  {
    ending: "fails on a refused read",
    answer: refusing(400, { status: "invalid" }),
    exit: Exit.fail("rejected"),
  },
])("$ending and closes its return channel", ({ answer, exit }) =>
  Effect.gen(function* () {
    const { fiber, passes } = yield* verifying([pending, answer]);
    yield* passes("5 seconds");

    expect(yield* Fiber.await(fiber)).toStrictEqual(exit);
    expect(openChannels.size).toBe(0);
  })
);

it.effect("closes its return channel at the pairing's expiry and on interruption", () =>
  Effect.gen(function* () {
    const expiring = pairingUntil("1970-01-01T00:00:12.000Z");
    const { fiber, waits, passes } = yield* verifying([pending, pending, pending], expiring);
    yield* passes("5 seconds");
    yield* passes("5 seconds");
    yield* waits("5 seconds");
    yield* TestClock.adjust("1999 millis");

    expect(fiber.pollUnsafe()).toBeUndefined();

    yield* TestClock.adjust("1 millis");

    expect(yield* Fiber.await(fiber)).toStrictEqual(Exit.fail("rejected"));
    expect(readTimes()).toStrictEqual([0, 5_000, 10_000]);
    expect(openChannels.size).toBe(0);

    const interrupted = yield* verifying([pending]);
    yield* interrupted.waits("5 seconds");

    expect(openChannels.size).toBe(1);

    yield* Fiber.interrupt(interrupted.fiber);
    const exit = yield* Fiber.await(interrupted.fiber);

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(openChannels.size).toBe(0);
  })
);

it.each([
  { popup: "an open popup", closed: false, touched: ["closed", "close"] },
  { popup: "a popup the User closed", closed: true, touched: ["closed"] },
])("closes $popup without reading its cross-origin location", ({ closed, touched }) => {
  const seen: Array<PropertyKey> = [];

  const popup = new Proxy(window, {
    get: (_target, property): boolean | (() => void) => {
      seen.push(property);

      return property === "closed" ? closed : (): void => {};
    },
  });

  closeProviderPopup(popup);

  expect(seen).toStrictEqual(touched);
});
