import { describe, expect, it } from "@effect/vitest";
import { Data, DateTime, Option, Result, Schema, SchemaIssue } from "effect";
import {
  CanonicalToolEvidence,
  type CanonicalToolOutcome,
  CompactedConversation,
  CompactedConversationOutput,
  ConversationTurn,
  HostedAgentSession,
  HostedAgentSessionId,
  ProactiveTranscriptEntry,
  TranscriptContentEntry,
  TranscriptEntry,
  TranscriptEntryId,
  TranscriptText,
  TranscriptTurnId,
  TurnContinuationEntry,
} from "./model.pure";

const EntryWire = Data.taggedEnum<typeof TranscriptEntry.Encoded>();

const OutcomeWire = Data.taggedEnum<typeof CanonicalToolOutcome.Encoded>();

const TurnWire = Data.taggedEnum<typeof ConversationTurn.Encoded>();

const ProactiveWire = Data.taggedEnum<typeof ProactiveTranscriptEntry.Encoded>();

const entryId = "e17a0000-0000-4000-8000-00000000000a";

const turnId = "7e2b0000-0000-4000-8000-00000000000b";

const offsetInstant = "2026-08-09T19:30:00.250-05:00";

const utcInstant = "2026-08-10T00:30:00.250Z";

const laterInstant = "2026-08-10T00:30:00.251Z";

const identity = { id: entryId, turnId, occurredAt: offsetInstant };

const toolIdentity = {
  ...identity,
  iteration: 2,
  toolCallId: "call-1",
  operation: "budgets.listBudgets",
};

const userEntry = EntryWire.UserTranscriptEntry({ ...identity, text: "Almuerzo" });

const toolCallEntry = EntryWire.CanonicalToolCallEntry({
  ...toolIdentity,
  input: { month: "2026-08" },
});

const failedEntry = EntryWire.FailedTurnTranscriptEntry({
  ...identity,
  reason: "DeliveryFailed",
});

const entryVariants: ReadonlyArray<typeof TranscriptEntry.Encoded> = [
  userEntry,
  EntryWire.AssistantTranscriptEntry({ ...identity, iteration: 1, text: "Listo" }),
  toolCallEntry,
  EntryWire.CanonicalToolResultEntry({
    ...toolIdentity,
    outcome: OutcomeWire.Succeeded({ output: { budgets: [1, null] } }),
  }),
  failedEntry,
  EntryWire.InterruptedTurnTranscriptEntry(identity),
];

const accepts = (schema: Schema.Decoder<unknown>, value: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(schema)(value));

describe("Transcript content", () => {
  it("rejects Transcript text that JSON cannot retain", () => {
    expect(accepts(TranscriptText, "Café 🍞")).toBe(true);

    for (const text of ["a\u0000b", "a\ud83cb", "a\udf5eb"]) {
      expect(accepts(TranscriptText, text), JSON.stringify(text)).toBe(false);
    }
  });

  it("limits canonical tool evidence to 1,000,000 encoded UTF-8 bytes", () => {
    const singleByte = "x".repeat(999_998);
    const doubleByte = "é".repeat(499_999);

    expect(accepts(CanonicalToolEvidence, singleByte)).toBe(true);
    expect(accepts(CanonicalToolEvidence, `${singleByte}x`)).toBe(false);
    expect(accepts(CanonicalToolEvidence, doubleByte)).toBe(true);
    expect(accepts(CanonicalToolEvidence, `${doubleByte}x`)).toBe(false);
  });

  it("accepts only canonical tool evidence that JSON retains without loss", () => {
    for (const evidence of [null, 0, { "año 🍞": ["ok", { total: -1, empty: {} }] }]) {
      expect(accepts(CanonicalToolEvidence, evidence), JSON.stringify(evidence)).toBe(true);
    }

    for (const [label, evidence] of [
      ["NUL in an array", ["ok", "a\u0000"]],
      ["NUL in a nested member", { first: "ok", outer: { inner: "a\u0000" } }],
      ["unpaired surrogate in a key", { "\ud83c": "ok" }],
      ["negative zero", -0],
      ["nested negative zero", [1, -0]],
    ] as const) {
      expect(accepts(CanonicalToolEvidence, evidence), label).toBe(false);
    }
  });

  it("accepts only lowercase UUIDs as Transcript entry, Turn and Hosted Agent Session identities", () => {
    for (const [label, schema] of [
      ["Transcript entry", TranscriptEntryId],
      ["Turn", TranscriptTurnId],
      ["Hosted Agent Session", HostedAgentSessionId],
    ] as const) {
      expect(accepts(schema, entryId), label).toBe(true);
      expect(accepts(schema, entryId.toUpperCase()), label).toBe(false);
      expect(accepts(schema, "turn-1"), label).toBe(false);
    }
  });

  it("separates Transcript content and Turn continuations from terminal markers", () => {
    expect(
      entryVariants.map((entry) => [
        entry._tag,
        accepts(TranscriptContentEntry, entry),
        accepts(TurnContinuationEntry, entry),
      ])
    ).toEqual([
      ["UserTranscriptEntry", true, false],
      ["AssistantTranscriptEntry", true, false],
      ["CanonicalToolCallEntry", true, true],
      ["CanonicalToolResultEntry", true, true],
      ["FailedTurnTranscriptEntry", false, false],
      ["InterruptedTurnTranscriptEntry", false, false],
    ]);
  });

  it("round-trips every Transcript entry variant with its instant in UTC", () => {
    for (const wire of entryVariants) {
      const decoded = Schema.decodeSync(TranscriptEntry)(wire);
      const encoded = Schema.encodeSync(TranscriptEntry)(decoded);

      expect(encoded).toEqual({ ...wire, occurredAt: utcInstant });
      expect(Schema.decodeSync(TranscriptEntry)(encoded)).toEqual(decoded);
    }

    const proactive = ProactiveWire.ProactiveMessageTranscriptEntry({
      id: entryId,
      deliveryId: "de110000-0000-4000-8000-00000000000c",
      role: "budget-offer",
      occurredAt: utcInstant,
      text: "Hola",
    });

    expect(accepts(TranscriptEntry, { ...proactive, turnId })).toBe(false);
  });

  it("keeps only metadata in a failed-Turn marker", () => {
    const withContent = { ...failedEntry, text: "respuesta parcial", failure: "provider body" };
    const decoded = Schema.decodeSync(TranscriptEntry)(withContent);

    expect(Schema.encodeSync(TranscriptEntry)(decoded)).toEqual(
      EntryWire.FailedTurnTranscriptEntry({
        id: entryId,
        occurredAt: utcInstant,
        reason: "DeliveryFailed",
        turnId,
      })
    );
  });

  it("round-trips proactive entries through JSON without a Turn identity", () => {
    const base = { id: entryId, occurredAt: utcInstant, text: "¿Quieres un recordatorio?" };
    const deliveryId = "de110000-0000-4000-8000-00000000000c";

    const roles = [
      "budget-offer",
      "reminder-offer",
      "recurring-offer",
      "reminder-question",
    ] as const;

    const entries = [
      ProactiveWire.ProactiveInsightTranscriptEntry({
        ...base,
        insightEventId: "15e10000-0000-4000-8000-00000000000d",
      }),
      ...roles.map((role) =>
        ProactiveWire.ProactiveMessageTranscriptEntry({ ...base, deliveryId, role })
      ),
    ];

    const codec = Schema.fromJsonString(ProactiveTranscriptEntry);

    for (const wire of entries) {
      const decoded = Schema.decodeSync(codec)(JSON.stringify({ ...wire, turnId }));

      expect(JSON.parse(Schema.encodeSync(codec)(decoded))).toEqual(wire);
    }
  });
});

describe("Turn", () => {
  const started = { id: turnId, startedAt: utcInstant };

  const terminalTurns = (terminalAt: string): ReadonlyArray<typeof ConversationTurn.Encoded> => [
    TurnWire.Completed({ ...started, terminalAt }),
    TurnWire.Failed({ ...started, terminalAt, reason: "HostedInferenceTimedOut" }),
    TurnWire.Interrupted({ ...started, terminalAt }),
  ];

  it("round-trips Pending and terminal Turns, including one that ends when it starts", () => {
    for (const wire of [
      TurnWire.Pending(started),
      ...terminalTurns(utcInstant),
      ...terminalTurns(laterInstant),
    ]) {
      const decoded = Schema.decodeSync(ConversationTurn)(wire);

      expect(Schema.encodeSync(ConversationTurn)(decoded)).toEqual(wire);
    }
  });

  it("rejects a terminal time before the start and points at terminalAt", () => {
    const paths = terminalTurns("2026-08-10T00:30:00.249Z").map((wire) =>
      Schema.decodeResult(ConversationTurn)(wire).pipe(
        Result.match({
          onFailure: ({ issue }) =>
            SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues.map(({ path }) => path),
          onSuccess: () => [],
        })
      )
    );

    expect(paths).toEqual([[["terminalAt"]], [["terminalAt"]], [["terminalAt"]]]);
  });
});

describe("Hosted Agent Session", () => {
  it("bounds the cursor and revision of a CompactedConversation", () => {
    const compacted = {
      text: "Prefiere pesos",
      throughSequence: 0n,
      revision: 1n,
      updatedAt: DateTime.makeUnsafe(utcInstant),
    };

    expect(accepts(CompactedConversation, compacted)).toBe(true);
    expect(accepts(CompactedConversation, { ...compacted, throughSequence: -1n })).toBe(false);
    expect(accepts(CompactedConversation, { ...compacted, revision: 0n })).toBe(false);
  });

  it("round-trips only non-empty text as Compaction output", () => {
    const output = { compactedConversation: "Prefiere pesos" };
    const decoded = Schema.decodeSync(CompactedConversationOutput)(output);

    expect(decoded).toEqual(output);
    expect(Schema.encodeSync(CompactedConversationOutput)(decoded)).toEqual(output);
    expect(accepts(CompactedConversationOutput, { compactedConversation: "" })).toBe(false);
    expect(accepts(CompactedConversationOutput, { compactedConversation: 7 })).toBe(false);
  });

  it("decodes only the active, idle-ended and revoked statuses", () => {
    const session = {
      id: "5e550000-0000-4000-8000-00000000000e",
      subjectUserId: "05e20000-0000-4000-8000-00000000000f",
      consentBasis: {
        grantId: "c0150000-0000-4000-8000-000000000010",
        disclosureRevision: "disclosure-1",
        disclosureSha256: "a".repeat(64),
        policyRevision: "policy-2",
        policySha256: "b".repeat(64),
      },
      startedAt: utcInstant,
      lastTerminalTurnAt: Option.none(),
    };

    expect(
      ["active", "idle-ended", "revoked", "paused"].map((status) =>
        accepts(HostedAgentSession, { ...session, status })
      )
    ).toEqual([true, true, true, false]);
  });
});
