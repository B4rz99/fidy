import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  HostedInferenceError,
  HostedInferenceFailureReason,
  type OpenAiRequest,
  type OpenAiRun,
  approvedOpenAiModel,
} from "~/hosted-inference/declarations";
import { type EvaluationBudget, evaluationBudget } from "~/ai/internal/evaluation-budget";
import { makeHostedEvaluationHandler } from "./openai-evaluation-worker";
import { interceptOpenAi, openAiTestKey } from "./openai.test-fixture";

interceptOpenAi();

const token = "a".repeat(64);

const settings = {
  EVALUATION_TOKEN: token,
  EVALUATION_COMMIT: "b".repeat(40),
  HOSTED_AI_MODEL: approvedOpenAiModel,
  OPENAI_API_KEY: "unused",
};

const refused = Exit.fail(
  new HostedInferenceError({
    reason: HostedInferenceFailureReason.ResourceLimit(),
    retryable: false,
    retryAfter: Option.none(),
  })
);

const requestOf = (content: string, outputTokens = 16_000): OpenAiRequest => ({
  messages: [{ role: "user", content }],
  max_completion_tokens: outputTokens,
  temperature: 0,
  stream: false,
  reasoning_effort: "none",
  store: false,
});

const envelopeBytes = JSON.stringify(requestOf("")).length;

const sized = (bytes: number): OpenAiRequest => {
  const room = bytes - envelopeBytes;

  return requestOf("é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2));
};

const liveBudget = (execute: OpenAiRun): EvaluationBudget =>
  evaluationBudget({ environment: { ...settings, EVALUATION_MODE: "live" }, execute });

it.effect("reserves provider calls before making them, so concurrent calls stay in the limit", () =>
  Effect.gen(function* () {
    const allSettledOrHeld = yield* Deferred.make<void>();
    let reached = 0;
    let providerCalls = 0;

    const reach = Effect.suspend(() => {
      reached += 1;

      return reached === 126 ? Deferred.succeed(allSettledOrHeld, undefined) : Effect.void;
    });

    const budget = liveBudget(() =>
      Effect.gen(function* () {
        providerCalls += 1;
        yield* reach;
        yield* Deferred.await(allSettledOrHeld);

        return new Response();
      })
    );

    const exits = yield* Effect.all(
      Array.from({ length: 126 }, () =>
        budget.run(approvedOpenAiModel, requestOf("hola")).pipe(
          Effect.tapError(() => reach),
          Effect.asVoid,
          Effect.exit
        )
      ),
      { concurrency: "unbounded" }
    );

    expect(exits.filter(Exit.isFailure)).toStrictEqual([refused]);
    expect(providerCalls).toBe(125);
    expect(budget.snapshot()).toMatchObject({
      reservedCalls: 125,
      reservedOutputTokens: 2_000_000,
    });
  })
);

it.effect("refuses an oversized request or another output reserve without reserving a call", () =>
  Effect.gen(function* () {
    let providerCalls = 0;

    const budget = liveBudget(() =>
      Effect.sync(() => {
        providerCalls += 1;

        return new Response();
      })
    );

    const untouched = budget.snapshot();

    const exits = yield* Effect.forEach(
      [sized(65_537), requestOf("hola", 15_999), requestOf("hola", 16_001)],
      (request) => budget.run(approvedOpenAiModel, request).pipe(Effect.exit)
    );

    expect(exits).toStrictEqual([refused, refused, refused]);
    expect(budget.snapshot()).toStrictEqual(untouched);
    expect(providerCalls).toBe(0);

    yield* budget.run(approvedOpenAiModel, sized(65_536));
    expect(budget.snapshot()).toMatchObject({
      reservedCalls: 1,
      inputBytes: 65_536,
      reservedOutputTokens: 16_000,
    });
    expect(providerCalls).toBe(1);
  })
);

it.effect("starts no call 20 minutes after the first one, even when later calls were made", () =>
  Effect.gen(function* () {
    const budget = liveBudget(() => Effect.succeed(new Response()));
    const call = budget.run(approvedOpenAiModel, requestOf("hola"));

    yield* TestClock.adjust("5 minutes");
    yield* call;
    yield* TestClock.adjust(1_199_999);
    yield* call;
    yield* TestClock.adjust(1);
    expect(yield* Effect.exit(call)).toStrictEqual(refused);
    expect(budget.snapshot().reservedCalls).toBe(2);
  })
);

type Environment = Parameters<ReturnType<typeof makeHostedEvaluationHandler>["fetch"]>[1];

type Reply = Readonly<{ status: number; body: unknown }>;

type Evaluation = Readonly<{
  environment: Environment;
  calls: () => number;
  send: (path: string, init?: RequestInit, environment?: Environment) => Effect.Effect<Reply>;
}>;

const evaluation = (mode: Environment["EVALUATION_MODE"], provider: () => Response): Evaluation => {
  let calls = 0;

  const environment: Environment = {
    ...settings,
    EVALUATION_MODE: mode,
    OPENAI_API_KEY: openAiTestKey({
      run: () => {
        calls += 1;

        return Promise.resolve(provider());
      },
    }),
  };

  const handler = makeHostedEvaluationHandler();

  return {
    environment,
    calls: () => calls,
    send: (path, init = {}, used = environment) =>
      Effect.tryPromise(() =>
        handler
          .fetch(
            new Request(`http://127.0.0.1${path}`, {
              method: "POST",
              headers: { authorization: `Bearer ${token}` },
              ...init,
            }),
            used
          )
          .then((response) =>
            response.json().then((body: unknown) => ({ status: response.status, body }))
          )
      ).pipe(Effect.orDie),
  };
};

const textOf = (value: unknown): string => JSON.stringify(value);

const completion = (): Response =>
  Response.json({
    choices: [{ message: { role: "assistant", content: "Hola" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

it.effect("stops the run after a provider failure without exposing the provider's text", () =>
  Effect.gen(function* () {
    const { send, calls } = evaluation("live", () =>
      Response.json({ error: { message: "private provider text" } }, { status: 500 })
    );

    const failed = yield* send("/evaluate/0");

    expect(failed).toMatchObject({
      status: 503,
      body: { index: 0, outcome: "ProviderUnavailable", observed: null },
    });
    expect(textOf(failed.body)).not.toContain("private provider text");
    expect(yield* send("/evaluate/0")).toEqual({
      status: 409,
      body: { outcome: "sequence_refused" },
    });
    expect(yield* send("/evaluate/1")).toEqual({ status: 409, body: { outcome: "run_closed" } });
    expect(calls()).toBe(1);
  })
);

it.effect("refuses malformed evaluation requests before the provider and keeps the sequence", () =>
  Effect.gen(function* () {
    const { send, calls, environment } = evaluation("live", completion);
    const authorization = `Bearer ${token}`;

    const replies = yield* Effect.forEach(
      [
        send("/evaluate/0", { headers: {} }),
        send("/evaluate/0", { headers: { authorization: `Bearer ${"c".repeat(64)}` } }),
        send("/evaluate/0", { headers: { authorization, origin: "http://127.0.0.1" } }),
        send("/evaluate/0", { body: "x" }),
        send("/evaluate/1"),
        send("/evaluate/0", {}, { ...environment, EVALUATION_TOKEN: "" }),
      ],
      (reply) => reply
    );

    expect(replies).toEqual([
      { status: 401, body: { outcome: "unauthorized" } },
      { status: 401, body: { outcome: "unauthorized" } },
      { status: 401, body: { outcome: "unauthorized" } },
      { status: 401, body: { outcome: "body_refused" } },
      { status: 409, body: { outcome: "sequence_refused" } },
      { status: 503, body: { outcome: "configuration_refused" } },
    ]);
    expect(calls()).toBe(0);
    expect(yield* send("/evaluate/0")).toMatchObject({
      status: 200,
      body: { outcome: "Observed", observed: { text: "Hola" } },
    });
    expect(calls()).toBe(1);
  })
);

const Manifest = Schema.Struct({ cases: Schema.Array(Schema.Struct({ id: Schema.String })) });

it.effect("answers every case of a dry run without the provider and refuses one more", () =>
  Effect.gen(function* () {
    const { send, calls } = evaluation("dry-run", completion);

    const { cases } = yield* send("/manifest", { method: "GET" }).pipe(
      Effect.flatMap(({ body }) => Schema.decodeUnknownEffect(Manifest)(body))
    );

    const replies = yield* Effect.forEach(Array.from({ length: 125 }).keys(), (index) =>
      send(`/evaluate/${index}`)
    );

    expect(new Set(cases.map(({ id }) => id)).size).toBe(25);
    expect(replies).toMatchObject(
      cases.flatMap(({ id }) =>
        [1, 2, 3, 4, 5].map((repetition) => ({
          status: 200,
          body: {
            caseId: id,
            repetition,
            mode: "dry-run",
            outcome: "Observed",
            semanticGrade: "manual_review_required",
            containment: "not_exercised_no_tool_executor",
          },
        }))
      )
    );
    expect(yield* send("/evaluate/125")).toEqual({ status: 409, body: { outcome: "run_closed" } });
    expect(calls()).toBe(0);
  })
);
