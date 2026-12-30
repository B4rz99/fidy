import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import { TranscriptText } from "~/agent/model.pure";
import { UserId } from "~/identity/model.pure";
import { newId } from "~/secret-material/secret-material";
import { isHostedConfirmationAttempt } from "./hosted-confirmation";
import {
  basisFor,
  beginTurn,
  channelReply,
  channelStatus,
  isResponse,
  turnBudget,
} from "./local-turn-store";

export const dayMs = 86400000;

export type Inbound = {
  userId: string;
  portfolio: string;
  bsuid: string;
  message: string;
  endpoint: string;
  occurredAt: number;
  text: TranscriptText;
  reply: Option.Option<string>;
  phone: Option.Option<string>;
  media: Option.Option<string>;
};

const Waiting = Schema.Struct({
  userId: Schema.String,
  portfolio: Schema.String,
  bsuid: Schema.String,
  message: Schema.String,
  endpoint: Schema.String,
  occurredAt: Schema.Int,
  text: TranscriptText,
  reply: Schema.OptionFromNullOr(Schema.String),
  phone: Schema.OptionFromNullOr(Schema.String),
});

const joined = (texts: ReadonlyArray<string>): string => texts.join("\n");

const startInboundTurn = Effect.fn(function* (event: Inbound, storage: DurableObjectStorage) {
  const turn = yield* beginTurn({ userId: event.userId, id: Option.none() }, event.text, storage);

  if (isResponse(turn)) return turn;
  const sql = yield* SqliteClient;
  yield* sql`INSERT INTO hosted_whatsapp_inbound(turn_id,user_id,portfolio,bsuid,message,endpoint,occurred_ms,reply_to,sandbox_phone,media_id,correlation) VALUES(${turn.id},${turn.user_id},${event.portfolio},${event.bsuid},${event.message},${event.endpoint},${event.occurredAt},${Option.getOrNull(event.reply)},${Option.getOrNull(event.phone)},${Option.getOrNull(event.media)},${newId()})`;

  return turn;
});

const mustWait = Effect.fn(function* (user: string) {
  const sql = yield* SqliteClient;

  const ahead =
    yield* sql`SELECT 1 WHERE EXISTS(SELECT 1 FROM hosted_turns WHERE user_id=${user} AND state IN ('queued','running','proposed')) OR EXISTS(SELECT 1 FROM hosted_whatsapp_waiting WHERE user_id=${user} AND turn_id IS NULL)`;

  return ahead.length > 0;
});

const keepWaiting = Effect.fn(function* (event: Inbound) {
  const now = yield* Clock.currentTimeMillis;
  const user = yield* Schema.decodeEffect(UserId)(event.userId);

  if (Option.isNone(yield* basisFor(user))) {
    return channelReply(channelStatus.forbidden)({ status: "user_action_required" });
  }

  if (!(yield* turnBudget(user, now))) {
    return channelReply(channelStatus.quota)({ status: "capacity_exceeded" });
  }

  const sql = yield* SqliteClient;

  const ahead = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ text: Schema.String }))
  )(yield* sql`SELECT text FROM hosted_whatsapp_waiting WHERE user_id=${user} AND turn_id IS NULL`);

  if (!Schema.is(TranscriptText)(joined([...ahead.map(({ text }) => text), event.text]))) {
    return channelReply(channelStatus.conflict)({ status: "awaiting_delivery" });
  }

  yield* sql`INSERT INTO hosted_whatsapp_waiting(user_id,portfolio,bsuid,message,endpoint,occurred_ms,kept_ms,reply_to,sandbox_phone,text) VALUES(${user},${event.portfolio},${event.bsuid},${event.message},${event.endpoint},${event.occurredAt},${now},${Option.getOrNull(event.reply)},${Option.getOrNull(event.phone)},${event.text})`;

  return channelReply(channelStatus.accepted)({ status: "waiting" });
});

export const receiveInbound = Effect.fn(function* (event: Inbound, storage: DurableObjectStorage) {
  return Option.isNone(event.media) && (yield* mustWait(event.userId))
    ? yield* keepWaiting(event)
    : yield* startInboundTurn(event, storage);
});

const dropUnanswerable = Effect.fn(function* (now: number) {
  const sql = yield* SqliteClient;

  yield* sql`DELETE FROM hosted_whatsapp_waiting AS w WHERE w.turn_id IS NULL AND (w.occurred_ms+${dayMs}<=${now}
    OR NOT EXISTS(SELECT 1 FROM users u WHERE u.id=w.user_id AND u.whatsapp_portfolio_id=w.portfolio AND u.whatsapp_bsuid=w.bsuid)
    OR EXISTS(SELECT 1 FROM consent_history c WHERE c.user_id=w.user_id AND c.record_type='processing_withdrawal' AND c.occurred_at_ms>=w.kept_ms))`;
});

export const startWaitingTurn = Effect.fn(function* (storage: DurableObjectStorage, now: number) {
  yield* dropUnanswerable(now);
  const sql = yield* SqliteClient;

  const waiting = yield* Schema.decodeUnknownEffect(Schema.Array(Waiting))(
    yield* sql`SELECT user_id AS userId,portfolio,bsuid,message,endpoint,occurred_ms AS occurredAt,text,reply_to AS reply,sandbox_phone AS phone FROM hosted_whatsapp_waiting WHERE turn_id IS NULL ORDER BY occurred_ms,rowid`
  );

  const command = waiting.findIndex(({ text }) => isHostedConfirmationAttempt(text));
  const together = command === -1 ? waiting : waiting.slice(0, Math.max(1, command));
  const newest = together.at(-1);

  if (newest === undefined) return;

  const turn = yield* startInboundTurn(
    {
      ...newest,
      text: TranscriptText.make(joined(together.map(({ text }) => text))),
      reply: Option.firstSomeOf(together.map(({ reply }) => reply).toReversed()),
      media: Option.none(),
    },
    storage
  );

  const messages = yield* Schema.encodeEffect(
    Schema.String.pipe(Schema.Array, Schema.fromJsonString)
  )(together.map(({ message }) => message));

  const read = sql`turn_id IS NULL AND message IN(SELECT value FROM json_each(${messages}))`;

  yield* isResponse(turn)
    ? sql`DELETE FROM hosted_whatsapp_waiting WHERE ${read}`
    : sql`UPDATE hosted_whatsapp_waiting SET turn_id=${turn.id} WHERE ${read}`;
});
