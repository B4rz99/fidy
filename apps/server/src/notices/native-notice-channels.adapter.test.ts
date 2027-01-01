import { it } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { expect } from "vitest";
import { TranscriptText } from "~/agent/model.pure";
import { dayMs } from "~/kernel/time.pure";
import { openOfferJourney } from "~/onboarding/offer-journey.test-fixture";
import { newId } from "~/secret-material/secret-material";
import { Notice } from "./model.pure";
import { listedOf, markSeen, readingAgent } from "./notice-agent.test-fixture";

const kind = "ManualForwardOutcome";

const text = TranscriptText.make("Registré $36.900 en Comercio (Restaurantes).");

const anyInstant: unknown = expect.any(String);

const openDelivery = Effect.gen(function* () {
  const journey = yield* openOfferJourney(15);
  const now = yield* Clock.currentTimeMillis;
  const id = newId();

  const notice = yield* Schema.encodeEffect(Schema.fromJsonString(Notice))(
    Notice.cases.ManualForwardOutcome.make({ receipt: id, text })
  );

  journey.user.rows(
    "INSERT INTO notices(id,user_id,kind,natural_key,notice_json,correlation,staged_ms,not_before_ms,expires_ms,retain_until_ms,due_ms) VALUES(?1,?2,'ManualForwardOutcome',?1,?3,?1,?4,?4,?5,?6,?4)",
    id,
    journey.userId,
    notice,
    now,
    now + dayMs,
    now + 7 * dayMs
  );

  return {
    ...journey,
    agent: yield* readingAgent(journey),
    outcomes: Effect.sync(() =>
      journey.user
        .rows("SELECT outcome FROM notices WHERE kind='ManualForwardOutcome'")
        .map(({ outcome }) => outcome)
    ),
    copies: Effect.map(journey.sent, (sent) => sent.filter((message) => message === text).length),
  };
});

it.live("does not send a Notice that a read-only agent acknowledged for every channel", () =>
  Effect.gen(function* () {
    const delivery = yield* openDelivery;
    const { agent, work, outcomes, copies } = delivery;
    yield* markSeen(agent, yield* listedOf(agent, kind));
    yield* work;

    expect(yield* outcomes).toEqual(["withdrawn"]);
    expect(yield* copies).toBe(0);
    expect(yield* listedOf(yield* readingAgent(delivery), kind)).toMatchObject([
      { seenAt: anyInstant },
    ]);
  })
);

it.live("withholds a Notice acknowledged after its delivery was prepared", () =>
  Effect.gen(function* () {
    const { user, work, outcomes, copies } = yield* openDelivery;
    user.rows(
      "CREATE TRIGGER acknowledge AFTER UPDATE OF attempts ON notices BEGIN UPDATE notices SET seen_ms=staged_ms WHERE id=NEW.id; END"
    );
    yield* work;

    expect(yield* outcomes).toEqual(["withdrawn"]);
    expect(yield* copies).toBe(0);
  })
);

it.live("sends a Notice on WhatsApp once and shows it to agents as seen", () =>
  Effect.gen(function* () {
    const { agent, control, work, outcomes, copies } = yield* openDelivery;
    yield* control("/kapso-accept");
    yield* work;
    yield* work;

    expect(yield* outcomes).toEqual(["accepted"]);
    expect(yield* copies).toBe(1);
    expect(yield* listedOf(agent, kind)).toMatchObject([{ seenAt: anyInstant }]);
  })
);

it.live("never repeats a send that started, even when an agent then reads the Notice", () =>
  Effect.gen(function* () {
    const { agent, user, work, outcomes, copies } = yield* openDelivery;
    user.rows("UPDATE notices SET started_ms=staged_ms WHERE kind='ManualForwardOutcome'");
    yield* markSeen(agent, yield* listedOf(agent, kind));
    yield* work;

    expect(yield* outcomes).toEqual(["ambiguous"]);
    expect(yield* copies).toBe(0);
  })
);
