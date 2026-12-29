import { inspect } from "node:util";
import { PATRecipientLabel, TelemetryTraceId } from "@fidy/server/client";
import { ownNativeFetch } from "@fidy/server/native-http";
import { expect, it, vi } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Option, Schema, Stream } from "effect";
import {
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { TestClock } from "effect/testing";
import { makeInputReader, readOperationInput } from "../src/canonical/runtime";
import { CliFailure } from "../src/credential/contract";
import { makePairingClient, protectedHttpClient } from "../src/direct-client/runtime";
import { type PairingClient, PollingDelayed } from "../src/login/contract";
import {
  type Reply,
  adapterDetail,
  failureReason,
  jsonReply,
  makeSource,
  makeWire,
} from "./canonical/canonical.test-fixture";
import { privateProof, request, startedFields, startedUntil } from "./login/login.test-fixture";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));

const inputLimit = 65_536;

const pairingLimit = 16_384;

const closed = (reason: CliFailure["reason"]): CliFailure =>
  new CliFailure({ reason, cause: Option.none() });

type Source = ReturnType<typeof makeSource>;

type Ending = Readonly<{
  chunks: (limit: number) => ReadonlyArray<unknown>;
  finish: (source: Source, fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void>;
  outcome: "overflow" | "failed" | "interrupted";
}>;

const endings = {
  "too many bytes": {
    chunks: (limit: number): ReadonlyArray<unknown> => [new Uint8Array(limit), new Uint8Array(1)],
    finish: (): Effect.Effect<void> => Effect.void,
    outcome: "overflow",
  },
  "a chunk that is not bytes": {
    chunks: (): ReadonlyArray<unknown> => [bytes("{"), "text"],
    finish: (): Effect.Effect<void> => Effect.void,
    outcome: "failed",
  },
  "the 15 second deadline": {
    chunks: (): ReadonlyArray<unknown> => [bytes("{")],
    finish: (source: Source, fiber: Fiber.Fiber<unknown, unknown>): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* Deferred.await(source.waiting);
        yield* TestClock.adjust(14_999);
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
      }),
    outcome: "failed",
  },
  interruption: {
    chunks: (): ReadonlyArray<unknown> => [bytes("{")],
    finish: (source: Source, fiber: Fiber.Fiber<unknown, unknown>): Effect.Effect<void> =>
      Deferred.await(source.waiting).pipe(Effect.andThen(Fiber.interrupt(fiber))),
    outcome: "interrupted",
  },
} satisfies Readonly<Record<string, Ending>>;

const cancellations = {
  "never settles": (): Promise<void> => Promise.withResolvers<void>().promise,
  rejects: (): Promise<void> => Promise.reject(new Error(adapterDetail)),
};

const releases = Object.entries(endings);

it.effect("joins split chunks up to exactly 64 KiB and refuses one byte more", () =>
  Effect.gen(function* () {
    const text = `{"notes":"café ${"a".repeat(inputLimit - 18)}"}`;
    const encoded = bytes(text);
    expect(encoded.byteLength).toBe(inputLimit);
    const middleOfAccent = 14;
    const opened: Array<string> = [];

    const source = makeSource({
      chunks: [
        encoded.slice(0, middleOfAccent),
        new Uint8Array(),
        encoded.slice(middleOfAccent, 100),
        encoded.slice(100),
      ],
    });

    const read = makeInputReader((path) => {
      opened.push(path);

      return source.stream;
    });

    expect(yield* read("notes.json")).toBe(text);
    expect(opened).toEqual(["notes.json"]);
    expect([source.cancels(), source.stream.locked]).toEqual([0, false]);

    const oversized = makeSource({ chunks: [encoded, bytes(" ")] });
    expect(yield* Effect.flip(makeInputReader(() => oversized.stream)("-"))).toStrictEqual(
      closed("InputTooLarge")
    );
  })
);

it.effect("refuses undecodable, unavailable and failing sources without their details", () =>
  Effect.gen(function* () {
    const failing = makeSource({ chunks: [bytes("{")], end: "fail" });
    const locked = makeSource({});
    locked.stream.getReader();

    const refusals = [
      makeInputReader(() => makeSource({ chunks: [new Uint8Array([0x22, 0xc3, 0x22])] }).stream),
      makeInputReader(() => failing.stream),
      makeInputReader(() => locked.stream),
      makeInputReader(() => {
        throw new Error(adapterDetail);
      }),
      readOperationInput,
    ];

    const failures = yield* Effect.forEach(refusals, (read) =>
      Effect.flip(read("/missing/a.json"))
    );

    expect(failures).toStrictEqual(refusals.map(() => closed("InvalidInput")));
    expect([failing.cancels(), failing.stream.locked]).toEqual([0, false]);
  })
);

it.effect("reads the named file, and stdin for a dash", () =>
  Effect.gen(function* () {
    const manifest = new URL("../package.json", import.meta.url).pathname;
    expect(yield* readOperationInput(manifest)).toContain('"name": "@fidy/cli"');

    const stdin = vi
      .spyOn(Bun.stdin, "stream")
      .mockReturnValue(new Blob(['{"from":"stdin"}']).stream());

    yield* Effect.addFinalizer(() => Effect.sync(() => stdin.mockRestore()));
    expect(yield* readOperationInput("-")).toBe('{"from":"stdin"}');
  })
);

it.effect.each(releases)("releases the source after %s however cancelling settles", ([, ending]) =>
  Effect.forEach(
    Object.values(cancellations),
    Effect.fn(function* (cancel) {
      const source = makeSource({ chunks: ending.chunks(inputLimit), end: "hold", cancel });
      const fiber = yield* Effect.forkChild(makeInputReader(() => source.stream)("-"));
      yield* ending.finish(source, fiber);
      const exit = yield* Fiber.await(fiber);

      expect(failureReason(exit)).toStrictEqual(
        {
          overflow: Option.some("InputTooLarge"),
          failed: Option.some("InvalidInput"),
          interrupted: Option.none(),
        }[ending.outcome]
      );
      expect(Exit.hasInterrupts(exit)).toBe(ending.outcome === "interrupted");
      expect(inspect(exit, { depth: Infinity })).not.toContain(adapterDetail);
      expect([source.cancels(), source.stream.locked]).toEqual([1, false]);
    }),
    { discard: true }
  )
);

const responseLimit = 8;

const requestLimit = 4;

type Captured = Array<readonly [string, unknown]>;

const execute = (
  message: HttpClientRequest.HttpClientRequest,
  {
    captured = [],
    allowQuery = false,
  }: Partial<Readonly<{ captured: Captured; allowQuery: boolean }>> = {}
): Effect.Effect<
  HttpClientResponse.HttpClientResponse,
  CliFailure | HttpClientError.HttpClientError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const client = protectedHttpClient({
      client: yield* HttpClient.HttpClient,
      allowQuery,
      maximumResponseBytes: responseLimit,
      maximumRequestBytes: requestLimit,
      captureRetry: (seconds) => captured.push(["retry", seconds]),
      captureAllowance: (allowance) => captured.push(["allowance", allowance]),
      captureTrace: (trace) => captured.push(["trace", trace]),
    });

    return yield* client.execute(message);
  });

const post = HttpClientRequest.post("https://api.fidyapp.com/x");

const pairingClient = Effect.flatMap(HttpClient.HttpClient, makePairingClient);

const startRequest = {
  recipientLabel: PATRecipientLabel.make("Mi agente"),
  scopes: ["read"],
  lifetimeDays: 7,
} as const;

const makeFetch = (reply: () => Response): typeof globalThis.fetch =>
  Object.assign(() => Promise.resolve(reply()), { preconnect: globalThis.fetch.preconnect });

it.effect("refuses every destination but the exact API origin before sending", () =>
  Effect.gen(function* () {
    const wire = makeWire(jsonReply({ body: {} }));

    const refused = [
      "https://evil.example/x",
      "http://api.fidyapp.com/x",
      "https://api.fidyapp.com:8443/x",
      "https://api.fidyapp.com.evil.example/x",
      "https://api.fidyapp.com@evil.example/x",
      "https://operator@api.fidyapp.com/x",
      "https://:secret@api.fidyapp.com/x",
      "https://api.fidyapp.com/x#fragment",
      "https://api.fidyapp.com/x?a=1",
      "/x",
    ].map((url) => HttpClientRequest.get(url));

    const exits = yield* Effect.forEach(
      [...refused, HttpClientRequest.setUrlParam(post, "a", "1")],
      (message) => execute(message).pipe(Effect.exit)
    ).pipe(Effect.provideContext(wire.context));

    expect(exits).toStrictEqual(exits.map(() => Exit.fail(closed("TransportUnavailable"))));
    expect(wire.sent).toEqual([]);

    yield* execute(HttpClientRequest.setUrlParam(post, "a", "1"), { allowQuery: true }).pipe(
      Effect.withSpan("caller"),
      Effect.provideContext(wire.context)
    );
    expect(wire.sent.map(({ url, method }) => [method, url])).toEqual([
      ["POST", "https://api.fidyapp.com/x?a=1"],
    ]);
    expect(wire.sent[0]?.init).toMatchObject({ redirect: "manual", credentials: "omit" });
    expect(wire.sent[0]?.headers.has("traceparent")).toBe(false);
    expect(wire.sent[0]?.headers.has("b3")).toBe(false);
  })
);

it.effect("refuses redirects, and request bodies that are streamed or above the limit", () =>
  Effect.gen(function* () {
    const statuses = [299, 300, 302, 399, 400];

    const reasons = yield* Effect.forEach(statuses, (status) =>
      execute(post).pipe(
        Effect.exit,
        Effect.map(failureReason),
        Effect.provideContext(makeWire(jsonReply({ body: {}, status })).context)
      )
    );

    const refused = Option.some("TransportUnavailable");
    expect(reasons).toStrictEqual([Option.none(), refused, refused, refused, Option.none()]);

    const wire = makeWire(jsonReply({ body: {} }));

    const bodies = yield* Effect.forEach(
      [
        HttpClientRequest.bodyUint8Array(post, bytes("1234")),
        HttpClientRequest.bodyUint8Array(post, bytes("12345")),
        HttpClientRequest.bodyStream(post, Stream.make(bytes("1"))),
      ],
      (message) => execute(message).pipe(Effect.exit, Effect.map(failureReason))
    ).pipe(Effect.provideContext(wire.context));

    expect(bodies).toStrictEqual([Option.none(), refused, refused]);
    expect(wire.sent.map((sent) => sent.body)).toEqual(["1234"]);
  })
);

it.effect("measures the received bytes and not the declared length", () =>
  Effect.gen(function* () {
    const headers = { "content-length": "1", "content-type": "text/plain" };

    const receive = Effect.fn(function* (chunks: ReadonlyArray<string>) {
      const source = makeSource({ chunks: chunks.map(bytes), end: "close" });
      const wire = makeWire(() => new Response(source.stream, { headers }));

      const exit = yield* execute(post).pipe(
        Effect.flatMap((response) => response.text),
        Effect.exit,
        Effect.provideContext(wire.context)
      );

      return { exit, cancels: source.cancels(), locked: source.stream.locked };
    });

    expect(yield* receive(["ab", "", "cde", "fgh"])).toStrictEqual({
      exit: Exit.succeed("abcdefgh"),
      cancels: 0,
      locked: false,
    });

    const excessive = yield* receive(["ab", "cde", "fghi", "never read"]);
    expect(failureReason(excessive.exit)).toStrictEqual(Option.some("TransportUnavailable"));
    expect([excessive.cancels, excessive.locked]).toEqual([1, false]);
  })
);

it.effect.each(releases)(
  "releases the response after %s however cancelling settles",
  ([, ending]) =>
    Effect.forEach(
      Object.values(cancellations),
      Effect.fn(function* (cancel) {
        const source = makeSource({ chunks: ending.chunks(pairingLimit), end: "hold", cancel });
        const wire = makeWire(() => new Response(source.stream));

        const fiber = yield* pairingClient.pipe(
          Effect.flatMap((client) => client.start(startRequest)),
          Effect.provideContext(wire.context),
          Effect.forkChild
        );

        yield* ending.finish(source, fiber);
        const exit = yield* Fiber.await(fiber);

        expect(Exit.hasInterrupts(exit)).toBe(ending.outcome === "interrupted");
        expect(failureReason(exit)).toStrictEqual(
          ending.outcome === "interrupted" ? Option.none() : Option.some("TransportUnavailable")
        );
        expect(inspect(exit, { depth: Infinity })).not.toMatch(
          /private adapter detail|Uint8Array/u
        );
        expect([source.cancels(), source.stream.locked]).toEqual([1, false]);
        expect(wire.sent[0]?.init.signal?.aborted).toBe(true);
      }),
      { discard: true }
    )
);

it.effect("aborts the request when interrupted before the response arrives", () =>
  Effect.gen(function* () {
    const requested = Deferred.makeUnsafe<void>();

    const wire = makeWire(() => {
      Deferred.doneUnsafe(requested, Exit.void);

      return Promise.withResolvers<Response>().promise;
    });

    const fiber = yield* execute(post).pipe(Effect.provideContext(wire.context), Effect.forkChild);
    yield* Deferred.await(requested);
    expect(wire.sent[0]?.init.signal?.aborted).toBe(false);
    yield* Fiber.interrupt(fiber);
    expect(wire.sent[0]?.init.signal?.aborted).toBe(true);
  })
);

const project = Effect.fn(function* (
  kind: "retry" | "trace" | "allowance",
  headers: Readonly<Record<string, string>>
) {
  const captured: Captured = [];

  yield* post.pipe(
    (message) => execute(message, { captured }),
    Effect.provideContext(makeWire(jsonReply({ body: {}, headers })).context)
  );

  return captured.find(([name]) => name === kind)?.[1];
});

it.effect("projects only well-formed retry and trace headers", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 1, 5, 0, 0, 500));
    const trace = "0123456789abcdef0123456789abcdef";

    const retries = yield* Effect.forEach(
      [
        "0",
        "12",
        "86400",
        "86401",
        "-1",
        "1.5",
        "Tue, 01 Dec 2026 05:01:31 GMT",
        "Tue, 01 Dec 2026 04:59:00 GMT",
        "Thu, 03 Dec 2026 05:00:00 GMT",
        "2026-12-01T05:01:31Z",
      ],
      (value) => project("retry", { "retry-after": value })
    );

    expect(retries).toEqual([
      0,
      12,
      86_400,
      undefined,
      undefined,
      undefined,
      91,
      0,
      86_400,
      undefined,
    ]);

    const traces = yield* Effect.forEach(
      [trace, trace.toUpperCase(), `${trace}0`, trace.slice(1), "0".repeat(32)],
      (value) => project("trace", { "fidy-trace-id": value })
    );

    const none = Option.none();
    expect(traces).toStrictEqual([
      Option.some(TelemetryTraceId.make(trace)),
      none,
      none,
      none,
      none,
    ]);
  })
);

it.effect("projects an allowance only when all of its headers agree", () =>
  Effect.gen(function* () {
    const valid = {
      "fidy-canonical-allowance": "canonical_call",
      "fidy-canonical-limit": "50",
      "fidy-canonical-remaining": "37",
      "fidy-canonical-reset": "2026-12-01T05:00:00.000Z",
    };

    const present = (
      headers: Readonly<Record<string, string>>
    ): Effect.Effect<boolean, CliFailure | HttpClientError.HttpClientError> =>
      project("allowance", headers).pipe(
        Effect.map((value) => Option.isOption(value) && Option.isSome(value))
      );

    const accepted: ReadonlyArray<Readonly<Record<string, string>>> = [
      valid,
      { ...valid, "fidy-canonical-remaining": "50" },
      { ...valid, "fidy-canonical-remaining": "0" },
      { ...valid, "fidy-canonical-reset": `2026-12-01T05:00:00.${"0".repeat(43)}Z` },
      {
        ...valid,
        "fidy-canonical-limit": "uncapped",
        "fidy-canonical-remaining": "uncapped",
      },
    ];

    expect(yield* Effect.forEach(accepted, present)).toEqual(accepted.map(() => true));

    const missing = Object.keys(valid).map((name) =>
      Object.fromEntries(Object.entries(valid).filter(([other]) => other !== name))
    );

    const refused: ReadonlyArray<Readonly<Record<string, string>>> = [
      ...missing,
      { ...valid, "fidy-canonical-allowance": "hosted_history_turn" },
      { ...valid, "fidy-canonical-limit": "" },
      { ...valid, "fidy-canonical-remaining": "-1" },
      { ...valid, "fidy-canonical-remaining": "51" },
      { ...valid, "fidy-canonical-limit": "9007199254740992" },
      { ...valid, "fidy-canonical-limit": "uncapped" },
      { ...valid, "fidy-canonical-remaining": "037" },
      { ...valid, "fidy-canonical-remaining": "37\u001b[31m" },
      { ...valid, "fidy-canonical-reset": "mañana" },
      { ...valid, "fidy-canonical-reset": `2026-12-01T05:00:00.${"0".repeat(44)}Z` },
    ];

    expect(yield* Effect.forEach(refused, present)).toEqual(refused.map(() => false));
  })
);

const makeController = (): AbortController => new AbortController();

const throwing = (): never => {
  throw new Error(adapterDetail);
};

it.effect("discards the attached body of a 204, 205 or 304 unread", () =>
  Effect.forEach(
    [204, 205, 304],
    Effect.fn(function* (status) {
      const source = makeSource({ chunks: [bytes("unread")], cancel: throwing });

      const native = makeFetch(
        () =>
          new Response(source.stream, { status, statusText: "Kept", headers: { "x-kept": "yes" } })
      );

      const response = yield* Effect.tryPromise(() => ownNativeFetch(native)("https://a.example"));

      expect([response.status, response.statusText, response.headers.get("x-kept")]).toEqual([
        status,
        "Kept",
        "yes",
      ]);
      expect(response.body).toBeNull();
      expect([source.cancels(), source.stream.locked]).toEqual([1, false]);
    }),
    { discard: true }
  )
);

it.effect("succeeds with empty text for a 204 that carries a body", () =>
  Effect.gen(function* () {
    const source = makeSource({ chunks: [bytes("unread")] });
    const wire = makeWire(() => new Response(source.stream, { status: 204 }));
    const response = yield* execute(post).pipe(Effect.provideContext(wire.context));
    expect([response.status, yield* response.text]).toEqual([204, ""]);
    expect([source.cancels(), source.stream.locked]).toEqual([1, false]);
  })
);

const signals = [
  ["the request signal without init", "request", (): RequestInit => ({})],
  [
    "the request signal with an undefined one",
    "request",
    (): RequestInit => ({ signal: undefined }),
  ],
  ["no signal after null detaches it", "none", (): RequestInit => ({ signal: null })],
  [
    "only the replacement signal",
    "replacement",
    (signal: AbortSignal): RequestInit => ({ signal }),
  ],
] as const;

it.effect.each(signals)("ends the response body on %s", ([, owner, initOf]) =>
  Effect.gen(function* () {
    const controllers = { request: makeController(), replacement: makeController() };
    const source = makeSource({ chunks: [bytes("first")], end: "hold" });
    const input = new Request("https://a.example", { signal: controllers.request.signal });

    const response = yield* Effect.tryPromise(() =>
      ownNativeFetch(makeFetch(() => new Response(source.stream)))(
        input,
        initOf(controllers.replacement.signal)
      )
    );

    const reader = Option.getOrThrow(Option.fromNullishOr(response.body)).getReader();
    expect((yield* Effect.tryPromise(() => reader.read())).value).toEqual(bytes("first"));
    let settled = false;

    const pending = reader.read().then(
      () => {
        settled = true;

        return "read";
      },
      () => {
        settled = true;

        return "aborted";
      }
    );

    yield* Deferred.await(source.waiting);

    const others = Object.entries(controllers).filter(([name]) => name !== owner);
    others.forEach(([, controller]) => controller.abort());
    yield* Effect.tryPromise(() => Promise.resolve());
    expect([settled, source.cancels(), source.stream.locked]).toEqual([false, 0, true]);

    yield* Option.match(
      Option.fromNullishOr(Object.entries(controllers).find(([name]) => name === owner)),
      {
        onNone: () => Effect.tryPromise(() => reader.cancel()),
        onSome: ([, controller]) => Effect.sync(() => controller.abort()),
      }
    );
    expect(yield* Effect.tryPromise(() => pending)).toBe(owner === "none" ? "read" : "aborted");
    expect([source.cancels(), source.stream.locked]).toEqual([1, false]);
  })
);

it.effect("errors the body of an already aborted request and leaves a finished one alone", () =>
  Effect.gen(function* () {
    const aborted = makeSource({ end: "hold" });

    const early = yield* Effect.tryPromise(() =>
      ownNativeFetch(makeFetch(() => new Response(aborted.stream)))("https://a.example", {
        signal: AbortSignal.abort(),
      })
    );

    yield* Effect.flip(Effect.tryPromise(() => early.text()));
    expect([aborted.cancels(), aborted.stream.locked]).toEqual([1, false]);

    const finished = makeSource({ chunks: [bytes("done")] });
    const controller = makeController();

    const late = yield* Effect.tryPromise(() =>
      ownNativeFetch(makeFetch(() => new Response(finished.stream)))("https://a.example", {
        signal: controller.signal,
      })
    );

    expect(yield* Effect.tryPromise(() => late.text())).toBe("done");
    controller.abort();
    expect([finished.cancels(), finished.stream.locked]).toEqual([0, false]);
  })
);

const unavailable = {
  error: {
    code: "rate_limited",
    message: "PAT pairing is temporarily unavailable. Try again later.",
  },
};

const invalid = {
  error: {
    code: "pairing_invalid",
    message: "This PAT pairing is no longer valid. Start a new request.",
  },
};

const started = startedUntil(startedFields.expiresAt);

const outcome = <A, E>(
  reply: Reply,
  use: (client: PairingClient) => Effect.Effect<A, E>
): Effect.Effect<Exit.Exit<A, E>> =>
  pairingClient.pipe(
    Effect.flatMap((client) => Effect.exit(use(client))),
    Effect.provideContext(makeWire(reply).context)
  );

const lost: Reply = () => Promise.reject(new Error(adapterDetail));

it.effect("starts with the reviewed grant and closes every declared refusal", () =>
  Effect.gen(function* () {
    const wire = makeWire(jsonReply({ body: startedFields }));
    const client = yield* pairingClient.pipe(Effect.provideContext(wire.context));
    const pairing = yield* client.start(startRequest).pipe(Effect.provideContext(wire.context));
    expect(pairing.publicCode).toBe("BCDF-GHJK");
    expect(wire.sent.map(({ method, url, body }) => [method, url, decodeJson(body)])).toEqual([
      ["POST", "https://api.fidyapp.com/pat-pairings", request],
    ]);

    const exits = yield* Effect.forEach(
      [
        jsonReply({ body: unavailable, status: 429 }),
        jsonReply({ body: unavailable, status: 503 }),
        jsonReply({ body: invalid, status: 400 }),
        lost,
      ],
      (reply) => outcome(reply, (failing) => failing.start(startRequest))
    );

    expect(exits).toStrictEqual(
      (
        [
          "SourceLimited",
          "DependencyUnavailable",
          "PairingInvalid",
          "TransportUnavailable",
        ] as const
      ).map((reason) => Exit.fail(closed(reason)))
    );
  })
);

it.effect("claims with the private proof and never exposes a malformed grant", () =>
  Effect.gen(function* () {
    const pending = {
      status: "pending_approval",
      expiresAt: startedFields.expiresAt,
      pollingIntervalSeconds: 9,
    };

    const wire = makeWire(jsonReply({ body: pending, status: 202 }));
    const client = yield* pairingClient.pipe(Effect.provideContext(wire.context));
    expect(yield* client.claim(started).pipe(Effect.provideContext(wire.context))).toMatchObject({
      status: "pending_approval",
      pollingIntervalSeconds: 9,
    });
    expect(wire.sent.map(({ method, url, body }) => [method, url, decodeJson(body)])).toEqual([
      [
        "POST",
        "https://api.fidyapp.com/pat-pairings/claim",
        { pairingId: startedFields.pairingId, privateDeviceCode: privateProof },
      ],
    ]);

    const polling = { error: { code: "rate_limited", retryAfterSeconds: 17 } };

    const exits = yield* Effect.forEach(
      [
        jsonReply({ body: polling, status: 429 }),
        jsonReply({ body: unavailable, status: 503 }),
        jsonReply({ body: invalid, status: 400 }),
        jsonReply({ body: { bearer: "fin_received_secret", pat: {} } }),
        lost,
      ],
      (reply) => outcome(reply, (failing) => failing.claim(started))
    );

    expect(exits).toStrictEqual([
      Exit.fail(new PollingDelayed({ retryAfterSeconds: 17 })),
      Exit.fail(closed("DependencyUnavailable")),
      Exit.fail(closed("PairingInvalid")),
      Exit.fail(closed("ClaimAmbiguous")),
      Exit.fail(closed("ClaimAmbiguous")),
    ]);
  })
);
