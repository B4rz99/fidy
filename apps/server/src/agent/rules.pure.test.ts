import { describe, expect, it } from "@effect/vitest";
import { Data, Effect } from "effect";
import {
  type TranscriptSelectionEntry,
  TranscriptWindowCharacterLimit,
  type TranscriptWindowEntry,
  TranscriptWindowTurnLimit,
  selectTranscriptWindow,
} from "~/agent/internal/rules.pure";

const Entry = Data.taggedEnum<TranscriptSelectionEntry>();

const Window = Data.taggedEnum<TranscriptWindowEntry>();

type ToolOutcome = Parameters<typeof Window.CanonicalToolResultEntry>[0]["outcome"];

const Outcome = Data.taggedEnum<ToolOutcome>();

const operation = "budgets.listBudgets";

const user = (length: number, turnId = "newest"): TranscriptWindowEntry =>
  Window.UserTranscriptEntry({ turnId, text: "u".repeat(length) });

const assistant = (length: number, turnId = "newest"): TranscriptWindowEntry =>
  Window.AssistantTranscriptEntry({ turnId, text: "a".repeat(length) });

const jsonOfLength = (length: number): string => "j".repeat(length - 2);

const call = (toolCallId: string, length: number): TranscriptWindowEntry =>
  Window.CanonicalToolCallEntry({
    turnId: "newest",
    toolCallId,
    operation,
    input: jsonOfLength(length),
  });

const resultOf = (toolCallId: string, outcome: ToolOutcome): TranscriptWindowEntry =>
  Window.CanonicalToolResultEntry({ turnId: "newest", toolCallId, operation, outcome });

const result = (toolCallId: string, length: number): TranscriptWindowEntry =>
  resultOf(toolCallId, Outcome.Succeeded({ output: jsonOfLength(length) }));

const select = (
  entries: ReadonlyArray<TranscriptSelectionEntry>,
  maxCharacters: number,
  maxTurns = 100
): Effect.Effect<ReadonlyArray<TranscriptWindowEntry>> =>
  selectTranscriptWindow(
    entries,
    TranscriptWindowTurnLimit.make(maxTurns),
    TranscriptWindowCharacterLimit.make(maxCharacters)
  );

describe("complete Turns in the Transcript window", () => {
  it.effect("leaves lifecycle markers out without counting them as Turns", () =>
    Effect.gen(function* () {
      const kept = [user(3, "older"), assistant(4, "older")];

      expect(
        yield* select(
          [
            ...kept,
            Entry.FailedTurnTranscriptEntry({ turnId: "older" }),
            Entry.InterruptedTurnTranscriptEntry({ turnId: "newest" }),
          ],
          7,
          1
        )
      ).toEqual(kept);
    })
  );

  it.effect("keeps the newest complete Turns in order within both limits", () =>
    Effect.gen(function* () {
      const first = [user(1, "first"), assistant(1, "first")];
      const second = [user(4, "second"), assistant(6, "second")];
      const third = [user(7, "third"), assistant(8, "third")];
      const entries = [...first, ...second, ...third];

      expect(yield* select(entries, 27)).toEqual(entries);
      expect(yield* select(entries, 27, 2)).toEqual([...second, ...third]);
      expect(yield* select(entries, 25)).toEqual([...second, ...third]);
      expect(yield* select(entries, 24)).toEqual(third);
    })
  );

  it.effect("returns nothing when the newest Turn is answered and exceeds the limit", () =>
    Effect.gen(function* () {
      const older = [user(1, "older"), assistant(1, "older")];
      const answered = [user(3), call("a", 4), result("a", 5), assistant(6)];

      expect(yield* select([...older, ...answered], 18)).toEqual(answered);
      expect(yield* select([...older, ...answered], 17)).toEqual([]);
    })
  );
});

describe("oversized unanswered Turn in the Transcript window", () => {
  const request = user(5);

  const oversized = result("oversized", 100);

  it.effect("keeps the User request alone when it exactly fills the limit", () =>
    Effect.gen(function* () {
      expect(yield* select([request, oversized], 5)).toEqual([request]);
      expect(yield* select([request, oversized], 4)).toEqual([]);
      expect(yield* select([request], 4)).toEqual([]);
    })
  );

  it.effect("keeps each call with its result, walking back pair by pair", () =>
    Effect.gen(function* () {
      const older = [call("a", 6), result("a", 3)];
      const newer = [call("b", 7), result("b", 4)];
      const entries = [request, oversized, ...older, ...newer];

      expect(yield* select(entries, 15)).toEqual([request]);
      expect(yield* select(entries, 16)).toEqual([request, ...newer]);
      expect(yield* select(entries, 24)).toEqual([request, ...newer]);
      expect(yield* select(entries, 25)).toEqual([request, ...older, ...newer]);
      expect(yield* select(entries, 60)).toEqual([request, ...older, ...newer]);
    })
  );

  it.effect.each([
    ["a result after a call with another identity", call("a", 6), result("b", 3)],
    ["a result after a result with the same identity", result("a", 6), result("a", 3)],
    ["a result after an assistant entry", assistant(6), result("a", 3)],
    ["a call after a call with the same identity", call("a", 6), call("a", 3)],
  ] as const)("treats %s as standing alone", ([, previous, last]) =>
    Effect.gen(function* () {
      const entries = [request, oversized, previous, last];

      expect(yield* select(entries, 13)).toEqual([request, last]);
      expect(yield* select(entries, 14)).toEqual([request, previous, last]);
    })
  );

  it.effect("stops at the first entry that does not fit without skipping to older ones", () =>
    Effect.gen(function* () {
      const newest = [result("c", 3), result("d", 4)];
      const entries = [request, result("a", 2), result("b", 20), ...newest];

      expect(yield* select(entries, 31)).toEqual([request, ...newest]);
      expect(yield* select(entries, 11)).toEqual([request, ...newest.slice(1)]);
    })
  );
});

describe("characters charged to the Transcript window", () => {
  const question = Window.UserTranscriptEntry({ turnId: "newest", text: "¿" });

  const failure = { why: "año" };

  it.effect.each([
    ["User text", Window.UserTranscriptEntry({ turnId: "newest", text: 'dí "sí"' }), 7],
    ["assistant text", Window.AssistantTranscriptEntry({ turnId: "newest", text: "línea\n2" }), 7],
    [
      "a call's input",
      Window.CanonicalToolCallEntry({
        turnId: "newest",
        toolCallId: "a",
        operation,
        input: { ids: [1, null] },
      }),
      16,
    ],
    ["a successful output", resultOf("a", Outcome.Succeeded({ output: { ok: true } })), 11],
    ["a rejected input", resultOf("a", Outcome.ToolInputRejected({ failure })), 13],
    ["a rejected output", resultOf("a", Outcome.ToolOutputRejected({ failure })), 13],
    ["a failed operation", resultOf("a", Outcome.CanonicalOperationFailed({ failure })), 13],
    ["a committed outcome", resultOf("a", Outcome.CommittedOutputUnavailable()), 37],
  ] as const)("counts %s", ([, entry, characters]) =>
    Effect.gen(function* () {
      const entries = [question, entry];

      expect(yield* select(entries, characters + 1)).toEqual(entries);
      expect(yield* select(entries, characters)).not.toContainEqual(entry);
    })
  );
});
