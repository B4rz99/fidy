export const openWithdrawals = `SELECT w.id,w.user_id,w.occurred_at_ms,COALESCE(w.erasure_from_ms,w.occurred_at_ms) AS counts_from_ms
  FROM consent_history w WHERE w.record_type='processing_withdrawal'
  AND NOT EXISTS(SELECT 1 FROM consent_history n WHERE n.record_type='processing_renewal' AND n.withdrawal_id=w.id AND n.user_id=w.user_id)`;

export const hasNoOpenWithdrawal = (userExpression: string): string =>
  `NOT EXISTS (SELECT 1 FROM (${openWithdrawals}) AS consent_user_revocations WHERE user_id = ${userExpression})`;
