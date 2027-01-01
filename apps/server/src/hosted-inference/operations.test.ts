import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Schema } from "effect";
import { CanonicalOperationId } from "~/canonical-operations/model.pure";
import {
  HostedInferenceError,
  HostedInferenceFailureReason,
  type HostedInferenceService,
  type HostedTextRequest,
  type HostedTextResult,
  HostedToolCallMaximum,
} from "./declarations";
import { hostedInitialTextContext } from "./inference-context.test-fixture";
import { makeHostedInferenceFixture } from "./inference-stub.test-fixture";

type Provider = Effect.Effect<void, HostedInferenceError>;

type Step = "execute" | "discard" | "repair" | "execute repaired" | "discard repaired";

type Steps = Readonly<Record<Step, Effect.Effect<void, HostedInferenceError>>>;

type TextCall = Parameters<Parameters<typeof makeHostedInferenceFixture>[0]["generate"]>[0];

type Scripted = Readonly<{
  inference: HostedInferenceService;
  requests: ReadonlyArray<TextCall | "structured">;
}>;

type Scenario = Readonly<{
  title: string;
  kinds: ReadonlyArray<"text" | "structured">;
  provider: ReadonlyArray<Provider>;
  preparations: ReadonlyArray<Provider>;
  steps: ReadonlyArray<readonly [Step, Exit.Exit<void, HostedInferenceError>]>;
  calls: number;
}>;

const failure = (reason: HostedInferenceFailureReason, retryable = false): HostedInferenceError =>
  new HostedInferenceError({ reason, retryable, retryAfter: Option.none() });

const unavailable = failure(HostedInferenceFailureReason.ProviderUnavailable(), true);

const rejected = failure(HostedInferenceFailureReason.ProviderUnavailable());

const invalid = failure(
  HostedInferenceFailureReason.InvalidOutput({
    description: "Hosted provider response was invalid",
  })
);

const refused = Exit.fail(failure(HostedInferenceFailureReason.InvalidAuthority()));

const interruption = Cause.interrupt(7);

const withDefect = unavailable.pipe(Cause.fail, Cause.combine(Cause.die("synthetic defect")));

const withInterruption = unavailable.pipe(Cause.fail, Cause.combine(interruption));

const answered: Omit<HostedTextResult, "continuation"> = {
  text: "Listo",
  toolCalls: [],
  finishReason: "stop",
  usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
};

const textRequest: HostedTextRequest = {
  context: hostedInitialTextContext("¿Cuánto gasté?"),
  availableOperations: [CanonicalOperationId.make("transactions.listTransactions")],
  toolChoice: "auto",
  maximumToolCalls: HostedToolCallMaximum.make(64),
};

const scripted = (
  provider: ReadonlyArray<Provider>,
  preparations: ReadonlyArray<Provider> = []
): Scripted => {
  const requests: Array<TextCall | "structured"> = [];
  let prepared = 0;

  const call = (request: TextCall | "structured"): Provider =>
    Effect.suspend(() => {
      requests.push(request);

      return provider[requests.length - 1] ?? Effect.die("Unexpected provider call");
    });

  return {
    requests,
    inference: makeHostedInferenceFixture({
      countText: () => Effect.succeed(1),
      countTranscript: () => Effect.succeed(0),
      validate: () => preparations[prepared++] ?? Effect.void,
      generate: (request) => call(request).pipe(Effect.as(answered)),
      generateStructured: (schema) =>
        call("structured").pipe(
          Effect.andThen(
            Schema.decodeUnknownEffect(schema)({ summary: "Resumen" }).pipe(Effect.orDie)
          )
        ),
    }),
  };
};

const absent = Effect.die("This step has no prepared work");

const textSteps = Effect.fnUntraced(function* (inference: HostedInferenceService) {
  const original = yield* inference.prepareText(textRequest);
  let repaired = Option.none<typeof original>();

  const onRepaired = (step: "execute" | "discard"): Provider =>
    Effect.suspend(() =>
      Option.match(repaired, {
        onNone: () => absent,
        onSome: (prepared) => Effect.asVoid(prepared[step]),
      })
    );

  return {
    execute: Effect.asVoid(original.execute),
    discard: original.discard,
    repair: original.repairInvalidOutput.pipe(
      Effect.tap((prepared) =>
        Effect.sync(() => {
          repaired = Option.some(prepared);
        })
      ),
      Effect.asVoid
    ),
    "execute repaired": onRepaired("execute"),
    "discard repaired": onRepaired("discard"),
  } satisfies Steps;
});

const structuredSteps = Effect.fnUntraced(function* (inference: HostedInferenceService) {
  const prepared = yield* inference.prepareStructured({
    purpose: "conversation-compaction",
    context: { prior: Option.some("Resumen anterior"), entries: [] },
    outputSchema: Schema.Struct({ summary: Schema.String }),
  });

  return {
    execute: Effect.asVoid(prepared.execute),
    discard: prepared.discard,
    repair: absent,
    "execute repaired": absent,
    "discard repaired": absent,
  } satisfies Steps;
});

const both = ["text", "structured"] as const;

const scenarios: ReadonlyArray<Scenario> = [
  {
    title: "executes once and refuses everything after success",
    kinds: both,
    provider: [Effect.void],
    preparations: [],
    steps: [
      ["execute", Exit.void],
      ["execute", refused],
      ["discard", refused],
    ],
    calls: 1,
  },
  {
    title: "refuses a repair after success",
    kinds: ["text"],
    provider: [Effect.void],
    preparations: [],
    steps: [
      ["execute", Exit.void],
      ["repair", refused],
    ],
    calls: 1,
  },
  {
    title: "discards once and never executes afterwards",
    kinds: both,
    provider: [],
    preparations: [],
    steps: [
      ["discard", Exit.void],
      ["execute", refused],
      ["discard", refused],
    ],
    calls: 0,
  },
  {
    title: "allows one more execution after a retryable failure",
    kinds: both,
    provider: [Effect.fail(unavailable), Effect.void],
    preparations: [],
    steps: [
      ["execute", Exit.fail(unavailable)],
      ["execute", Exit.void],
      ["execute", refused],
    ],
    calls: 2,
  },
  {
    title: "refuses a third execution after two retryable failures",
    kinds: both,
    provider: [Effect.fail(unavailable), Effect.fail(unavailable)],
    preparations: [],
    steps: [
      ["execute", Exit.fail(unavailable)],
      ["execute", Exit.fail(unavailable)],
      ["execute", refused],
      ["discard", refused],
    ],
    calls: 2,
  },
  {
    title: "refuses a second execution after a failure that is not retryable",
    kinds: both,
    provider: [Effect.fail(rejected)],
    preparations: [],
    steps: [
      ["execute", Exit.fail(rejected)],
      ["execute", refused],
    ],
    calls: 1,
  },
  {
    title: "allows one repair of invalid output, which executes once",
    kinds: ["text"],
    provider: [Effect.fail(invalid), Effect.void],
    preparations: [],
    steps: [
      ["repair", refused],
      ["execute", Exit.fail(invalid)],
      ["execute", refused],
      ["repair", Exit.void],
      ["repair", refused],
      ["execute", refused],
      ["execute repaired", Exit.void],
      ["execute repaired", refused],
      ["discard repaired", refused],
    ],
    calls: 2,
  },
  {
    title: "repairs invalid output that follows a retry",
    kinds: ["text"],
    provider: [Effect.fail(unavailable), Effect.fail(invalid)],
    preparations: [],
    steps: [
      ["execute", Exit.fail(unavailable)],
      ["repair", refused],
      ["execute", Exit.fail(invalid)],
      ["repair", Exit.void],
      ["discard repaired", Exit.void],
      ["execute repaired", refused],
    ],
    calls: 2,
  },
  {
    title: "spends the repair even when preparing it fails",
    kinds: ["text"],
    provider: [Effect.fail(invalid)],
    preparations: [Effect.void, Effect.fail(rejected)],
    steps: [
      ["execute", Exit.fail(invalid)],
      ["repair", Exit.fail(rejected)],
      ["repair", refused],
    ],
    calls: 1,
  },
  {
    title: "spends the repair when the invalid output is discarded",
    kinds: ["text"],
    provider: [Effect.fail(invalid)],
    preparations: [],
    steps: [
      ["execute", Exit.fail(invalid)],
      ["discard", Exit.void],
      ["repair", refused],
      ["discard", refused],
    ],
    calls: 1,
  },
  {
    title: "is consumed by a retryable failure combined with a defect",
    kinds: both,
    provider: [Effect.failCause(withDefect)],
    preparations: [],
    steps: [
      ["execute", Exit.failCause(withDefect)],
      ["execute", refused],
    ],
    calls: 1,
  },
  {
    title: "is consumed by a retryable failure combined with an interruption",
    kinds: ["text"],
    provider: [Effect.failCause(withInterruption)],
    preparations: [],
    steps: [
      ["execute", Exit.failCause(withInterruption)],
      ["execute", refused],
      ["repair", refused],
    ],
    calls: 1,
  },
];

it.effect.each(
  scenarios.flatMap((scenario) =>
    scenario.kinds.map((kind) => ({ ...scenario, kind, name: `${kind}: ${scenario.title}` }))
  )
)("prepared $name", ({ kind, provider, preparations, steps, calls }) =>
  Effect.gen(function* () {
    const { inference, requests } = scripted(provider, preparations);
    const prepared = yield* kind === "text" ? textSteps(inference) : structuredSteps(inference);

    const exits = yield* Effect.forEach(steps, ([step]) => Effect.exit(prepared[step]));

    expect(exits).toStrictEqual(steps.map(([, exit]) => exit));
    expect(requests).toHaveLength(calls);
  })
);

it("accepts 64 tool calls per hosted Turn and refuses 65", () => {
  expect([64, 65].map(Schema.is(HostedToolCallMaximum))).toEqual([true, false]);
});

it.effect("retries the same frozen request and leaves the caller's arrays unfrozen", () =>
  Effect.gen(function* () {
    const { inference, requests } = scripted([Effect.fail(unavailable), Effect.void]);
    const availableOperations = [...textRequest.availableOperations];
    const sections = [...textRequest.context.sections];

    const prepared = yield* inference.prepareText({
      ...textRequest,
      availableOperations,
      context: { ...textRequest.context, sections },
    });

    yield* Effect.exit(prepared.execute);
    yield* prepared.execute;

    const [first, second] = requests.filter((request) => request !== "structured");
    expect(second).toBe(first);
    expect(first).toMatchObject({ availableOperations });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first?.availableOperations)).toBe(true);
    expect([availableOperations, sections, sections[0]].some(Object.isFrozen)).toBe(false);
  })
);

it.effect.each(both)(
  "refuses another execution or a discard of %s while one runs, and an interruption consumes it",
  (kind) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();

      const { inference, requests } = scripted([
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      ]);

      const prepared = yield* kind === "text" ? textSteps(inference) : structuredSteps(inference);
      const running = yield* Effect.forkChild(prepared.execute);
      yield* Deferred.await(started);

      expect(yield* Effect.exit(prepared.execute)).toStrictEqual(refused);
      expect(yield* Effect.exit(prepared.discard)).toStrictEqual(refused);
      yield* Fiber.interrupt(running);
      expect(Exit.hasInterrupts(yield* Fiber.await(running))).toBe(true);
      expect(yield* Effect.exit(prepared.execute)).toStrictEqual(refused);
      expect(requests).toHaveLength(1);
    })
);

it.effect("consumes prepared text when building the provider call throws", () =>
  Effect.gen(function* () {
    let calls = 0;

    const inference = makeHostedInferenceFixture({
      countText: () => Effect.succeed(1),
      countTranscript: () => Effect.succeed(0),
      validate: () => Effect.void,
      generate: () => {
        calls += 1;
        throw new Error("synthetic construction defect");
      },
      generateStructured: () => absent,
    });

    const prepared = yield* inference.prepareText(textRequest);

    expect(Exit.hasDies(yield* Effect.exit(prepared.execute))).toBe(true);
    expect(yield* Effect.exit(prepared.execute)).toStrictEqual(refused);
    expect(calls).toBe(1);
  })
);

it.effect("reserves a continuation while it is prepared and spends it only on success", () =>
  Effect.gen(function* () {
    const preparing = yield* Deferred.make<void>();

    const { inference, requests } = scripted(
      [Effect.void],
      [
        Effect.void,
        Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Effect.never)),
        Effect.fail(rejected),
        Effect.die("synthetic preparation defect"),
      ]
    );

    const { continuation } = yield* (yield* inference.prepareText(textRequest)).execute;
    const prepare = continuation.prepare([]);
    const held = yield* Effect.forkChild(prepare);
    yield* Deferred.await(preparing);
    expect(yield* Effect.exit(prepare)).toStrictEqual(refused);
    yield* Fiber.interrupt(held);

    expect(yield* Effect.exit(prepare)).toStrictEqual(Exit.fail(rejected));
    expect(yield* Effect.exit(prepare)).toStrictEqual(Exit.die("synthetic preparation defect"));
    const descendant = yield* prepare;
    expect(yield* Effect.exit(prepare)).toStrictEqual(refused);
    yield* descendant.discard;
    expect(yield* Effect.exit(prepare)).toStrictEqual(refused);
    expect(requests).toHaveLength(1);
  })
);

it.effect("gives a continuation only the tool calls left over from the rounds before it", () =>
  Effect.gen(function* () {
    const operation = CanonicalOperationId.make("transactions.listTransactions");
    const requests: Array<TextCall> = [];
    const callsPerRound = [2, 0, 1, 0];

    const inference = makeHostedInferenceFixture({
      countText: () => Effect.succeed(1),
      countTranscript: () => Effect.succeed(0),
      validate: () => Effect.void,
      generate: (request) =>
        Effect.sync(() => {
          const length = callsPerRound[requests.length] ?? 0;
          requests.push(request);

          return {
            ...answered,
            toolCalls: Array.from({ length }, (_, index) => ({
              id: `call-${index}`,
              operation,
              params: {},
            })),
          };
        }),
      generateStructured: () => absent,
    });

    const first = yield* inference.prepareText({
      ...textRequest,
      toolChoice: "auto",
      maximumToolCalls: HostedToolCallMaximum.make(3),
    });

    let result = yield* first.execute;

    const continueOnce = Effect.gen(function* () {
      const next = yield* result.continuation.prepare([]);
      result = yield* next.execute;
    });

    yield* Effect.repeat(continueOnce, { times: 2 });

    const availableOperations = [operation];
    expect(requests).toStrictEqual([
      { availableOperations, maximumToolCalls: 3, received: [], toolChoice: "auto" },
      { availableOperations, maximumToolCalls: 1, received: [], toolChoice: "auto" },
      { availableOperations, maximumToolCalls: 1, received: [], toolChoice: "auto" },
      { availableOperations, received: [], toolChoice: "none" },
    ]);
  })
);
