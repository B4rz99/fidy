import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect } from "effect";
import type { OwnedStatement } from "~/owner-write/declarations";
import { trialPeriodUnpaidCondition } from "~/subscription/operations";
import { liveOAuthConnectionExistsCondition } from "~/oauth-agents/oauth-agents-contract";
import { providerCredentialExistsCondition } from "~/provider-authentication/provider-authentication-contract";

const column = (sql: string): OwnedStatement => ({ sql, params: [] });

export const noticeWantedCondition = (now: number): OwnedStatement => {
  const user = column("n.user_id");
  const expiresAt = column("n.expires_ms");

  const connection = liveOAuthConnectionExistsCondition({
    user,
    id: column("n.natural_key"),
    expiresAt,
    now,
  });

  const unpaid = trialPeriodUnpaidCondition({ user, trialEndsAt: expiresAt, nowEpochMs: now });
  const credential = providerCredentialExistsCondition(user);

  return {
    sql: `CASE WHEN n.kind='OAuthConnectionExpiring' THEN ${connection.sql}
      WHEN n.kind IN('TrialPeriodEnding','ProviderLinkReminder') THEN ${unpaid.sql} AND (n.kind='TrialPeriodEnding' OR NOT ${credential.sql})
      ELSE 1 END`,
    params: [...connection.params, ...unpaid.params, ...credential.params],
  };
};

export const noticeStillWanted = Effect.fn(function* (notice: string, now: number) {
  const sql = yield* SqliteClient;
  const wanted = noticeWantedCondition(now);

  const rows = yield* sql.unsafe(
    `SELECT 1 FROM notices n WHERE n.id=? AND (n.seen_ms IS NULL OR n.started_ms IS NOT NULL) AND ${wanted.sql}`,
    [notice, ...wanted.params]
  );

  return rows.length === 1;
});
