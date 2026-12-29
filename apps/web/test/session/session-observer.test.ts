import { it } from "@effect/vitest";
import { Effect, Fiber, Option } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { authenticationEndedEvent } from "@/session/authentication-events";
import { type BindingState, observeBinding } from "@/session/session-observer";
import {
  type InitialBrowserRequest,
  beginInitialBrowserRequest,
} from "@/transport/initial-request";
import {
  type InitialBrowserSession,
  beginInitialBrowserSession,
} from "@/transport/initial-session";
import { loadBrowserSessionBinding } from "@/transport/session-entry";
import { nativeFetch } from "../transport/stand-in-http";

const apiOrigin = "https://api.test.fidyapp.com";

const bindingUrl = `${apiOrigin}/web/session/binding`;

const receivedAt = 1_700_000_000_000;

const session = "20000000-0000-4000-8000-000000000001";

const otherSession = "20000000-0000-4000-8000-000000000002";

const invalid = "not-a-session";

type Arrivals<A> = Readonly<{
  add: (value: A) => void;
  at: (index: number) => Effect.Effect<A>;
  count: () => number;
}>;

const arrivals = <A>(): Arrivals<A> => {
  const slots: Array<PromiseWithResolvers<A>> = [];
  let count = 0;

  const slot = (index: number): PromiseWithResolvers<A> =>
    (slots[index] ??= Promise.withResolvers<A>());

  return {
    add: (value): void => {
      slot(count).resolve(value);
      count += 1;
    },
    at: (index) => Effect.tryPromise(() => slot(index).promise).pipe(Effect.orDie),
    count: () => count,
  };
};

type Sent = Readonly<{
  url: string;
  signal: RequestInit["signal"];
  answer: PromiseWithResolvers<Response>;
}>;

type Ending = Readonly<{ outcome: "expired" | "failed"; aborted: ReadonlyArray<boolean> }>;

type Observed = Readonly<{
  requests: Arrivals<Sent>;
  updates: Arrivals<BindingState>;
  endings: Arrivals<Ending>;
  request: InitialBrowserRequest;
  takeAgain: () => ReturnType<InitialBrowserSession["take"]>;
  dispose: () => void;
  reply: (index: number, binding: unknown) => Effect.Effect<void>;
}>;

const page = Object.assign(new EventTarget(), { visibilityState: "visible" });

const disposals: Array<() => void> = [];

const network = { requests: arrivals<Sent>() };

const standInFetch = nativeFetch((url, { signal }) => {
  const answer = Promise.withResolvers<Response>();
  network.requests.add({ url, signal, answer });

  return answer.promise;
});

const observeSession = (): Observed => {
  const requests = arrivals<Sent>();
  const updates = arrivals<BindingState>();
  const endings = arrivals<Ending>();
  const signals: Array<AbortSignal> = [];
  network.requests = requests;
  const request = beginInitialBrowserRequest({ apiOrigin, context: false, transactions: false });
  const initial = beginInitialBrowserSession({ apiOrigin, context: false, request });
  const owner = {};
  signals.push(request.signal);

  const end = (outcome: Ending["outcome"]) => (): void =>
    endings.add({ outcome, aborted: signals.map((signal) => signal.aborted) });

  const dispose = observeBinding({
    apiOrigin,
    initial,
    owner,
    expired: end("expired"),
    failed: end("failed"),
    update: (state) => {
      signals.push(state.session.signal);
      updates.add(state);
    },
  });

  disposals.push(dispose);

  return {
    requests,
    updates,
    endings,
    request,
    dispose,
    takeAgain: () => initial.take(owner),
    reply: (index, binding) =>
      Effect.map(requests.at(index), ({ answer }) => answer.resolve(Response.json({ binding }))),
  };
};

const show = (): void => {
  document.dispatchEvent(new Event("visibilitychange"));
};

const restore = (persisted: boolean): void => {
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
};

const wake = (): void => {
  show();
  restore(true);
};

beforeEach(() => {
  page.visibilityState = "visible";
  vi.stubGlobal("fetch", standInFetch);
  vi.stubGlobal("document", page);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { Uint8Array, location: { pathname: "/login" } })
  );
  vi.spyOn(Date, "now").mockReturnValue(receivedAt);
});

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const anySignal: unknown = expect.any(AbortSignal);

const anyRecheck: unknown = expect.any(Function);

it.effect("admits a signed-out browser once, however often the page wakes in the first read", () =>
  Effect.gen(function* () {
    const observed = observeSession();
    wake();
    wake();
    yield* observed.reply(0, null);
    const state = yield* observed.updates.at(0);

    expect(state).toStrictEqual({
      session: { binding: "none", signal: anySignal, recheck: anyRecheck },
      initial: { binding: "none", initial: Option.none(), receivedAt },
      checking: false,
    });
    expect(state.session.signal.aborted).toBe(false);
    expect(observed.updates.count()).toBe(1);
    expect(observed.requests.count()).toBe(1);
    expect(observed.endings.count()).toBe(0);
  })
);

it.effect.each([
  { trigger: "is visible again", start: show },
  { trigger: "returns from the back-forward cache", start: (): void => restore(true) },
  {
    trigger: "asks for a recheck",
    start: (state: BindingState): void => state.session.recheck(),
  },
])("rechecks the binding once when the page $trigger", ({ start }) =>
  Effect.gen(function* () {
    const observed = observeSession();
    yield* observed.reply(0, session);
    const first = yield* observed.updates.at(0);
    page.visibilityState = "hidden";
    show();
    restore(false);
    expect(observed.updates.count()).toBe(1);

    page.visibilityState = "visible";
    vi.mocked(Date.now).mockReturnValue(receivedAt + 60_000);
    start(first);
    wake();
    first.session.recheck();
    expect(observed.requests.count()).toBe(2);
    expect((yield* observed.requests.at(1)).url).toBe(bindingUrl);
    yield* observed.reply(1, session);

    const during = yield* observed.updates.at(1);
    const after = yield* observed.updates.at(2);
    expect([during.checking, after.checking]).toStrictEqual([true, false]);
    expect(during.session).toBe(first.session);
    expect(during.initial).toBe(first.initial);
    expect(after.session).toBe(first.session);
    expect(after.initial).toBe(first.initial);
    expect(first.initial.receivedAt).toBe(receivedAt);
    expect(first.session.signal.aborted).toBe(false);
    expect(observed.updates.count()).toBe(3);
    expect(observed.requests.count()).toBe(2);
  })
);

it.effect.each([
  { change: "another session", binding: otherSession, outcome: "expired" },
  { change: "no session", binding: null, outcome: "expired" },
  { change: "an invalid reply", binding: invalid, outcome: "failed" },
])("aborts protected work before a recheck that finds $change is $outcome", (recheck) =>
  Effect.gen(function* () {
    const observed = observeSession();
    yield* observed.reply(0, session);
    yield* observed.updates.at(0);
    wake();
    yield* observed.reply(1, recheck.binding);

    expect(yield* observed.endings.at(0)).toStrictEqual({
      outcome: recheck.outcome,
      aborted: [true, true, true],
    });
    wake();
    expect(observed.endings.count()).toBe(1);
    expect(observed.updates.count()).toBe(2);
    expect(observed.requests.count()).toBe(2);
  })
);

it.effect("fails once and keeps nothing to take when the first reply is invalid", () =>
  Effect.gen(function* () {
    const observed = observeSession();
    yield* observed.reply(0, invalid);

    expect(yield* observed.endings.at(0)).toStrictEqual({ outcome: "failed", aborted: [true] });
    wake();
    expect(observed.takeAgain()).toStrictEqual(Option.none());
    expect(observed.endings.count()).toBe(1);
    expect(observed.updates.count()).toBe(0);
    expect(observed.requests.count()).toBe(1);
  })
);

const stops = [
  { stop: "disposal", end: ({ dispose }: Observed): void => dispose() },
  {
    stop: "authentication ended",
    end: (): void => {
      window.dispatchEvent(new Event(authenticationEndedEvent));
    },
  },
];

const settlements = [
  {
    reply: "valid",
    settle: ({ answer }: Sent): void => answer.resolve(Response.json({ binding: otherSession })),
  },
  {
    reply: "failed",
    settle: ({ answer }: Sent): void => answer.reject(new TypeError("network lost")),
  },
];

const lateReplies = stops.flatMap((stop) => settlements.map((reply) => ({ ...stop, ...reply })));

const expectSilence = Effect.fnUntraced(function* (
  observed: Observed,
  { end, settle }: (typeof lateReplies)[number]
) {
  const sent = observed.requests.count();
  const updates = observed.updates.count();
  const pending = yield* observed.requests.at(sent - 1);
  end(observed);
  expect([pending.signal?.aborted, observed.request.signal.aborted]).toStrictEqual([true, true]);
  settle(pending);
  wake();
  expect(observed.requests.count()).toBe(sent);

  const laterRead = yield* Effect.forkChild(loadBrowserSessionBinding({ apiOrigin }));
  yield* observed.reply(sent, session);
  yield* Fiber.join(laterRead);
  expect(observed.updates.count()).toBe(updates);
  expect(observed.endings.count()).toBe(0);
});

it.effect.each(lateReplies)(
  "ignores a $reply reply to the first observation that arrives after $stop",
  (late) => Effect.suspend(() => expectSilence(observeSession(), late))
);

it.effect.each(lateReplies)(
  "aborts the session and ignores a $reply reply to a recheck that arrives after $stop",
  (late) =>
    Effect.gen(function* () {
      const observed = observeSession();
      yield* observed.reply(0, session);
      const admitted = yield* observed.updates.at(0);
      wake();
      expect(observed.requests.count()).toBe(2);
      yield* expectSilence(observed, late);
      expect(admitted.session.signal.aborted).toBe(true);
    })
);
