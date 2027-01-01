import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Tracer } from "effect";
import {
  Headers,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import {
  type DeclaredOutcome,
  ProviderSpanMetadata,
  type SpanDescriptor,
  type TelemetryAdapter,
  TelemetryAttempt,
  type TelemetryCode,
  TelemetryRegistry,
  TelemetrySpanId,
  TelemetryTraceId,
} from "~/observability/declarations";
import {
  DisabledTelemetryResource,
  Telemetry,
  makeTelemetryService,
} from "~/observability/operations";
import { OutboundHttpFailure, type OutboundHttpResponse } from "~/outbound-http/declarations";
import { renderedFailure } from "~/test-support/credential-evidence-harness";
import { providerTransport } from "./transport";

type Provider = Parameters<typeof providerTransport>[0];

type Respond = (
  request: HttpClientRequest.HttpClientRequest,
  signal: AbortSignal
) => Effect.Effect<Response, HttpClientError.HttpClientError>;

const url = "https://host-secret.example/path-secret?query=secret";

const credentials = {
  authorization: "Bearer authorization-secret",
  "cf-access-token": "access-secret",
  "idempotency-key": "idempotency-secret",
  "x-api-key": "api-key-secret",
};

const request = HttpClientRequest.post(url, {
  headers: credentials,
  body: HttpBody.text("body-secret", "text/plain"),
});

const span = {
  traceId: TelemetryTraceId.make("1".repeat(32)),
  spanId: TelemetrySpanId.make("2".repeat(16)),
  sampled: true,
  state: undefined,
};

const responding =
  (body: BodyInit, init: ResponseInit = {}): Respond =>
  () =>
    Effect.sync(() => new Response(body, init));

type Seen = {
  readonly headers: Array<Readonly<Record<string, string>>>;
  readonly redactedNames: Array<string | RegExp>;
  readonly spans: Array<Tracer.NativeSpan>;
  readonly descriptors: Array<SpanDescriptor>;
  readonly statuses: Array<number>;
  readonly outcomes: Array<DeclaredOutcome>;
  finished: number;
};

type Attempt = Readonly<{
  seen: Seen;
  call: Effect.Effect<OutboundHttpResponse, OutboundHttpFailure>;
}>;

const attempt = (
  respond: Respond,
  provider: Provider = "kapso",
  overrides: Partial<TelemetryAdapter> = {}
): Attempt => {
  const seen: Seen = {
    headers: [],
    redactedNames: [],
    spans: [],
    descriptors: [],
    statuses: [],
    outcomes: [],
    finished: 0,
  };

  const telemetry = makeTelemetryService({
    ...DisabledTelemetryResource.adapter,
    startSpan: (descriptor) =>
      Effect.sync(() => {
        seen.descriptors.push(descriptor);

        return Option.some(span);
      }),
    finishSpan: () =>
      Effect.sync(() => {
        seen.finished += 1;
      }),
    recordOutcome: (_span, outcome) => Effect.sync(() => seen.outcomes.push(outcome)),
    recordResponseStatus: (_span, status) => Effect.sync(() => seen.statuses.push(status)),
    ...overrides,
  });

  const client = HttpClient.make((sent, _url, signal) =>
    Effect.gen(function* () {
      seen.headers.push({ ...sent.headers });
      seen.redactedNames.push(...(yield* Headers.CurrentRedactedNames));

      return HttpClientResponse.fromWeb(sent, yield* respond(sent, signal));
    })
  );

  const call = providerTransport(provider)(client)
    .execute(request, 4)
    .pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, true),
      Effect.provideService(Telemetry, telemetry),
      Effect.withTracer(
        Tracer.make({
          span: (options) => {
            const started = new Tracer.NativeSpan(options);
            seen.spans.push(started);

            return started;
          },
        })
      )
    );

  return { seen, call };
};

const failure = (
  reason: OutboundHttpFailure["reason"],
  status: Option.Option<number>
): OutboundHttpFailure =>
  new OutboundHttpFailure({ reason, responseStatus: status, responseHeaders: Headers.empty });

const succeeded = { outcome: "succeeded", error: Option.none(), retryable: false } as const;

const rejected = { outcome: "rejected", error: Option.none(), retryable: false } as const;

const interrupted = { outcome: "interrupted", error: Option.none(), retryable: false } as const;

const failed = (error: TelemetryCode<"error">): DeclaredOutcome => ({
  outcome: "failed",
  error: Option.some(error),
  retryable: false,
});

const policies: Readonly<
  Record<
    Provider,
    Readonly<{ credentials: Array<string>; retained: Readonly<Record<string, string>> }>
  >
> = {
  openai: { credentials: ["authorization"], retained: { "content-type": "text/plain" } },
  bancolombia: { credentials: ["authorization"], retained: {} },
  github: { credentials: [], retained: { location: "/next" } },
  microsoft: { credentials: [], retained: {} },
  google: { credentials: [], retained: {} },
  apple: { credentials: [], retained: {} },
  "cloudflare-access": { credentials: ["cf-access-token"], retained: {} },
  "cloudflare-dns": { credentials: [], retained: {} },
  kapso: { credentials: ["x-api-key"], retained: {} },
  resend: { credentials: ["authorization", "idempotency-key"], retained: {} },
  wompi: { credentials: ["authorization"], retained: {} },
};

it.effect.each(TelemetryRegistry.provider.filter((provider) => provider !== "cloudflare-workers"))(
  "observes one %s call without its URL, credentials, body or trace headers",
  (provider) =>
    Effect.gen(function* () {
      const { credentials: redacted, retained } = policies[provider];

      const { seen, call } = attempt(
        responding("abcd", {
          headers: { "content-type": "text/plain", location: "/next", "set-cookie": "a=secret" },
        }),
        provider
      );

      expect(yield* call).toStrictEqual({
        status: 200,
        headers: Headers.fromInput(retained),
        body: new TextEncoder().encode("abcd"),
      });
      expect(seen.headers).toStrictEqual([{ ...request.headers }]);
      expect(seen.redactedNames).toEqual(expect.arrayContaining(redacted));
      expect(
        seen.spans.map(({ name, attributes, events }) => [
          name,
          Object.fromEntries(attributes),
          events,
        ])
      ).toStrictEqual([
        [
          "provider.request",
          {
            "fidy.provider": provider,
            "http.request.method": "POST",
            "http.response.status_class": "2xx",
            "fidy.transport_outcome": "response",
          },
          [],
        ],
      ]);
      expect(seen.descriptors).toStrictEqual([
        {
          component: "api",
          operation: "provider.request",
          trigger: "api",
          spanOperation: "http.client",
          workKind: "provider_call",
          metadata: ProviderSpanMetadata.make({
            provider,
            attempt: TelemetryAttempt.make(1),
            status: Option.none(),
          }),
        },
      ]);
      expect(seen.statuses).toStrictEqual([200]);
      expect(seen.outcomes).toStrictEqual([succeeded]);
      expect(seen.finished).toBe(1);
    })
);

it.effect.each([
  [399, succeeded],
  [400, rejected],
  [403, rejected],
  [499, rejected],
  [500, failed("provider_unavailable")],
  [503, failed("provider_unavailable")],
] as const)(
  "returns status %i to the caller and classifies its observation",
  ([status, expected]) =>
    Effect.gen(function* () {
      const { seen, call } = attempt(responding("abcd", { status }));

      expect(yield* call).toStrictEqual({
        status,
        headers: Headers.empty,
        body: new TextEncoder().encode("abcd"),
      });
      expect(seen.statuses).toStrictEqual([status]);
      expect(seen.outcomes).toStrictEqual([expected]);
    })
);

it.effect("returns empty bytes for a response without a body", () =>
  Effect.gen(function* () {
    const { call } = attempt(() => Effect.succeed(new Response(null, { status: 204 })));

    expect(yield* call).toStrictEqual({
      status: 204,
      headers: Headers.empty,
      body: new Uint8Array(0),
    });
  })
);

it.effect.each([
  { excess: "declared length", headers: { "content-length": "5" }, expectedPulls: 0 },
  { excess: "streamed content", headers: { "content-length": "4" }, expectedPulls: 2 },
])("cancels a body whose $excess passes the limit", ({ headers, expectedPulls }) =>
  Effect.gen(function* () {
    let pulls = 0;
    let cancelled = false;

    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller): void => {
          pulls += 1;
          controller.enqueue(new Uint8Array(pulls === 1 ? 4 : 1));
        },
        cancel: (): void => {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );

    const { seen, call } = attempt(responding(body, { headers }));

    expect(yield* Effect.flip(call)).toStrictEqual(failure("response-too-large", Option.some(200)));
    expect(pulls).toBe(expectedPulls);
    expect(cancelled).toBe(true);
    expect(seen.statuses).toStrictEqual([200]);
    expect(seen.outcomes).toStrictEqual([failed("capacity_exceeded")]);
  })
);

it.effect("cancels a pending request when its caller is interrupted", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<AbortSignal>();

    const { seen, call } = attempt((_request, signal) =>
      Deferred.succeed(started, signal).pipe(Effect.andThen(Effect.never))
    );

    const fiber = yield* Effect.forkChild(call);
    const signal = yield* Deferred.await(started);
    expect(signal.aborted).toBe(false);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(seen.statuses).toStrictEqual([]);
    expect(seen.outcomes).toStrictEqual([interrupted]);
  })
);

it.effect("cancels a streaming body when its caller is interrupted", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    let cancelled = false;

    const body = new ReadableStream<Uint8Array>(
      {
        pull: (): void => {
          Deferred.doneUnsafe(reading, Effect.void);
        },
        cancel: (): void => {
          cancelled = true;
        },
      },
      { highWaterMark: 0 }
    );

    const { seen, call } = attempt(responding(body));
    const fiber = yield* Effect.forkChild(call);
    yield* Deferred.await(reading);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);

    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(cancelled).toBe(true);
    expect(seen.outcomes).toStrictEqual([interrupted]);
  })
);

const broken = (): never => {
  throw new Error("exporter-broken");
};

it.effect.each([
  ["starting", { startSpan: broken }],
  ["recording", { finishSpan: broken, recordOutcome: broken, recordResponseStatus: broken }],
] as const)("returns the response when the telemetry exporter breaks while %s", ([, overrides]) =>
  Effect.gen(function* () {
    const response = yield* attempt(responding("abcd"), "kapso", overrides).call;

    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(response.body)).toBe("abcd");
  })
);

type Refused = Readonly<{
  request: HttpClientRequest.HttpClientRequest;
  response: HttpClientResponse.HttpClientResponse;
  description: string;
  cause: Error;
}>;

const refused = (sent: HttpClientRequest.HttpClientRequest): Refused => ({
  request: sent,
  response: HttpClientResponse.fromWeb(
    sent,
    new Response("response-secret", { status: 502, headers: { "x-private": "header-secret" } })
  ),
  description: "description-secret",
  cause: new Error("cause-secret"),
});

type ReasonClass = new (input: Refused) => HttpClientError.HttpClientError["reason"];

it.effect.each<readonly [string, ReasonClass, Option.Option<number>]>([
  ["TransportError", HttpClientError.TransportError, Option.none()],
  ["EncodeError", HttpClientError.EncodeError, Option.none()],
  ["InvalidUrlError", HttpClientError.InvalidUrlError, Option.none()],
  ["StatusCodeError", HttpClientError.StatusCodeError, Option.some(502)],
  ["DecodeError", HttpClientError.DecodeError, Option.some(502)],
  ["EmptyBodyError", HttpClientError.EmptyBodyError, Option.some(502)],
])("reports a %s as a failed transport without private details", ([, ReasonError, status]) =>
  Effect.gen(function* () {
    const { seen, call } = attempt((sent) =>
      Effect.fail(new HttpClientError.HttpClientError({ reason: new ReasonError(refused(sent)) }))
    );

    const actual = yield* Effect.flip(call);

    expect(actual).toStrictEqual(failure("transport-failed", status));
    expect(yield* renderedFailure(actual)).not.toContain("secret");
    expect(seen.statuses).toStrictEqual(Option.toArray(status));
    expect(seen.outcomes).toStrictEqual([failed("provider_unavailable")]);
    expect(seen.spans[0]?.attributes.get("fidy.transport_outcome")).toBe("failure");
  })
);

it.effect("reports a failing response stream without private details", () =>
  Effect.gen(function* () {
    const body = new ReadableStream({
      pull: (controller): void => {
        controller.error(new Error("stream-secret"));
      },
    });

    const { seen, call } = attempt(responding(body, { headers: { "x-private": "header-secret" } }));
    const actual = yield* Effect.flip(call);

    expect(actual).toStrictEqual(failure("response-body-failed", Option.some(200)));
    expect(yield* renderedFailure(actual)).not.toContain("secret");
    expect(seen.outcomes).toStrictEqual([failed("invalid_response")]);
  })
);
