import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Option } from "effect";
import { approvedOpenAiModel } from "~/hosted-inference/declarations";
import { HostedInference } from "~/hosted-inference/operations";
import { openAiHostedInference } from "~/hosted-inference/runtime";
import { MemoryGroup, memoryOperationIds } from "./declarations";
import { type Memory, MemoryCapacityExceeded, MemoryId, MemoryText } from "./model.pure";
import { countAndAdmitMemory, countAndAdmitMemoryRevision } from "./operations";

const instant = DateTime.makeUnsafe("2026-07-01T12:00:00Z");

const memory = (position: number, text: string): Memory => ({
  id: MemoryId.make(`38200000-0000-4000-8000-00000000000${position}`),
  text: MemoryText.make(text),
  createdAt: instant,
  updatedAt: instant,
});

const withoutProvider = Effect.provideServiceEffect(
  HostedInference,
  openAiHostedInference({
    model: Option.some(approvedOpenAiModel),
    run: Option.some(() => Effect.die("the inference provider was called")),
  })
);

it.effect("counts every Memory as UTF-8 JSON lines without calling the provider", () =>
  Effect.gen(function* () {
    const current = [1, 2, 3, 4, 5, 6, 7].map((position) => memory(position, "a".repeat(2000)));
    const fitting = memory(8, "a".repeat(553));
    expect(yield* countAndAdmitMemory(current, fitting)).toBe(fitting);
    expect(
      yield* Effect.flip(countAndAdmitMemory(current, memory(8, "a".repeat(554))))
    ).toStrictEqual(new MemoryCapacityExceeded());
  }).pipe(withoutProvider)
);

it.effect("counts the replacement instead of the revised text", () =>
  Effect.gen(function* () {
    const current = [1, 2, 3, 4].map((position) => memory(position, "é".repeat(2000)));
    const fitting = memory(1, `${"é".repeat(1388)}a`);
    expect(yield* countAndAdmitMemoryRevision(current, fitting)).toBe(fitting);
    expect(
      yield* Effect.flip(countAndAdmitMemoryRevision(current, memory(1, `${"é".repeat(1388)}aa`)))
    ).toStrictEqual(new MemoryCapacityExceeded());
  }).pipe(withoutProvider)
);

it("dispatches exactly the operations that the API group declares", () => {
  expect(memoryOperationIds.toSorted()).toStrictEqual(
    Object.keys(MemoryGroup.endpoints)
      .map((name) => `memory.${name}`)
      .toSorted()
  );
});
