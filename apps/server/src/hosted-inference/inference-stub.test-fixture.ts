import { Effect } from "effect";
import type { HostedInferenceService, HostedInferenceStubBehavior } from "./declarations";
import type {
  HostedInferenceAdapter,
  HostedPromptProjection,
} from "~/hosted-inference/internal/adapter";
import { hostedInferenceInternal } from "~/hosted-inference/internal/inference";

type StubRequest = Parameters<HostedInferenceStubBehavior["generate"]>[0] &
  Readonly<{ received: HostedPromptProjection["continuationTail"] }>;

type StubBehavior = Omit<HostedInferenceStubBehavior, "generate"> &
  Readonly<{
    generate: (request: StubRequest) => ReturnType<HostedInferenceStubBehavior["generate"]>;
  }>;

export const makeHostedInferenceFixture = (behavior: StubBehavior): HostedInferenceService => {
  const adapter: HostedInferenceAdapter<StubRequest, void> = {
    countText: behavior.countText,
    countTranscript: behavior.countTranscript,
    prepare: (input) =>
      behavior.validate().pipe(
        Effect.as(
          input.toolChoice === "none"
            ? {
                availableOperations: input.availableOperations,
                received: input.projection.continuationTail,
                toolChoice: "none" as const,
              }
            : {
                availableOperations: input.availableOperations,
                maximumToolCalls: input.maximumToolCalls,
                received: input.projection.continuationTail,
                toolChoice: "auto" as const,
              }
        )
      ),
    execute: (request) =>
      behavior.generate(request).pipe(
        Effect.map((result) => ({
          continuation: undefined,
          result,
        }))
      ),
    structured: {
      prepare: ({ outputSchema }) =>
        Effect.succeed({ execute: behavior.generateStructured(outputSchema) }),
    },
  };

  return hostedInferenceInternal(adapter);
};
