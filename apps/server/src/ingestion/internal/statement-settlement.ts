import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect } from "effect";
import type { UserId } from "~/identity/model.pure";

export const settleStatementReview = Effect.fnUntraced(function* ({
  user,
  id,
  current,
  captured,
}: Readonly<{ user: UserId; id: string; current: number; captured: boolean }>) {
  const sql = yield* SqliteClient;

  if (captured) {
    yield* sql`UPDATE statement_backfill SET consumed_at_ms=coalesce(consumed_at_ms,${current}) WHERE user_id=${user} AND submission_id=${id}`;
  }

  const completed = yield* sql`UPDATE statement_submissions
        SET clarification_state='completed',clarification_ended_at_ms=${current}
        WHERE id=${id} AND user_id=${user} AND clarification_state IN ('awaiting','completed')
        AND NOT EXISTS(SELECT 1 FROM ingestion_review_items WHERE statement_submission_id=${id}
          AND coalesce(workspace_state,'pending')='pending') RETURNING id`;

  if (completed.length === 1 && !captured) {
    yield* sql`DELETE FROM statement_backfill WHERE user_id=${user} AND submission_id=${id} AND consumed_at_ms IS NULL`;
  }
});
