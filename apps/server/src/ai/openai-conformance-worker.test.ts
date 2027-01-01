import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import worker from "./openai-conformance-worker";
import { interceptOpenAi, openAiTestKey } from "./openai.test-fixture";

interceptOpenAi();

it.effect.each([
  {
    title: "the provider's quota is exhausted",
    model: "gpt-6-luna",
    failure: { check: "canonical_recurring_read", category: "ProviderQuotaExceeded" },
  },
  {
    title: "the model is not approved",
    model: "another-model",
    failure: { check: "configuration", category: "ProviderUnavailable" },
  },
])("answers only the failed check and its category when $title", ({ model, failure }) =>
  Effect.gen(function* () {
    const key = openAiTestKey({
      run: () =>
        Promise.resolve(
          Response.json(
            { error: { code: "insufficient_quota", message: "private provider text" } },
            { status: 429 }
          )
        ),
    });

    const response = yield* Effect.tryPromise(() =>
      worker.fetch(new Request("https://worker.invalid/conformance", { method: "POST" }), {
        OPENAI_API_KEY: key,
        HOSTED_AI_MODEL: model,
      })
    );

    expect(response.status).toBe(503);
    expect(yield* Effect.tryPromise(() => response.json())).toStrictEqual({
      modelApprovalRevision: "openai-gpt-6-luna-v1",
      outcome: "non_conforming",
      ...failure,
    });
  })
);
