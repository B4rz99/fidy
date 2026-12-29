import { expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer, Option } from "effect";
import {
  DefectFailure,
  DurableTraceContext,
  type SpanDescriptor,
  type TelemetryAdapter,
  TelemetryAttempt,
  TelemetryCount,
  TelemetryHttpStatus,
  type TelemetryService,
  TelemetrySpan,
  TelemetrySpanId,
  TelemetryTraceId,
} from "./declarations";
import {
  DisabledTelemetryResource,
  Telemetry,
  TelemetryDisabled,
  decodeTraceParent,
  encodeTraceParent,
  makeTelemetryService,
} from "./operations";
import { makeSpanDescriptor } from "./span-descriptor.test-fixture";

const traceId = TelemetryTraceId.make("0af7651916cd43dd8448eb211c80319c");

const spanId = TelemetrySpanId.make("b7ad6b7169203331");

const span = TelemetrySpan.make({ traceId, spanId, sampled: true, state: "adapter" });

const descriptor = makeSpanDescriptor();

const round: SpanDescriptor = { ...descriptor, operation: "agent.modelRound" };

const traceparent = `00-${traceId}-${spanId}`;

const serviceWith = (adapter: Partial<TelemetryAdapter>): TelemetryService =>
  makeTelemetryService({ ...DisabledTelemetryResource.adapter, ...adapter });

const recordEverything = (telemetry: TelemetryService): Effect.Effect<void> =>
  Effect.all(
    [
      telemetry.recordOutcome({ outcome: "succeeded", error: Option.none(), retryable: false }),
      telemetry.recordResponseStatus(TelemetryHttpStatus.make(200)),
      telemetry.captureFailure(
        DefectFailure.make({
          component: "agent",
          operation: "agent.hostedTurn",
          error: "unexpected_defect",
          cause: "private",
        })
      ),
      telemetry.addBreadcrumb({
        category: "agent",
        action: "model_started",
        component: "agent",
        outcome: Option.none(),
        error: Option.none(),
        attempt: Option.none(),
        durationMilliseconds: Option.none(),
      }),
      telemetry.recordModelUsage({
        attempt: TelemetryAttempt.make(1),
        inputTokens: TelemetryCount.make(2),
        outputTokens: TelemetryCount.make(3),
      }),
    ],
    { discard: true }
  );

it.each([
  ["00", false],
  ["01", true],
])("carries a trace context as a traceparent with flag %s", (flag, sampled) => {
  const context = DurableTraceContext.make({
    version: 1,
    traceId,
    parentSpanId: spanId,
    sampled,
    capturedAtUnixMilliseconds: 1234,
  });

  expect(encodeTraceParent(context)).toBe(`${traceparent}-${flag}`);
  expect(
    decodeTraceParent({
      value: Option.some(`${traceparent}-${flag}`),
      receivedAtUnixMilliseconds: 1234,
    })
  ).toStrictEqual(Option.some(context));
});

it.each([`${traceparent}-02`, `${traceparent}-01-extra`, `extra ${traceparent}-01`])(
  "refuses the traceparent %s",
  (value) => {
    expect(
      decodeTraceParent({ value: Option.some(value), receivedAtUnixMilliseconds: 1234 })
    ).toStrictEqual(Option.none());
  }
);

it.effect.each([Exit.succeed("done"), Exit.fail("refused"), Exit.die("broken")])(
  "returns %s unchanged from disabled telemetry",
  (exit) =>
    Effect.gen(function* () {
      const telemetry = Context.get(yield* Layer.build(TelemetryDisabled), Telemetry);
      const contexts: Array<unknown> = [];

      const work = recordEverything(telemetry).pipe(
        Effect.andThen(telemetry.captureDurableContext),
        Effect.tap((context) => Effect.sync(() => contexts.push(context))),
        Effect.andThen(exit)
      );

      expect(yield* Effect.exit(telemetry.span(descriptor, work))).toStrictEqual(exit);
      expect(yield* Effect.exit(telemetry.continueSpan({}, descriptor, work))).toStrictEqual(exit);
      expect(contexts).toStrictEqual([Option.none(), Option.none()]);
    })
);

it.effect("keeps a span active only while its work runs and only for its operation", () =>
  Effect.gen(function* () {
    const telemetry = serviceWith({ startSpan: () => Effect.succeedSome(span) });

    const context = yield* telemetry.span(
      descriptor,
      Effect.gen(function* () {
        const active = Option.getOrThrow(yield* telemetry.captureDurableContext);
        expect(yield* telemetry.isActiveSpan(active, "agent.hostedTurn")).toBe(true);
        expect(yield* telemetry.isActiveSpan(active, "agent.modelRound")).toBe(false);

        return active;
      })
    );

    expect(yield* telemetry.isActiveSpan(context, "agent.hostedTurn")).toBe(false);
  })
);

it.effect("gives spans in an unobserved root span no parent, even inside another span", () =>
  Effect.gen(function* () {
    const parents: Array<Option.Option<string>> = [];

    const telemetry = serviceWith({
      startSpan: ({ operation }, parent) =>
        Effect.sync(() => {
          parents.push(Option.map(parent, ({ parentSpanId }) => parentSpanId));

          return operation === round.operation ? Option.none() : Option.some(span);
        }),
    });

    const nested = telemetry.span(descriptor, Effect.void);

    yield* telemetry.span(descriptor, Effect.andThen(telemetry.rootSpan(round, nested), nested));

    expect(parents).toStrictEqual([
      Option.none(),
      Option.none(),
      Option.none(),
      Option.some(spanId),
    ]);
  })
);

it.effect.each<readonly [string, TelemetryAdapter["startSpan"]]>([
  [
    "throws when it starts a span",
    (): never => {
      throw new Error("start");
    },
  ],
  [
    "returns a span that throws when it is read",
    (): Effect.Effect<Option.Option<TelemetrySpan>> =>
      Effect.succeedSome({
        ...span,
        get traceId(): never {
          throw new Error("read");
        },
      }),
  ],
])("runs nested work without a durable context when the adapter %s", ([, startSpan]) =>
  Effect.gen(function* () {
    const telemetry = serviceWith({ startSpan });
    const nested = telemetry.span(round, telemetry.captureDurableContext);

    expect(yield* telemetry.span(descriptor, nested)).toStrictEqual(Option.none());
  })
);

it.effect("keeps the failure of the work when every other adapter method throws", () =>
  Effect.gen(function* () {
    const called: Array<string> = [];

    const refuse = (method: string) => (): never => {
      called.push(method);
      throw new Error(method);
    };

    const telemetry = serviceWith({
      startSpan: () => Effect.succeedSome(span),
      recordOutcome: refuse("recordOutcome"),
      recordResponseStatus: refuse("recordResponseStatus"),
      captureFailure: refuse("captureFailure"),
      addBreadcrumb: refuse("addBreadcrumb"),
      recordModelUsage: refuse("recordModelUsage"),
      finishSpan: refuse("finishSpan"),
    });

    const work = Effect.andThen(recordEverything(telemetry), Effect.fail("refused"));

    expect(yield* Effect.exit(telemetry.span(descriptor, work))).toStrictEqual(
      Exit.fail("refused")
    );
    expect(called).toEqual([
      "recordOutcome",
      "recordResponseStatus",
      "captureFailure",
      "addBreadcrumb",
      "recordModelUsage",
      "finishSpan",
    ]);
  })
);
