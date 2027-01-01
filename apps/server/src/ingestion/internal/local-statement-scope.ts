import type { OwnedStatement } from "~/owner-write/declarations";
import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect } from "effect";
import type { UserId } from "~/identity/model.pure";

type HostedScope = Readonly<{ turn: string; user: UserId; current: number }>;

const hostedStatementSelection = ({ turn, user, current }: HostedScope): OwnedStatement => ({
  sql: `SELECT s.id FROM statement_submissions s
    JOIN hosted_turns t ON t.id=? AND t.user_id=s.user_id AND t.session_id=s.hosted_session_id AND t.state='running' AND t.deadline_ms>?
    JOIN hosted_whatsapp_inbound a ON a.turn_id=t.id AND a.user_id=s.user_id
    JOIN hosted_whatsapp_inbound o ON o.turn_id=s.hosted_turn_id AND o.user_id=a.user_id AND o.portfolio=a.portfolio AND o.bsuid=a.bsuid AND o.endpoint=a.endpoint
    WHERE s.user_id=? AND s.hosted_abandoned_at_ms IS NULL AND s.hosted_expires_at_ms>?`,
  params: [turn, current, user, current],
});

const hostedPhotoSelection = ({ turn, user, current }: HostedScope): OwnedStatement => ({
  sql: `SELECT m.id FROM media_submissions m
    JOIN hosted_turns t ON t.id=? AND t.user_id=m.user_id AND t.state='running' AND t.deadline_ms>?
    JOIN hosted_whatsapp_inbound a ON a.turn_id=t.id AND a.user_id=m.user_id AND a.portfolio=m.portfolio_id AND a.bsuid=m.bsuid AND a.endpoint=m.endpoint
    WHERE m.user_id=?`,
  params: [turn, current, user],
});

export const hostedReviewSelection = (scope: HostedScope): OwnedStatement => {
  const statements = hostedStatementSelection(scope);
  const photos = hostedPhotoSelection(scope);

  return {
    sql: `SELECT r.id FROM ingestion_review_items r WHERE r.user_id=? AND (r.statement_submission_id IN (${statements.sql})
    OR r.media_submission_id IN (${photos.sql}))`,
    params: [scope.user, ...statements.params, ...photos.params],
  };
};

export const hostedStatements = Effect.fn(function* (turn: string, user: UserId, current: number) {
  const scope = hostedStatementSelection({ turn, user, current });

  return (yield* SqliteClient).unsafe(scope.sql, scope.params);
});

export const hostedSubmissions = Effect.fn(function* (scope: HostedScope) {
  const statements = hostedStatementSelection(scope);
  const photos = hostedPhotoSelection(scope);

  return (yield* SqliteClient).unsafe(`${statements.sql} UNION ALL ${photos.sql}`, [
    ...statements.params,
    ...photos.params,
  ]);
});

export const hostedReviews = Effect.fn(function* (scope: HostedScope) {
  const { sql, params } = hostedReviewSelection(scope);

  return (yield* SqliteClient).unsafe(sql, params);
});
