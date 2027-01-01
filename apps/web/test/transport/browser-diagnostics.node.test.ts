import {
  type BrowserDefect,
  installBrowserDefectListeners,
  makeBrowserDefectReporter,
  observeBrowserDecode,
} from "@/transport/browser-defects";
import { it } from "@effect/vitest";
import { Array as Arr, Cause, Data, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  getFrom,
  nativeBody,
  policyClient,
  postTo,
  standInNetwork,
  transportError,
} from "./stand-in-http";

const traceId = "0af7651916cd43dd8448eb211c80319c";

type RecordFields = Readonly<{
  component: string;
  operation: string;
  boundary: string;
  outcome: string;
  attempts: number;
  durationMilliseconds: number;
  traceId: string;
  statusClass: string;
  error: string;
}>;

const transportRecord = (
  fields: Partial<RecordFields>
): readonly [string, Partial<RecordFields>] => [
  "fidy.browser.transport",
  {
    component: "browser",
    operation: "browser.transport",
    boundary: "canonical",
    attempts: 1,
    durationMilliseconds: 0,
    ...fields,
  },
];

const defectRecord = (error: BrowserDefect): readonly [string, Partial<RecordFields>] => [
  "fidy.browser.defect",
  { component: "browser", operation: "browser.defect", error },
];

const info = vi.fn<(...entries: ReadonlyArray<unknown>) => void>();

const throwingConsole = (): never => {
  throw new Error("console unavailable");
};

const forkNow = Effect.forkChild({ startImmediately: true });

beforeEach(() => {
  info.mockReset();
  vi.spyOn(console, "info").mockImplementation(info);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.effect("names an oversized reply by its trace alone, in the record and in the failure", () =>
  Effect.gen(function* () {
    const oversized = new Response("x".repeat(64 * 1_024 + 1), {
      headers: { "content-type": "text/plain", "fidy-trace-id": traceId, "x-private": "secret" },
    });

    const network = standInNetwork(() => Effect.delay(Effect.succeed(oversized), "1500 millis"));
    const client = yield* policyClient({ ...network, boundary: "web-auth" });

    const work = yield* client
      .execute(postTo("/web/private?code=secret"))
      .pipe(Effect.flip, forkNow);

    yield* TestClock.adjust("1500 millis");
    const failure = yield* Fiber.join(work);
    expect(info.mock.calls).toStrictEqual([
      transportRecord({
        boundary: "web-auth",
        outcome: "failed",
        durationMilliseconds: 1_500,
        traceId,
        statusClass: "2xx",
        error: "DecodeError",
      }),
    ]);
    expect(failure.reason.description).toBe(`traceId=${traceId}`);
    expect(failure.request).toStrictEqual(transportError({ method: "POST" }).request);
    expect({ ...failure.response?.headers }).toStrictEqual({
      "content-type": "text/plain",
      "fidy-trace-id": traceId,
    });
  })
);

it.effect.each<readonly [number, string, string, Partial<RecordFields>]>([
  [200, "succeeded", "2xx", {}],
  [399, "failed", "3xx", { error: "DecodeError" }],
  [400, "rejected", "4xx", {}],
  [500, "failed", "5xx", {}],
  [503, "failed", "5xx", {}],
])("records a %d reply with an invalid trace as %s", ([status, outcome, statusClass, extra]) =>
  Effect.gen(function* () {
    const network = standInNetwork(({ count }) =>
      Effect.succeed(
        Response.json("secret body", {
          status,
          headers: { "fidy-trace-id": count === 1 ? "0".repeat(32) : `${traceId}0` },
        })
      )
    );

    const client = yield* policyClient(network);
    yield* Effect.exit(client.execute(getFrom("/user")));
    yield* Effect.exit(client.execute(getFrom("/user")));
    const expected = transportRecord({ outcome, statusClass, ...extra });
    expect(info.mock.calls).toStrictEqual([expected, expected]);
  })
);

it.effect("records a failure combined with an interruption without repeating the request", () =>
  Effect.gen(function* () {
    const network = standInNetwork(() =>
      transportError({ method: "POST", description: "secret description" }).pipe(
        Cause.fail,
        (failure) => Cause.combine(Cause.interrupt(7), failure),
        Effect.failCause
      )
    );

    const client = yield* policyClient(network);
    const observed = yield* Effect.exit(client.execute(postTo("/user")));
    expect(info.mock.calls).toStrictEqual([
      transportRecord({ outcome: "failed", error: "TransportError" }),
    ]);
    info.mockImplementation(throwingConsole);
    const unobserved = yield* Effect.exit(client.execute(postTo("/user")));

    const both = Cause.interrupt(7).pipe(
      Cause.combine(Cause.fail(transportError({ method: "POST" }))),
      Exit.failCause
    );

    expect([observed, unobserved]).toStrictEqual([both, both]);
    expect(network.requests).toHaveLength(2);
  })
);

it.effect("records an interruption once without an error and aborts the request", () =>
  Effect.gen(function* () {
    const signals: Array<AbortSignal> = [];

    const network = standInNetwork(({ signal }) => {
      signals.push(signal);

      return Effect.never;
    });

    const client = yield* policyClient(network);
    const work = yield* forkNow(client.execute(getFrom("/user")));
    yield* TestClock.adjust("250 millis");
    expect(info).not.toHaveBeenCalled();
    yield* Fiber.interrupt(work);
    expect(info.mock.calls).toStrictEqual([
      transportRecord({ outcome: "interrupted", durationMilliseconds: 250 }),
    ]);
    expect(signals.map((signal) => signal.aborted)).toStrictEqual([true]);
  })
);

it.effect("records a missed web-auth deadline during the body as a timeout", () =>
  Effect.gen(function* () {
    const body = nativeBody({ cancel: () => Promise.resolve() });
    const network = standInNetwork(() => Effect.succeed(body.response));
    const client = yield* policyClient({ ...network, boundary: "web-auth" });
    const work = yield* client.execute(getFrom("/web/consent")).pipe(Effect.exit, forkNow);

    yield* Effect.tryPromise(() => body.reading);
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(work);
    expect(info.mock.calls).toStrictEqual([
      transportRecord({
        boundary: "web-auth",
        outcome: "failed",
        durationMilliseconds: 10_000,
        statusClass: "2xx",
        error: "timeout",
      }),
    ]);
  })
);

it.effect("records both tries of a safe read, and a foreign destination as never tried", () =>
  Effect.gen(function* () {
    const network = standInNetwork(({ count }) =>
      count === 1 ? Effect.fail(transportError()) : Effect.succeed(Response.json("read"))
    );

    const client = yield* policyClient(network);
    yield* client.execute(getFrom("/user"));
    yield* Effect.exit(client.get("https://foreign.test/user"));
    expect(info.mock.calls).toStrictEqual([
      transportRecord({ outcome: "succeeded", attempts: 2, statusClass: "2xx" }),
      transportRecord({ outcome: "failed", attempts: 0, error: "TransportError" }),
    ]);
    info.mockImplementation(throwingConsole);
    const unobserved = yield* client.execute(getFrom("/user"));
    expect(yield* unobserved.json).toBe("read");
    expect(network.requests).toHaveLength(3);
  })
);

it("stops after twenty defect records and tolerates a console that throws", () => {
  const report = makeBrowserDefectReporter();
  info.mockImplementationOnce(throwingConsole);

  for (const _ of Arr.range(1, 21)) report("render_caught");
  expect(info.mock.calls).toStrictEqual(Arr.makeBy(20, () => defectRecord("render_caught")));
});

it.effect("shares twenty defect records across the document, whoever exported or listened", () =>
  Effect.gen(function* () {
    vi.resetModules();
    const page = yield* Effect.tryPromise(() => import("@/transport/browser-defects"));
    vi.stubGlobal("window", new EventTarget());
    const removeFirst = page.installBrowserDefectListeners(window);
    info.mockImplementation(throwingConsole);

    for (const _ of Arr.range(1, 5)) window.dispatchEvent(new Event("error"));
    info.mockImplementation(() => undefined);
    removeFirst();
    const removeSecond = page.installBrowserDefectListeners(window);

    for (const _ of Arr.range(1, 14)) page.reportBrowserDefect("storage_failed");
    expect(info).toHaveBeenCalledTimes(19);
    window.dispatchEvent(new Event("error"));
    window.dispatchEvent(new Event("error"));
    page.reportBrowserDefect("storage_failed");
    removeSecond();
    expect(info).toHaveBeenCalledTimes(20);
  })
);

it("records window failures without their content until the listeners are removed", () => {
  vi.stubGlobal("window", new EventTarget());
  const remove = installBrowserDefectListeners(window);

  const fail = (): void => {
    const error = new Error("secret");
    window.dispatchEvent(Object.assign(new Event("error"), { message: "secret", error }));
    window.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: error }));
  };

  const expected = [defectRecord("runtime_error"), defectRecord("unhandled_rejection")];
  fail();
  expect(info.mock.calls).toStrictEqual(expected);
  remove();
  fail();
  expect(info.mock.calls).toStrictEqual(expected);
});

it.effect("records an undecodable reply once and hands on the identical error", () =>
  Effect.gen(function* () {
    const original = yield* Effect.flip(
      Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.Finite }))({ id: "secret" })
    );

    const observed = yield* original.pipe(Effect.fail, observeBrowserDecode, Effect.flip);
    expect(observed).toBe(original);
    expect(info.mock.calls).toStrictEqual([defectRecord("invalid_response")]);
  })
);

class Declared extends Data.TaggedError("Declared")<{}> {}

it.effect("records only a defect of a decoded reply and leaves every exit unchanged", () =>
  Effect.gen(function* () {
    const quiet = [Exit.succeed("read"), Exit.fail(new Declared()), Exit.interrupt(7)];

    const seen = yield* Effect.forEach(quiet, (exit) =>
      exit.pipe(observeBrowserDecode, Effect.exit)
    );

    expect(seen).toStrictEqual(quiet);
    expect(info).not.toHaveBeenCalled();
    const defect = Exit.die(new Error("secret"));
    expect(yield* defect.pipe(observeBrowserDecode, Effect.exit)).toStrictEqual(defect);
    expect(info.mock.calls).toStrictEqual([defectRecord("client_defect")]);
  })
);
