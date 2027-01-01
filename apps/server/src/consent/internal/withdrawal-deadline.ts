import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Option, Schema } from "effect";
import { withdrawalErasesAtMs } from "~/consent/decisions.pure";
import { UserId } from "~/identity/model.pure";
import { type StoreAlarm, preserveStoreAlarm } from "~/runtime/sqlite/sqlite";

const OpenWithdrawal = Schema.Array(Schema.Struct({ user: UserId, countsFromMs: Schema.Int }));

export const findWithdrawalErasure = Effect.gen(function* () {
  const sql = yield* SqliteClient;

  const [open] = yield* Schema.decodeUnknownEffect(OpenWithdrawal)(
    yield* sql`SELECT w.user_id AS user,COALESCE(w.erasure_from_ms,w.occurred_at_ms) AS countsFromMs FROM consent_history w
      WHERE w.record_type='processing_withdrawal'
      AND NOT EXISTS(SELECT 1 FROM consent_history n WHERE n.record_type='processing_renewal' AND n.withdrawal_id=w.id AND n.user_id=w.user_id)
      AND NOT EXISTS(SELECT 1 FROM erasure_requests)`
  );

  return Option.map(Option.fromUndefinedOr(open), ({ user, countsFromMs }) => ({
    user,
    erasesAtMs: withdrawalErasesAtMs(countsFromMs),
  }));
});

export const armWithdrawalErasure = Effect.fn(function* (storage: StoreAlarm) {
  const erasure = yield* findWithdrawalErasure;

  return Option.isSome(erasure)
    ? yield* preserveStoreAlarm(storage, erasure.value.erasesAtMs)
    : false;
});
