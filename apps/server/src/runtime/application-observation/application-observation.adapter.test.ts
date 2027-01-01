import { it } from "@effect/vitest";
import { Data, Effect, Exit, Option } from "effect";
import { expect } from "vitest";
import { CanonicalOperationId } from "~/canonical-operations/model.pure";
import {
  HostedInferenceError,
  HostedInferenceFailureReason,
} from "~/hosted-inference/declarations";
import type { SpanDescriptor, TelemetryService } from "~/observability/declarations";
import { Telemetry } from "~/observability/operations";
import { makeWorkerTelemetry } from "~/runtime/telemetry/telemetry";
import type { WorkerTelemetryEvent } from "~/runtime/telemetry/telemetry-contract";
import {
  observeApplicationOperation,
  observeCanonicalResponse,
  observeHostedResponse,
} from "./application-observation";

const listing = CanonicalOperationId.make("transactions.listTransactions");

const SpanMetadata = Data.taggedEnum<SpanDescriptor["metadata"]>();

type Collecting = Readonly<{ telemetry: TelemetryService; events: Array<WorkerTelemetryEvent> }>;

const collecting = (): Collecting => {
  const events: Array<WorkerTelemetryEvent> = [];

  return {
    events,
    telemetry: makeWorkerTelemetry({
      exportWork: () => undefined,
      exportEvent: (event) => events.push(event),
    }),
  };
};

const failedRound = (failure: HostedInferenceError): Effect.Effect<never, HostedInferenceError> =>
  observeApplicationOperation(Effect.fail(failure), {
    component: "agent",
    operation: "agent.modelRound",
    trigger: "api",
    spanOperation: "agent.model",
    workKind: "model_round",
    metadata: SpanMetadata.None(),
  });

it.effect.each([
  [200, "succeeded", undefined],
  [399, "succeeded", undefined],
  [400, "rejected", undefined],
  [403, "rejected", undefined],
  [499, "rejected", undefined],
  [503, "failed", "operational_failure"],
] as const)("records a canonical %i as %s and returns it unread", ([status, outcome, error]) =>
  Effect.gen(function* () {
    const { telemetry, events } = collecting();
    const response = new Response("private-body", { status });

    const observed = yield* observeCanonicalResponse(Effect.succeed(response), listing).pipe(
      Effect.provideService(Telemetry, telemetry)
    );

    expect(observed).toBe(response);
    expect(observed.bodyUsed).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "span", spanOperation: "fidy.operation" });
    expect(events[0]).toHaveProperty("data", {
      "fidy.component": "api",
      "fidy.operation": "transactions.listTransactions",
      "fidy.trigger": "api",
      "fidy.work_kind": "canonical_operation",
      "fidy.outcome": outcome,
      "fidy.retryable": false,
    });
    expect(Option.fromNullishOr(events[0]?.error)).toEqual(Option.fromNullishOr(error));
  })
);

const failure = (
  reason: HostedInferenceFailureReason,
  retryable: boolean = false
): HostedInferenceError =>
  new HostedInferenceError({ reason, retryable, retryAfter: Option.none() });

it.effect("nests a model round in its hosted Turn and passes its typed failure through", () =>
  Effect.gen(function* () {
    const { telemetry, events } = collecting();
    const unavailable = failure(HostedInferenceFailureReason.ProviderUnavailable(), true);

    const exit = yield* observeHostedResponse(failedRound(unavailable), {
      trigger: "queue",
      parent: Option.none(),
      release: "unknown",
    }).pipe(Effect.provideService(Telemetry, telemetry), Effect.exit);

    expect(exit).toStrictEqual(Exit.fail(unavailable));
    const spans = events.filter((event) => event.event === "span");
    const [round, turn] = spans;
    expect(spans).toHaveLength(2);
    expect(turn?.data).toMatchObject({
      "fidy.operation": "agent.hostedTurn",
      "fidy.work_kind": "hosted_turn",
      "fidy.trigger": "queue",
    });
    expect(turn).not.toHaveProperty("parentSpanId");
    expect(round).toMatchObject({
      traceId: turn?.traceId,
      parentSpanId: turn?.spanId,
      data: { "fidy.operation": "agent.modelRound", "fidy.work_kind": "model_round" },
    });
  })
);

it.effect("runs the work and returns its Response without a Telemetry service", () =>
  Effect.gen(function* () {
    const response = new Response("answer", { status: 200 });

    expect(yield* observeCanonicalResponse(Effect.succeed(response), listing)).toBe(response);
  })
);

const Reason = HostedInferenceFailureReason;

it.effect.each([
  [Reason.ProviderQuotaExceeded(), "failed", "model_provider_quota_exceeded", false],
  [Reason.ProviderUnavailable(), "failed", "model_unavailable", true],
  [Reason.CapacityExceeded({ inputTokens: 9 }), "failed", "capacity_exceeded", false],
  [
    Reason.InvalidOutput({ description: "Hosted tool arguments were invalid" }),
    "rejected",
    "model_tool_arguments_rejected",
    false,
  ],
  [
    Reason.InvalidOutput({ description: "Hosted provider response was invalid" }),
    "rejected",
    "model_provider_response_rejected",
    false,
  ],
  [Reason.StructuredOutputExceeded(), "rejected", "model_response_rejected", false],
] as const)("classifies a failed model round: %o", ([reason, outcome, error, retryable]) =>
  Effect.gen(function* () {
    const { telemetry, events } = collecting();
    const thrown = failure(reason, retryable);

    const exit = yield* failedRound(thrown).pipe(
      Effect.provideService(Telemetry, telemetry),
      Effect.exit
    );

    expect(exit).toStrictEqual(Exit.fail(thrown));
    expect(events.filter((event) => event.event === "span")).toMatchObject([
      { error, data: { "fidy.outcome": outcome, "fidy.retryable": retryable } },
    ]);
    expect(events.filter((event) => event.event === "failure")).toHaveLength(
      outcome === "failed" ? 1 : 0
    );
  })
);
