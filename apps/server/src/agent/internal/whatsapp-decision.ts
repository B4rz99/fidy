import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Option, Schema } from "effect";
import type { UserId } from "~/identity/model.pure";
import type { OwnedStatement } from "~/owner-write/declarations";

export const currentWhatsAppInbound = `SELECT i.message FROM hosted_whatsapp_inbound i
  WHERE i.turn_id=t.id AND i.user_id=u.id AND i.portfolio=u.whatsapp_portfolio_id AND i.bsuid=u.whatsapp_bsuid
    AND u.whatsapp_verified_at_ms<=i.occurred_ms+999`;

type WhatsAppDecision = Readonly<{ messageId: string; live: OwnedStatement }>;

export const findWhatsAppDecision = Effect.fn(function* (
  turn: Readonly<{ turnId: string; sessionId: string; user: UserId; current: number }>
) {
  const sql = yield* SqliteClient;

  const live: OwnedStatement = {
    sql: `EXISTS (SELECT 1 FROM hosted_turns t JOIN users u ON u.id=t.user_id
      WHERE t.id=? AND t.user_id=? AND t.session_id=? AND t.browser_id IS NULL AND t.state='running' AND t.deadline_ms>?
        AND EXISTS(${currentWhatsAppInbound}) AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE user_id=u.id))`,
    params: [turn.turnId, turn.user, turn.sessionId, turn.current],
  };

  const [row] = yield* sql.unsafe(
    `SELECT (${currentWhatsAppInbound}) AS messageId
      FROM hosted_turns t JOIN users u ON u.id=t.user_id WHERE t.id=? AND ${live.sql}`,
    [turn.turnId, ...live.params]
  );

  if (row === undefined) return Option.none<WhatsAppDecision>();

  const { messageId } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ messageId: Schema.String })
  )(row);

  return Option.some<WhatsAppDecision>({ messageId, live });
});
