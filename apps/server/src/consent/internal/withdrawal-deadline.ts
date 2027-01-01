import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Option, Schema } from "effect";
import { withdrawalErasesAtMs } from "~/consent/decisions.pure";
import { UserId } from "~/identity/model.pure";
import { type StoreAlarm, preserveStoreAlarm } from "~/runtime/sqlite/sqlite";
import { openWithdrawals } from "./open-withdrawals";

const OpenWithdrawal = Schema.Array(Schema.Struct({ user: UserId, countsFromMs: Schema.Int }));

export const findWithdrawalErasure = Effect.gen(function* () {
  const sql = yield* SqliteClient;

  const [open] = yield* Schema.decodeUnknownEffect(OpenWithdrawal)(
    yield* sql.unsafe(
      `SELECT user_id AS user,counts_from_ms AS countsFromMs FROM (${openWithdrawals}) WHERE NOT EXISTS(SELECT 1 FROM erasure_requests)`
    )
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
