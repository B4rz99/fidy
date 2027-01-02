import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Data, DateTime, Effect, Option, Schema } from "effect";
import { IanaTimeZone } from "~/kernel/context.pure";
import { type DeliveryWindow, dayMs, decideDaytimeDeliveryWindow } from "~/kernel/time.pure";
import { UserId } from "~/identity/model.pure";
import { type NextDayOffer, NextDayStep } from "~/onboarding/model.pure";
import { decideNextDay, nextDayEarliest } from "~/onboarding/decisions.pure";
import { ConsentSubject } from "~/consent/declarations";
import { protectConsentStatement } from "~/consent/operations";
import { findWhatsAppContact } from "~/agent/agent";
import type { ProactivityOffer, ProactivityOfferOutcome } from "~/insights/insights-contract";
import { findUnansweredDisclosure } from "~/insights/insights";
import { preserveStoreAlarm } from "~/runtime/sqlite/sqlite";
import { getForwardingStanding } from "./progress";

const Due = Schema.Struct({
  user_id: UserId,
  next_offer_ms: Schema.Int,
  time_zone: IanaTimeZone,
  whatsapp: Schema.BooleanFromBit,
});

const deliveryWindowAt = (at: number, timeZone: IanaTimeZone): DeliveryWindow =>
  decideDaytimeDeliveryWindow({
    now: DateTime.makeUnsafe(at),
    earliestAt: DateTime.makeUnsafe(at),
    expiresAt: DateTime.makeUnsafe(at + dayMs),
    timeZone,
  });

const scheduleRetry = ({
  now,
  timeZone,
}: Readonly<{ now: number; timeZone: IanaTimeZone }>): number => {
  const window = deliveryWindowAt(now + dayMs, timeZone);

  return window.status === "deferred" ? window.until : now + dayMs;
};

type Due = typeof Due.Type;

class NextDayOfferUnavailable extends Data.TaggedError("NextDayOfferUnavailable")<{
  readonly retryAt: number;
  readonly cause: unknown;
}> {}

const findDueOffer = Effect.fn(function* (now: number) {
  const sql = yield* SqliteClient;

  const guarded = protectConsentStatement({
    subject: ConsentSubject.Owner({ column: "u.id" }),
    requirement: "active",
    statement: {
      sql: "SELECT o.user_id,o.next_offer_ms,u.time_zone,u.whatsapp_verified_at_ms IS NOT NULL AS whatsapp FROM onboarding_progress o JOIN users u ON u.id=o.user_id WHERE o.next_offer IS NULL AND o.next_offer_ms<=? AND NOT EXISTS(SELECT 1 FROM erasure_requests) ",
      params: [now],
    },
  });

  const [due] = yield* Schema.decodeUnknownEffect(Schema.Array(Due))(
    yield* sql.unsafe(guarded.sql + " LIMIT 1", guarded.params)
  );

  return Option.fromUndefinedOr(due);
});

const postpone = Effect.fn(function* (
  due: Due,
  { storage, at }: Readonly<{ storage: DurableObjectStorage; at: number }>
) {
  const sql = yield* SqliteClient;
  yield* sql`UPDATE onboarding_progress SET next_offer_ms=${at} WHERE user_id=${due.user_id} AND next_offer IS NULL`;
  yield* preserveStoreAlarm(storage, at);
});

const settleOffer = Effect.fn(function* (due: Due, offered: NextDayOffer | "none") {
  const sql = yield* SqliteClient;
  yield* sql`UPDATE onboarding_progress SET next_offer=${offered} WHERE user_id=${due.user_id} AND next_offer IS NULL`;
});

const offerDue = Effect.fn(function* <E, R>(
  due: Due,
  {
    offer,
    storage,
    now,
  }: Readonly<{
    offer: (input: ProactivityOffer) => Effect.Effect<ProactivityOfferOutcome, E, R>;
    storage: DurableObjectStorage;
    now: number;
  }>
) {
  const user = due.user_id;
  const timeZone = due.time_zone;

  const unansweredSince = yield* findUnansweredDisclosure(user, now);

  const step = decideNextDay({
    now,
    due: due.next_offer_ms,
    automaticForwarding: (yield* getForwardingStanding(user)).automatic,
    whatsAppIdentity: due.whatsapp,
    unansweredSince,
    timeZone,
    window: deliveryWindowAt(
      nextDayEarliest({ now, due: due.next_offer_ms, unansweredSince }),
      timeZone
    ),
  });

  if (NextDayStep.$is("Sleep")(step)) return yield* postpone(due, { storage, at: step.until });

  if (NextDayStep.$is("Drop")(step)) return yield* settleOffer(due, "none");

  const contact = yield* findWhatsAppContact(user);
  const retry = scheduleRetry({ now, timeZone });

  if (Option.isNone(contact)) return yield* postpone(due, { storage, at: retry });
  const outcome = yield* offer({ user, kind: step.kind, contact: contact.value, now });

  if (outcome === "deferred") return yield* postpone(due, { storage, at: retry });
  yield* settleOffer(due, outcome === "enqueued" ? step.kind : "none");

  if (outcome === "enqueued") yield* preserveStoreAlarm(storage, now);
});

export const advanceNextDayOffer = Effect.fn(function* <E, R>(
  offer: (input: ProactivityOffer) => Effect.Effect<ProactivityOfferOutcome, E, R>,
  storage: DurableObjectStorage
) {
  const now = yield* Clock.currentTimeMillis;

  const due = yield* findDueOffer(now).pipe(
    Effect.mapError((cause) => new NextDayOfferUnavailable({ retryAt: now + dayMs, cause }))
  );

  if (Option.isNone(due)) return;

  const retryAt = scheduleRetry({ now, timeZone: due.value.time_zone });

  yield* offerDue(due.value, { offer, storage, now }).pipe(
    Effect.mapError((cause) => new NextDayOfferUnavailable({ retryAt, cause }))
  );
});
