import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option } from "effect";
import { HostedActiveRequest, HostedContextSection } from "~/hosted-inference/declarations";
import { UserId } from "~/identity/model.pure";
import { InsightEventId } from "~/insights/model.pure";
import { IanaTimeZone } from "~/kernel/context.pure";
import {
  type SessionTranscriptEntry,
  assembleWorkingContext,
} from "~/agent/internal/working-context";
import {
  HostedAgentSessionId,
  ProactiveInsightTranscriptEntry,
  TranscriptEntryId,
  TranscriptText,
  TranscriptTurnId,
  UserTranscriptEntry,
} from "./model.pure";

type WorkingContextInput = Parameters<typeof assembleWorkingContext>[0];

const sessionId = HostedAgentSessionId.make("5e550000-0000-4000-8000-000000000001");

const otherSessionId = HostedAgentSessionId.make("5e550000-0000-4000-8000-000000000002");

const userId = UserId.make("05e20000-0000-4000-8000-000000000003");

const otherUserId = UserId.make("05e20000-0000-4000-8000-000000000004");

const activeTurnId = TranscriptTurnId.make("7e2b0000-0000-4000-8000-000000000005");

const earlierTurnId = TranscriptTurnId.make("7e2b0000-0000-4000-8000-000000000006");

const startedAt = DateTime.makeUnsafe("2026-08-10T00:30:00Z");

const user: WorkingContextInput["user"] = {
  serviceMarket: "CO",
  locale: "es-CO",
  timeZone: IanaTimeZone.make("America/Bogota"),
};

const retained = (
  text: string,
  sequence: bigint,
  {
    turnId = earlierTurnId,
    ...owner
  }: Partial<SessionTranscriptEntry & { turnId: TranscriptTurnId }> = {}
): SessionTranscriptEntry => ({
  sessionId,
  userId,
  sequence,
  entry: UserTranscriptEntry.make({
    id: TranscriptEntryId.make("e17a0000-0000-4000-8000-000000000007"),
    turnId,
    occurredAt: DateTime.makeUnsafe("2026-08-10T00:20:00Z"),
    text: TranscriptText.make(text),
  }),
  ...owner,
});

const assemble = (
  overrides: Partial<WorkingContextInput> = {}
): ReturnType<typeof assembleWorkingContext> =>
  assembleWorkingContext({
    sessionId,
    userId,
    activeTurnId,
    user,
    channel: "whatsapp",
    startedAt,
    memories: [],
    compactedConversation: Option.none(),
    transcript: [],
    proactiveReply: Option.none(),
    activeRequest: "¿Cuánto gasté?",
    ...overrides,
  });

const contextWith = (
  ...continuity: ReadonlyArray<HostedContextSection>
): Pick<ReturnType<typeof assembleWorkingContext>, "sections" | "activeRequest"> => ({
  sections: [
    HostedContextSection.AssistantPolicy({ user, channel: "whatsapp" }),
    HostedContextSection.TurnStarted({ startedAt, timeZone: "America/Bogota" }),
    HostedContextSection.ContinuityBoundary({ boundary: "open" }),
    ...continuity,
    HostedContextSection.ContinuityBoundary({ boundary: "close" }),
  ],
  activeRequest: HostedActiveRequest.Present({ text: "¿Cuánto gasté?" }),
});

describe("WorkingContext", () => {
  it("orders its sections and the Transcript, leaving out other owners and the active Turn", () => {
    const second = retained("segunda", 2n);
    const ninth = retained("novena", 9n);
    const tenth = retained("décima", 10n);

    expect(
      assemble({
        memories: [{ text: "Ahorro para un viaje" }, { text: "Cobro el día 15" }],
        compactedConversation: Option.some({ sessionId, userId, text: "Hablamos de mercado" }),
        transcript: [
          tenth,
          retained("otra sesión", 1n, { sessionId: otherSessionId }),
          second,
          retained("otra persona", 3n, { userId: otherUserId }),
          ninth,
          retained("turno activo", 11n, { turnId: activeTurnId }),
        ],
      })
    ).toEqual(
      contextWith(
        HostedContextSection.Memory({ text: "Ahorro para un viaje" }),
        HostedContextSection.Memory({ text: "Cobro el día 15" }),
        HostedContextSection.CompactedConversation({ text: "Hablamos de mercado" }),
        ...[second, ninth, tenth].map(({ entry }) => HostedContextSection.Transcript({ entry }))
      )
    );
  });

  it.each([
    ["Hosted Agent Session", { sessionId: otherSessionId, userId }],
    ["User", { sessionId, userId: otherUserId }],
  ])("leaves out a CompactedConversation of another %s", (_owner, owner) => {
    expect(
      assemble({ compactedConversation: Option.some({ ...owner, text: "Texto ajeno" }) })
    ).toEqual(contextWith());
  });

  it("includes the proactive message a User replied to only for that User", () => {
    const entry = ProactiveInsightTranscriptEntry.make({
      id: TranscriptEntryId.make("e17a0000-0000-4000-8000-000000000008"),
      insightEventId: InsightEventId.make("15e10000-0000-4000-8000-000000000009"),
      occurredAt: DateTime.makeUnsafe("2026-08-09T23:00:00Z"),
      text: TranscriptText.make("Tu resumen semanal"),
    });

    const earlier = retained("Hola", 1n);

    expect(
      assemble({ transcript: [earlier], proactiveReply: Option.some({ userId, entry }) })
    ).toEqual(
      contextWith(
        HostedContextSection.Transcript({ entry: earlier.entry }),
        HostedContextSection.ProactiveReply({ entry })
      )
    );
    expect(assemble({ proactiveReply: Option.some({ userId: otherUserId, entry }) })).toEqual(
      contextWith()
    );
  });
});
