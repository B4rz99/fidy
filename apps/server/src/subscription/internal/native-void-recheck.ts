import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import type { VoidRecheck } from "~/subscription/subscription-contract";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { liveRefundAuthority } from "./refund-acceptance";
import { refundFailureResponse } from "./refund-http-response";
import { RefundSubmissionSnapshot, submission } from "./refund-workflow";
import { type runOwnerRefund, storeRefundEvidence } from "./native-refund-work";
import { verifyCardVoid } from "./wompi-refund-client";

const cooldownMs = 60_000;

const verifiedStatus = 204,
  pendingStatus = 202;

const answer = (verified: boolean): Response =>
  new Response(null, {
    status: verified ? verifiedStatus : pendingStatus,
    headers: { "cache-control": "no-store" },
  });

const reserveCheck = Effect.fnUntraced(function* (call: typeof VoidRecheck.Type) {
  const { authority, userId, refundAttemptId, requestId } = call;
  const sql = yield* SqliteClient;
  const current = yield* Clock.currentTimeMillis;

  if (!liveRefundAuthority({ authority, current })) return refundFailureResponse("unsupported");

  const [row] =
    yield* sql`SELECT r.id,r.kind,r.transaction_id,r.amount_in_cents,r.original_cents,a.wompi_reference,s.wompi_source_id,r.status,r.verified_status
 FROM refund_attempt_context r JOIN billing_attempt_context a ON a.id=r.billing_attempt_id AND a.user_id=r.user_id
 JOIN payment_source_context s ON s.id=a.payment_source_id AND s.user_id=a.user_id
 JOIN billing_provider_transactions t ON t.attempt_id=a.id AND t.transaction_id=r.transaction_id AND t.status='APPROVED'
 WHERE r.user_id=${userId} AND r.id=${refundAttemptId} AND r.kind='card-void' AND r.verification_attempts=8
 AND r.submission_claimed_at_ms IS NOT NULL AND s.method='card' AND a.status='succeeded'
 AND r.wompi_environment='sandbox' AND a.wompi_environment='sandbox' AND s.wompi_environment='sandbox'
 AND NOT EXISTS(SELECT 1 FROM erasure_requests WHERE state<>'Draining')
 AND (SELECT count(*) FROM billing_provider_transactions WHERE attempt_id=a.id AND status='APPROVED')=1`;

  if (row === undefined) return refundFailureResponse("charge-unavailable");

  const [previous] =
    yield* sql`SELECT refund_id,operator_id FROM card_void_rechecks WHERE request_id=${requestId}`;

  if (previous !== undefined) {
    if (previous.refund_id !== refundAttemptId || previous.operator_id !== authority.operatorId) {
      return refundFailureResponse("idempotency-conflict");
    }

    return answer(row.verified_status === "VOIDED");
  }

  if (row.status !== "pending") return refundFailureResponse("charge-unavailable");

  const cutoff = current - cooldownMs;

  const saved =
    yield* sql`INSERT INTO card_void_rechecks(request_id,refund_id,operator_id,claimed_at_ms)
 SELECT ${requestId},id,${authority.operatorId},${current} FROM refund_attempts
 WHERE id=${refundAttemptId} AND last_verification_at_ms<=${cutoff}
 AND NOT EXISTS(SELECT 1 FROM card_void_rechecks WHERE refund_id=${refundAttemptId} AND claimed_at_ms>${cutoff}) RETURNING request_id`;

  if (saved.length !== 1) return refundFailureResponse("limited");

  return submission(yield* Schema.decodeUnknownEffect(RefundSubmissionSnapshot)(row));
});

export const recheckVoid = Effect.fnUntraced(function* (
  call: typeof VoidRecheck.Type,
  context: Parameters<typeof runOwnerRefund>[1]
) {
  if (
    !context.owns(call.userId) ||
    context.env.WOMPI_ENVIRONMENT !== "sandbox" ||
    !context.env.WOMPI_PRIVATE_KEY.startsWith("prv_test_")
  ) {
    return refundFailureResponse("unsupported");
  }

  const held = yield* reserveCheck(call).pipe(withStoreCapacity("required"));

  if ("headers" in held) return held;

  const evidence = yield* verifyCardVoid({
    http: yield* context.transport(context.env),
    input: held,
  });

  if (Option.isNone(evidence)) return answer(false);

  yield* storeRefundEvidence(call, evidence).pipe(withStoreCapacity("required"));

  return answer(true);
});
