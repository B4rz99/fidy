import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Match, Schema } from "effect";
import {
  HostedConversation,
  type HostedConversationRequest,
  HostedConversations,
  type HostedConversationsRequest,
} from "~/agent/declarations";
import { StoredCards } from "~/agent/cards.pure";
import { HostedAgentSessionId, TranscriptText, TranscriptTurnId } from "~/agent/model.pure";
import { CanonicalOperationId } from "~/canonical-operations/model.pure";
import { confirmationCommandSql } from "./hosted-confirmation";
import {
  channelReply,
  channelStatus,
  forgetTurnContent,
  refuseConversation,
} from "./local-turn-store";
import { mayHaveChanged } from "./tool-reply";
import { reviewOutcome } from "./turn-cards";

const conversationPageSize = 50;

const turnPageSize = 20;

const previewLength = 160;

const StoredStatus = Schema.Literals(["pending", "completed", "failed", "interrupted"]);

const Summaries = Schema.Array(
  Schema.Struct({
    id: HostedAgentSessionId,
    cursor: TranscriptTurnId,
    title: Schema.String,
    answer: Schema.OptionFromNullOr(Schema.String),
    cards: StoredCards,
    previous: StoredCards,
    status: StoredStatus,
    at: Schema.Int,
  })
);

const Turns = Schema.Array(
  Schema.Struct({
    id: TranscriptTurnId,
    text: Schema.OptionFromNullOr(TranscriptText),
    answer: Schema.OptionFromNullOr(TranscriptText),
    cards: StoredCards,
    status: StoredStatus,
    at: Schema.Int,
  })
);

const UnfinishedCalls = Schema.Array(
  Schema.Struct({
    turn: TranscriptTurnId,
    operation: CanonicalOperationId,
    outcome: Schema.String,
  })
);

const withOutcome = Effect.fn(function* <
  Row extends Readonly<{ status: typeof StoredStatus.Type }>,
>(user: string, rows: ReadonlyArray<Row>, turnOf: (row: Row) => TranscriptTurnId) {
  const sql = yield* SqliteClient;

  const ids = yield* Schema.encodeEffect(
    TranscriptTurnId.pipe(Schema.Array, Schema.fromJsonString)
  )(rows.map(turnOf));

  const calls = yield* Schema.decodeUnknownEffect(UnfinishedCalls)(
    yield* sql`SELECT c.turn_id AS turn,c.operation,c.outcome FROM hosted_tool_calls c JOIN hosted_turns t ON t.id=c.turn_id
    WHERE t.user_id=${user} AND t.id IN (SELECT value FROM json_each(${ids})) AND t.state IN ('failed','interrupted')`
  );

  const changed = new Set(calls.filter(mayHaveChanged).map(({ turn }) => turn));

  return rows.map((row) => ({
    ...row,
    status: Match.value<typeof StoredStatus.Type>(row.status).pipe(
      Match.whenOr("failed", "interrupted", () =>
        changed.has(turnOf(row)) ? ("unsure" as const) : ("failed" as const)
      ),
      Match.orElse((settled) => settled)
    ),
  }));
});

export const listConversations = Effect.fn(function* (
  user: string,
  { before }: typeof HostedConversationsRequest.Type
) {
  const sql = yield* SqliteClient;
  const cursor = before ?? null;

  const rows = yield* Schema.decodeUnknownEffect(Summaries)(
    yield* sql`WITH visible AS (
      SELECT session_id,min(CASE WHEN NOT ${sql.literal(confirmationCommandSql)} THEN rowid END) AS opening,max(rowid) AS latest
      FROM hosted_turns WHERE user_id=${user} AND browser_id IS NOT NULL AND request_text<>'' GROUP BY session_id)
    SELECT v.session_id AS id,l.id AS cursor,substr(o.request_text,1,${previewLength}) AS title,CASE WHEN l.state='completed' THEN substr(l.answer,1,${previewLength}) END AS answer,CASE WHEN l.state='completed' THEN l.cards_json ELSE '[]' END AS cards,
      coalesce((SELECT p.cards_json FROM hosted_turns p WHERE p.user_id=${user} AND p.session_id=v.session_id AND p.state='completed' AND p.rowid<v.latest ORDER BY p.rowid DESC LIMIT 1),'[]') AS previous,CASE WHEN l.state IN ('queued','running','proposed') THEN 'pending' ELSE l.state END AS status,l.start_ms AS at
    FROM visible v JOIN hosted_turns o ON o.rowid=v.opening JOIN hosted_turns l ON l.rowid=v.latest
    WHERE ${cursor} IS NULL OR v.latest<(SELECT rowid FROM hosted_turns WHERE id=${cursor} AND user_id=${user})
    ORDER BY v.latest DESC LIMIT ${conversationPageSize + 1}`
  );

  const page = yield* withOutcome(
    user,
    rows.slice(0, conversationPageSize),
    ({ cursor: latest }) => latest
  );

  return yield* Schema.encodeEffect(HostedConversations)({
    conversations: page.map(({ cards, previous, ...summary }) => ({
      ...summary,
      review: reviewOutcome({ latest: cards, previous }),
    })),
    more: rows.length > conversationPageSize,
  }).pipe(Effect.map(channelReply(channelStatus.ok)));
});

export const readConversation = Effect.fn(function* (
  user: string,
  { id, before }: typeof HostedConversationRequest.Type
) {
  const sql = yield* SqliteClient;
  const cursor = before ?? null;

  const rows = yield* Schema.decodeUnknownEffect(Turns)(
    yield* sql`SELECT id,CASE WHEN NOT ${sql.literal(confirmationCommandSql)} THEN request_text END AS text,CASE WHEN state='completed' THEN answer END AS answer,CASE WHEN state='completed' THEN cards_json ELSE '[]' END AS cards,
      CASE WHEN state IN ('queued','running','proposed') THEN 'pending' ELSE state END AS status,start_ms AS at
    FROM hosted_turns WHERE user_id=${user} AND session_id=${id} AND browser_id IS NOT NULL AND request_text<>''
      AND (${cursor} IS NULL OR rowid<(SELECT rowid FROM hosted_turns WHERE id=${cursor} AND user_id=${user}))
    ORDER BY rowid DESC LIMIT ${turnPageSize + 1}`
  );

  const turns = yield* withOutcome(user, rows.slice(0, turnPageSize), ({ id: turn }) => turn);

  return yield* Schema.encodeEffect(Schema.toCodecJson(HostedConversation))({
    turns: turns.toReversed(),
    earlier: rows.length > turnPageSize,
  }).pipe(Effect.map(channelReply(channelStatus.ok)));
});

const OwnTurns = Schema.Array(Schema.Struct({ id: Schema.String, state: Schema.String }));

const pendingStates = ["queued", "running", "proposed"];

export const forgetConversation = Effect.fn(function* (user: string, id: HostedAgentSessionId) {
  const sql = yield* SqliteClient;

  const turns = yield* Schema.decodeUnknownEffect(OwnTurns)(
    yield* sql`SELECT id,state FROM hosted_turns WHERE user_id=${user} AND session_id=${id}`
  );

  if (turns.some(({ state }) => pendingStates.includes(state))) {
    return channelReply(channelStatus.conflict)({ status: "awaiting_delivery" });
  }

  if (turns.length === 0) yield* refuseConversation(user, id);

  yield* Effect.forEach(turns, (turn) => forgetTurnContent(turn.id), { discard: true });
  yield* sql`UPDATE hosted_agent_sessions SET compacted_text=NULL,compacted_through=0 WHERE id=${id} AND user_id=${user}`;

  return channelReply(channelStatus.ok)({ status: "forgotten" });
});
