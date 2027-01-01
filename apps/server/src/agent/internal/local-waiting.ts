import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import { dailyTurnLimits, dailyTurnsSpentText } from "~/agent/decisions.pure";
import { TranscriptText } from "~/agent/model.pure";
import { UserId } from "~/identity/model.pure";
import { holdWaitingStatementDocument, statementCapacityRefusal } from "~/ingestion/ingestion";
import { NativeStatementDocument } from "~/ingestion/ingestion-contract";
import { Notice } from "~/notices/model.pure";
import { newId } from "~/secret-material/secret-material";
import { stageNotice } from "~/whatsapp/whatsapp";
import { isHostedConfirmationAttempt } from "./hosted-confirmation";
import { refuseDocument, retainOrigin } from "./local-document-reply";
import type { LocalTurn } from "./local-turn";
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
  receivedAt: Schema.Int,
  text: TranscriptText,
  reply: Schema.OptionFromNullOr(Schema.String),
  phone: Schema.OptionFromNullOr(Schema.String),
  media: Schema.OptionFromNullOr(Schema.String),
});

const joined = (texts: ReadonlyArray<string>): string => texts.join("\n");

const answerSpentTurns = Effect.fn(function* (event: Inbound, storage: DurableObjectStorage) {
  const now = yield* Clock.currentTimeMillis;
  const user = yield* Schema.decodeEffect(UserId)(event.userId);
  const { tier, resetsAt } = yield* turnBudget(user, now);

  yield* stageNotice(
    user,
    Notice.cases.DailyTurnsSpent.make({
      resetsAt,
      limit: dailyTurnLimits[tier],
      askedAt: event.occurredAt,
      text: dailyTurnsSpentText(tier),
    }),
    storage
  );

  return channelReply(channelStatus.accepted)({ status: "turns_spent" });
});

const startInboundTurn = Effect.fn(function* (event: Inbound, storage: DurableObjectStorage) {
  const turn = yield* beginTurn(
    { userId: event.userId, id: Option.none(), conversation: Option.none() },
    event.text,
    storage
  );

  if (isResponse(turn)) {
    return turn.status === channelStatus.quota ? yield* answerSpentTurns(event, storage) : turn;
  }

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

const keepWaiting = Effect.fn(function* (event: Inbound, storage: DurableObjectStorage) {
  const now = yield* Clock.currentTimeMillis;
  const user = yield* Schema.decodeEffect(UserId)(event.userId);

  if (Option.isNone(yield* basisFor(user))) {
    return channelReply(channelStatus.forbidden)({ status: "user_action_required" });
  }

  if ((yield* turnBudget(user, now)).spent) return yield* answerSpentTurns(event, storage);

  const sql = yield* SqliteClient;

  const ahead = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ text: Schema.String }))
  )(yield* sql`SELECT text FROM hosted_whatsapp_waiting WHERE user_id=${user} AND turn_id IS NULL`);

  if (!Schema.is(TranscriptText)(joined([...ahead.map(({ text }) => text), event.text]))) {
    return channelReply(channelStatus.conflict)({ status: "awaiting_delivery" });
  }

  yield* sql`INSERT INTO hosted_whatsapp_waiting(user_id,portfolio,bsuid,message,endpoint,occurred_ms,kept_ms,reply_to,sandbox_phone,media_id,text) VALUES(${user},${event.portfolio},${event.bsuid},${event.message},${event.endpoint},${event.occurredAt},${now},${Option.getOrNull(event.reply)},${Option.getOrNull(event.phone)},${Option.getOrNull(event.media)},${event.text})`;

  return channelReply(channelStatus.accepted)({ status: "waiting" });
});

export const receiveInbound = Effect.fn(function* (event: Inbound, storage: DurableObjectStorage) {
  return (yield* mustWait(event.userId))
    ? yield* keepWaiting(event, storage)
    : yield* startInboundTurn(event, storage);
});

const dropUnanswerable = Effect.fn(function* (now: number) {
  const sql = yield* SqliteClient;

  yield* sql`DELETE FROM hosted_whatsapp_waiting AS w WHERE w.turn_id IS NULL AND (w.occurred_ms+${dayMs}<=${now}
    OR NOT EXISTS(SELECT 1 FROM users u WHERE u.id=w.user_id AND u.whatsapp_portfolio_id=w.portfolio AND u.whatsapp_bsuid=w.bsuid)
    OR EXISTS(SELECT 1 FROM consent_history c WHERE c.user_id=w.user_id AND c.record_type='processing_withdrawal' AND c.occurred_at_ms>=w.kept_ms))`;
});

const isText = ({ media }: typeof Waiting.Type): boolean => Option.isNone(media);

const needsOwnTurn = (waiting: typeof Waiting.Type): boolean =>
  !isText(waiting) || isHostedConfirmationAttempt(waiting.text);

const refusedStatement = Effect.fn(function* (
  [first]: ReadonlyArray<typeof Waiting.Type>,
  now: number
) {
  return first === undefined || isText(first)
    ? Option.none()
    : yield* statementCapacityRefusal(UserId.make(first.userId), now);
});

const startStatement = Effect.fn(function* (
  turn: LocalTurn,
  { media, ...waiting }: typeof Waiting.Type,
  { now, storage }: Readonly<{ now: number; storage: DurableObjectStorage }>
) {
  const doc = yield* Schema.decodeUnknownEffect(NativeStatementDocument)({
    ...waiting,
    mediaId: Option.getOrNull(media),
  });

  yield* retainOrigin(turn, doc);
  yield* holdWaitingStatementDocument(doc, now, storage);
});

export const startWaitingTurn = Effect.fn(function* (storage: DurableObjectStorage, now: number) {
  yield* dropUnanswerable(now);
  const sql = yield* SqliteClient;

  const waiting = yield* Schema.decodeUnknownEffect(Schema.Array(Waiting))(
    yield* sql`SELECT user_id AS userId,portfolio,bsuid,message,endpoint,occurred_ms AS occurredAt,kept_ms AS receivedAt,text,reply_to AS reply,sandbox_phone AS phone,media_id AS media FROM hosted_whatsapp_waiting WHERE turn_id IS NULL ORDER BY occurred_ms,rowid`
  );

  const refusal = yield* refusedStatement(waiting, now);

  const next = waiting.findIndex(Option.isSome(refusal) ? isText : needsOwnTurn);
  const together = next === -1 ? waiting : waiting.slice(0, Math.max(1, next));
  const newest = together.at(-1);

  if (newest === undefined) return;

  const turn = yield* startInboundTurn(
    {
      ...newest,
      text: TranscriptText.make(joined(together.map(({ text }) => text))),
      reply: Option.firstSomeOf(together.map(({ reply }) => reply).toReversed()),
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

  if (isResponse(turn) || isText(newest)) return;

  yield* Option.match(refusal, {
    onNone: () => startStatement(turn, newest, { now, storage }),
    onSome: (reason) => refuseDocument(turn, reason, storage),
  });
});
