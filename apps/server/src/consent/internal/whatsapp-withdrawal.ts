import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Data, Effect, Option } from "effect";
import type { ConsentSubject } from "~/consent/declarations";
import { protectConsentStatement } from "~/consent/operations";
import { newId } from "~/secret-material/secret-material";
import type { WhatsAppTurnAdmission } from "~/whatsapp/whatsapp-contract";

const providerPrecisionMs = 1000;

const Subject = Data.taggedEnum<ConsentSubject>();

export const withdrawThroughWhatsApp = Effect.fn(function* (
  event: WhatsAppTurnAdmission,
  otherDecisionOpen: boolean
) {
  const sql = yield* SqliteClient;

  const prior =
    yield* sql`SELECT 1 FROM consent_history WHERE user_id=${event.userId} AND record_type='processing_withdrawal' AND decision_message_id=${event.messageId}`;

  if (prior.length > 0) return "replayed" as const;

  if (Option.isNone(event.replyToMessageId) && otherDecisionOpen) {
    return "none" as const;
  }

  const decidedBefore = event.occurredAtMs + providerPrecisionMs;
  const replyTo = Option.getOrElse(event.replyToMessageId, () => "");

  const statement = protectConsentStatement({
    subject: Subject.User({ userId: event.userId }),
    requirement: "active",
    statement: {
      sql: `INSERT INTO consent_history(record_type,id,user_id,grant_record_id,decision_message_id,decision_received_at_ms,occurred_at_ms)
    SELECT 'processing_withdrawal',?,g.user_id,g.id,?,?,? FROM consent_history g JOIN users u ON u.id=g.user_id
    WHERE g.user_id=? AND g.record_type='processing_grant'
    AND u.whatsapp_portfolio_id=? AND u.whatsapp_bsuid=? AND u.whatsapp_verified_at_ms<?
    AND (?='' OR EXISTS(SELECT 1 FROM consent_history d WHERE d.user_id=g.user_id AND d.record_type IN('processing_grant','whatsapp_grant') AND d.disclosure_message_id=?))
    AND NOT EXISTS(SELECT 1 FROM consent_history a WHERE a.user_id=g.user_id AND a.record_type IN('processing_grant','processing_renewal','whatsapp_grant') AND a.occurred_at_ms>=?)`,
      params: [
        newId(),
        event.messageId,
        event.receivedAtMs,
        yield* Clock.currentTimeMillis,
        event.userId,
        event.portfolioId,
        event.bsuid,
        decidedBefore,
        replyTo,
        replyTo,
        decidedBefore,
      ],
    },
  });

  const recorded = yield* sql.unsafe(statement.sql + " RETURNING id", statement.params);

  return recorded.length === 1 ? ("recorded" as const) : ("none" as const);
});
