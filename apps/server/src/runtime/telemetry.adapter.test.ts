import { it } from "@effect/vitest";
import { type Cause, Data, Deferred, Effect, Exit, Fiber, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import {
  type ClassifiedFailure,
  type DeclaredOutcome,
  DurableTraceContext,
  NoSpanMetadata,
  type SpanDescriptor,
  TelemetryAttempt,
  TelemetryCount,
  TelemetryGitRevision,
  type TelemetryService,
  TelemetrySpanId,
  TelemetryTraceId,
  type TelemetryWorkRecord,
} from "~/observability/declarations";
import { makeSpanDescriptor } from "~/observability/span-descriptor.test-fixture";
import {
  cloudflareWorkerTelemetry,
  makeWorkerTelemetry,
  observeModelRun,
  observeProviderFetch,
  observeWorkerExecution,
  observeWorkerPromise,
  observeWorkerResponse,
  sanitizeWorkTrace,
  workTraceHeaders,
  workerRelease,
} from "~/runtime/telemetry/telemetry";
import type { WorkerTelemetryEvent } from "~/runtime/telemetry/telemetry-contract";

const release = TelemetryGitRevision.make("0123456789abcdef0123456789abcdef01234567");

const environment = { RELEASE_GIT_SHA: release };

type Collecting = Readonly<{
  telemetry: TelemetryService;
  records: Array<TelemetryWorkRecord>;
  events: Array<WorkerTelemetryEvent>;
}>;

const collecting = (): Collecting => {
  const records: Array<TelemetryWorkRecord> = [];
  const events: Array<WorkerTelemetryEvent> = [];

  return {
    records,
    events,
    telemetry: makeWorkerTelemetry({
      exportWork: (record) => records.push(record),
      exportEvent: (event) => events.push(event),
    }),
  };
};

type ConsoleExports = Readonly<{
  errors: () => ReadonlyArray<ReadonlyArray<unknown>>;
  logs: () => ReadonlyArray<unknown>;
}>;

const capturingConsole = (): ConsoleExports => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

  const exported: ReadonlyArray<ReadonlyArray<unknown>> = log.mock.calls;

  return {
    errors: (): ReadonlyArray<ReadonlyArray<unknown>> => error.mock.calls,
    logs: () => exported.flatMap((call) => call.slice(1)),
  };
};

const rejection = <Value>(work: Promise<Value>): Effect.Effect<unknown, Cause.UnknownError> =>
  Effect.tryPromise(() =>
    work.then(
      () => "The work resolved",
      (cause: unknown) => cause
    )
  );

const succeeded: DeclaredOutcome = { outcome: "succeeded", error: Option.none(), retryable: false };

const SpanMetadata = Data.taggedEnum<SpanDescriptor["metadata"]>();

const modelSpan: SpanDescriptor = {
  release,
  component: "agent",
  operation: "model.openAi",
  trigger: "api",
  spanOperation: "agent.model",
  workKind: "model_call",
  metadata: SpanMetadata.Model({ model: "openai" }),
};

it.effect("rejects with the original error and exports one failed record without its message", () =>
  Effect.gen(function* () {
    const { errors, logs } = capturingConsole();
    const failure = new Error("private-failure-text");

    const thrown = yield* rejection(
      observeWorkerPromise(() => Promise.reject(failure), {
        environment,
        telemetry: cloudflareWorkerTelemetry,
        operation: "workflow.billingCollection",
      })
    );

    expect(thrown).toBe(failure);
    expect(errors()).toEqual([
      [
        expect.stringContaining("ERROR"),
        expect.objectContaining({
          operation: "workflow.billingCollection",
          outcome: "failed",
          release,
          message: "fidy.work operation=workflow.billingCollection outcome=failed statusClass=none",
        }),
      ],
    ]);
    expect(Bun.inspect([...errors(), ...logs()])).not.toContain("private-failure-text");
  })
);

it.effect("resolves with the value and exports one succeeded record with only the release", () =>
  Effect.gen(function* () {
    const { records, events, telemetry } = collecting();
    const observed = workerRelease({ ...environment, API_KEY: "private-environment" });
    expect(observed).toStrictEqual({ RELEASE_GIT_SHA: release });
    const value = { secret: "private-value" };

    const run = (bindings: typeof observed): Effect.Effect<typeof value, Cause.UnknownError> =>
      Effect.tryPromise(() =>
        observeWorkerPromise(() => Promise.resolve(value), {
          environment: bindings,
          telemetry,
          operation: "workflow.billingRefund",
        })
      );

    expect(yield* run(observed)).toBe(value);
    expect(records).toMatchObject([
      { release, operation: "workflow.billingRefund", outcome: "succeeded" },
    ]);
    expect(Bun.inspect([records, events], { depth: 9 })).not.toContain("private-");
    yield* run({ RELEASE_GIT_SHA: release.toUpperCase() });
    yield* run(workerRelease({}));
    expect(records.slice(1).map((record) => record.release)).toEqual(["unknown", "unknown"]);
  })
);

it.effect("returns the same Response and records a 503 as a failed 5xx", () =>
  Effect.gen(function* () {
    const { records, telemetry } = collecting();
    const response = new Response("private-body", { status: 503 });

    const observed = yield* Effect.tryPromise(() =>
      observeWorkerResponse(() => Promise.resolve(response), {
        environment,
        telemetry,
        operation: "worker.core.coordinator",
      })
    );

    expect(observed).toBe(response);
    expect(observed.bodyUsed).toBe(false);
    expect(records).toMatchObject([
      { operation: "worker.core.coordinator", outcome: "failed", statusClass: "5xx" },
    ]);
  })
);

it.effect("keeps an interrupted execution interrupted and records it once", () =>
  Effect.gen(function* () {
    const { records, telemetry } = collecting();
    const started = yield* Deferred.make<void>();

    const fiber = yield* Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      observeWorkerExecution({ environment, telemetry, operation: "worker.core.queue" }),
      Effect.forkChild
    );

    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
    expect(records).toMatchObject([{ operation: "worker.core.queue", outcome: "interrupted" }]);
  })
);

it.effect("records model and provider calls without their body, URL or query", () =>
  Effect.gen(function* () {
    const { records, events, telemetry } = collecting();
    const answer = new Response("private-completion", { status: 200 });

    expect(
      yield* Effect.tryPromise(() =>
        observeModelRun(() => Promise.resolve(answer), { environment, telemetry })
      )
    ).toBe(answer);

    const refused = new Response("private-refusal", { status: 502 });
    const offline = new Error("private-offline");
    const replies = [Promise.resolve(refused), Promise.reject(offline)];
    const received: Array<unknown> = [];

    const provider = Object.assign(
      (...input: Parameters<typeof globalThis.fetch>) => {
        received.push(input);

        return replies.shift() ?? Promise.resolve(answer);
      },
      { preconnect: globalThis.fetch.preconnect }
    );

    const fetcher = observeProviderFetch(provider, { environment, telemetry, provider: "wompi" });
    const url = "https://private-host.invalid/private-path?private-query=1";
    const init = { method: "POST", body: "private-request" };
    expect(yield* Effect.tryPromise(() => fetcher(url, init))).toBe(refused);
    expect(yield* rejection(fetcher(url, init))).toBe(offline);
    expect(received).toEqual([
      [url, init],
      [url, init],
    ]);
    expect(records).toMatchObject([
      { operation: "model.openAi", provider: "openai", statusClass: "2xx", outcome: "succeeded" },
      { operation: "provider.request", provider: "wompi", statusClass: "5xx", outcome: "failed" },
      { operation: "provider.request", provider: "wompi", outcome: "failed" },
    ]);
    expect(records[2]).not.toHaveProperty("statusClass");
    expect(Bun.inspect([records, events], { depth: 9 })).not.toContain("private-");
  })
);

it.effect("keeps both outcomes when the console exporter throws", () =>
  Effect.gen(function* () {
    let attempts = 0;

    const refuse = (): never => {
      attempts += 1;
      throw new Error("Console unavailable");
    };

    vi.spyOn(console, "error").mockImplementation(refuse);
    vi.spyOn(console, "log").mockImplementation(refuse);

    const observation = {
      environment,
      telemetry: cloudflareWorkerTelemetry,
      operation: "workflow.releaseSmoke",
    } as const;

    const failure = new Error("Original");
    expect(
      yield* Effect.tryPromise(() => observeWorkerPromise(() => Promise.resolve(7), observation))
    ).toBe(7);
    expect(yield* rejection(observeWorkerPromise(() => Promise.reject(failure), observation))).toBe(
      failure
    );
    expect(attempts).toBe(4);
  })
);

it.effect("exports a child span inside its Worker execution's trace and release", () =>
  Effect.gen(function* () {
    const { records, events, telemetry } = collecting();
    const bindings = { ...environment, API_KEY: "private-environment" };

    yield* telemetry.span(makeSpanDescriptor(), Effect.void).pipe(
      observeWorkerExecution({
        environment: bindings,
        telemetry,
        operation: "worker.core.maintenance",
      })
    );

    const [child, root] = events;
    expect(events).toHaveLength(2);
    expect(root).toMatchObject({ release, data: { "fidy.operation": "worker.core.maintenance" } });
    expect(root).not.toHaveProperty("parentSpanId");
    expect(child).toMatchObject({
      release,
      traceId: root?.traceId,
      parentSpanId: root?.spanId,
      data: { "fidy.operation": "agent.hostedTurn" },
    });
    expect(child?.spanId).not.toBe(root?.spanId);
    expect(records).toMatchObject([{ traceId: root?.traceId, spanId: root?.spanId }]);
    expect(Bun.inspect([records, events], { depth: 9 })).not.toContain("private-");
  })
);

const coordinatesOf = Schema.decodeUnknownSync(
  Schema.Struct({ traceId: TelemetryTraceId, spanId: TelemetrySpanId })
);

const ClassifiedFailureCase = Data.taggedEnum<ClassifiedFailure>();

it.effect("exports a bounded model span and its failure event without the private cause", () =>
  Effect.gen(function* () {
    const { logs } = capturingConsole();
    const telemetry = cloudflareWorkerTelemetry;

    const exit = yield* telemetry
      .span(
        modelSpan,
        Effect.gen(function* () {
          yield* Effect.forEach(
            Array.from({ length: 18 }, (_, index) => TelemetryAttempt.make(index + 1)),
            (attempt) =>
              telemetry.addBreadcrumb({
                category: "agent",
                action: "retry_started",
                component: "agent",
                outcome: Option.none(),
                error: Option.none(),
                attempt: Option.some(attempt),
                durationMilliseconds: Option.none(),
              })
          );
          yield* telemetry.recordModelUsage({
            attempt: TelemetryAttempt.make(2),
            inputTokens: TelemetryCount.make(31),
            outputTokens: TelemetryCount.make(17),
          });
          yield* telemetry.recordOutcome({
            outcome: "failed",
            error: Option.some("model_response_rejected"),
            retryable: true,
          });
          yield* telemetry.captureFailure(
            ClassifiedFailureCase.ExhaustedOperationalFailure({
              component: "agent",
              operation: "model.openAi",
              error: "model_response_rejected",
              provider: Option.some("openai"),
              retryable: true,
              cause: new Error("private-prompt private-credential https://private.invalid"),
            })
          );

          return yield* Effect.fail("private-failure");
        })
      )
      .pipe(Effect.exit);

    expect(exit).toStrictEqual(Exit.fail("private-failure"));
    const exported = logs();
    expect(exported).toHaveLength(2);
    const [failure, span] = exported;
    expect(span).toMatchObject({
      event: "span",
      release,
      error: "model_response_rejected",
      breadcrumbs: Array.from({ length: 16 }, (_, index) => ({
        attempt: Option.some(index + 3),
      })),
      data: {
        "gen_ai.request.model": "openai",
        "fidy.attempt": 2,
        "gen_ai.usage.input_tokens": 31,
        "gen_ai.usage.output_tokens": 17,
        "fidy.outcome": "failed",
        "fidy.retryable": true,
      },
    });
    expect(span).toHaveProperty("breadcrumbs.length", 16);
    expect(failure).toMatchObject({
      event: "failure",
      release,
      provider: "openai",
      retryable: true,
      message:
        "fidy.failure component=agent operation=model.openAi error=model_response_rejected classification=ExhaustedOperationalFailure",
    });

    expect(coordinatesOf(failure)).toEqual(coordinatesOf(span));
    expect(Bun.inspect(exported, { depth: 9 })).not.toContain("private");
  })
);

it.effect("leaves results unchanged and no span active when every sink throws", () =>
  Effect.gen(function* () {
    const refuse = (): never => {
      throw new Error("Sink unavailable");
    };

    const telemetry = makeWorkerTelemetry({ exportWork: refuse, exportEvent: refuse });
    const descriptor = makeSpanDescriptor();

    const active = yield* telemetry.span(
      descriptor,
      Effect.gen(function* () {
        const context = Option.getOrThrow(yield* telemetry.captureDurableContext);
        expect(yield* telemetry.isActiveSpan(context, descriptor.operation)).toBe(true);

        return context;
      })
    );

    expect(yield* telemetry.isActiveSpan(active, descriptor.operation)).toBe(false);
    expect(yield* telemetry.captureDurableContext).toEqual(Option.none());
    const failed = telemetry.span(descriptor, Effect.fail("application-failure"));
    expect(yield* Effect.exit(failed)).toStrictEqual(Exit.fail("application-failure"));
  })
);

const day = 86_400_000;

const now = 2 * day;

const context = DurableTraceContext.make({
  version: 1,
  traceId: TelemetryTraceId.make("0123456789abcdef0123456789abcdef"),
  parentSpanId: TelemetrySpanId.make("0123456789abcdef"),
  sampled: true,
  capturedAtUnixMilliseconds: now,
});

const zeroTrace = { ...context, traceId: "0".repeat(32) };

it.effect.each([
  ["captured now", context, true],
  ["exactly a day old", { ...context, capturedAtUnixMilliseconds: now - day }, true],
  ["older than a day", { ...context, capturedAtUnixMilliseconds: now - day - 1 }, false],
  ["from the future", { ...context, capturedAtUnixMilliseconds: now + 1 }, false],
  ["with an extra field", { ...context, baggage: "private" }, false],
  ["with a zero trace id", zeroTrace, false],
  ["that is not an object", "00-private", false],
] as const)("continues only a valid fresh trace context: %s", ([_name, traceContext, valid]) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    const work = { id: "work", nested: { kept: true }, traceContext };
    const expected = { id: "work", nested: { kept: true } };

    expect(yield* workTraceHeaders(work)).toStrictEqual(
      valid
        ? { "x-fidy-traceparent": "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01" }
        : {}
    );
    expect(yield* sanitizeWorkTrace(work)).toStrictEqual(
      valid ? { ...expected, traceContext } : expected
    );
    expect(work).toHaveProperty("traceContext", traceContext);
  })
);

it.effect("runs the work and exports nothing when the span metadata cannot be read", () =>
  Effect.gen(function* () {
    const { events, telemetry } = collecting();

    const hostile: SpanDescriptor = {
      ...makeSpanDescriptor(),
      workKind: "hosted_turn",
      get metadata(): typeof NoSpanMetadata.Type {
        throw new Error("Metadata unavailable");
      },
    };

    expect(yield* telemetry.span(hostile, Effect.succeed("completed"))).toBe("completed");
    expect(events).toEqual([]);
  })
);

it.effect("traces at most 1,024 spans at once and regains capacity after completion", () =>
  Effect.gen(function* () {
    const { events, telemetry } = collecting();
    const gate = yield* Deferred.make<void>();
    const descriptor = makeSpanDescriptor();
    const probe = telemetry.span(descriptor, telemetry.captureDurableContext);

    const held = yield* Effect.forEach(Array.from({ length: 1023 }), () =>
      telemetry
        .span(descriptor, Deferred.await(gate))
        .pipe(Effect.forkChild({ startImmediately: true }))
    );

    expect(Option.isSome(yield* probe)).toBe(true);

    const last = yield* telemetry
      .span(descriptor, Deferred.await(gate))
      .pipe(Effect.forkChild({ startImmediately: true }));

    expect(yield* probe).toEqual(Option.none());
    expect(events).toHaveLength(1);
    yield* Deferred.succeed(gate, undefined);
    yield* Effect.forEach([...held, last], Fiber.join, { discard: true });
    expect(events).toHaveLength(1025);
    expect(Option.isSome(yield* probe)).toBe(true);
  })
);

it.effect("keeps a declared rejection on a typed failure but exports a defect as failed", () =>
  Effect.gen(function* () {
    const { events, telemetry } = collecting();
    const descriptor = makeSpanDescriptor();

    const declaring = (
      outcome: DeclaredOutcome,
      end: Effect.Effect<never, string>
    ): Effect.Effect<never, string> =>
      telemetry.span(descriptor, Effect.andThen(telemetry.recordOutcome(outcome), end));

    const rejected: DeclaredOutcome = {
      outcome: "rejected",
      error: Option.some("model_response_rejected"),
      retryable: false,
    };

    yield* Effect.exit(declaring(rejected, Effect.fail("typed")));
    yield* Effect.exit(declaring(succeeded, Effect.die("defect")));
    yield* Effect.exit(declaring(rejected, Effect.die("defect")));
    yield* Effect.exit(declaring(succeeded, Effect.fail("typed")));
    expect(events).toMatchObject([
      { error: "model_response_rejected", data: { "fidy.outcome": "rejected" } },
      { error: "unexpected_defect", data: { "fidy.outcome": "failed" } },
      { error: "unexpected_defect", data: { "fidy.outcome": "failed" } },
      { error: "operational_failure", data: { "fidy.outcome": "failed" } },
    ]);
  })
);

it.effect("exports model usage from a model round and drops it from an ordinary operation", () =>
  Effect.gen(function* () {
    const { events, telemetry } = collecting();

    const usage = telemetry.recordModelUsage({
      attempt: TelemetryAttempt.make(3),
      inputTokens: TelemetryCount.make(41),
      outputTokens: TelemetryCount.make(5),
    });

    const metadata = NoSpanMetadata.make({});
    const base = { ...makeSpanDescriptor(), metadata };
    yield* telemetry.span({ ...base, workKind: "model_round" }, usage);
    yield* telemetry.span({ ...base, workKind: "canonical_operation" }, usage);

    const common = {
      "fidy.component": "agent",
      "fidy.operation": "agent.hostedTurn",
      "fidy.trigger": "api",
      "fidy.outcome": "succeeded",
      "fidy.retryable": false,
    };

    expect(events.map((event) => event.event === "span" && event.data)).toEqual([
      {
        ...common,
        "fidy.work_kind": "model_round",
        "gen_ai.request.model": "hosted_inference",
        "gen_ai.usage.input_tokens": 41,
        "gen_ai.usage.output_tokens": 5,
        "fidy.attempt": 3,
      },
      { ...common, "fidy.work_kind": "canonical_operation" },
    ]);
  })
);
