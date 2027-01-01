import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Exit } from "effect";
import { admitMemory } from "./decisions.pure";
import { type Memory, MemoryCapacityExceeded, MemoryId, MemoryText } from "./model.pure";

const instant = DateTime.makeUnsafe("2026-07-01T12:00:00Z");

const candidate: Memory = {
  id: MemoryId.make("38200000-0000-4000-8000-000000000001"),
  text: MemoryText.make("private prose"),
  createdAt: instant,
  updatedAt: instant,
};

it.effect("admits an aggregate exactly at the cap and refuses one above without its prose", () =>
  Effect.gen(function* () {
    expect(yield* admitMemory({ candidate, aggregateTokens: 15_000 })).toBe(candidate);
    expect(yield* Effect.exit(admitMemory({ candidate, aggregateTokens: 15_001 }))).toStrictEqual(
      Exit.fail(new MemoryCapacityExceeded())
    );
  })
);
