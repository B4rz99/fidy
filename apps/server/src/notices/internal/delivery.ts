import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { type SqlClient, type SqlError } from "effect/sql";
import { type Cause, Clock, DateTime, Effect, Option, type PlatformError, Schema } from "effect";
import { decideDaytimeDeliveryWindow } from "~/kernel/time.pure";
import { UserId } from "~/identity/model.pure";
import {
  Notice,
  NoticeDecision,
  type NoticeMessage,
  type NoticeOutcome,
} from "~/notices/model.pure";
import { decideNotice, retryNoticeAt } from "~/notices/decisions.pure";
import type { InsightUnavailable } from "~/insights/insights-contract";
import {
  StoreAlarm,
  type StoreCapacity,
  type StoreCapacityUnavailable,
} from "~/runtime/sqlite/sqlite-contract";
import { withStoreCapacity } from "~/runtime/sqlite/sqlite";
import { HostedDeliveryCorrelationToken } from "~/whatsapp/declarations";
import { type HostedSender, type TemplateSenders } from "~/whatsapp/runtime";
import type {
  NoticeChannelContact,
  NoticeChannelReach,
  NoticeSendOnceInput,
  NoticeSendOnceResult,
} from "~/notices/notices-contract";
import { noticeStillWanted } from "./freshness";

const pageSize = 32;

const retentionPage = 128;

const NoticeRow = Schema.Struct({
  id: Schema.String,
  user_id: UserId,
  notice_json: Schema.String,
  correlation: HostedDeliveryCorrelationToken,
  not_before_ms: Schema.Int,
  expires_ms: Schema.Int,
  attempts: Schema.Int,
  started_ms: Schema.NullOr(Schema.Int),
});

type NoticeRow = typeof NoticeRow.Type;

type Staged = Readonly<{ row: NoticeRow; notice: Notice }>;

type Ready = Staged & Readonly<{ contact: NoticeChannelContact; message: NoticeMessage }>;

type NoticeChannel = Readonly<{
  reach: (
    user: UserId
  ) => Effect.Effect<
    Option.Option<NoticeChannelReach>,
    SqlError.SqlError | Schema.SchemaError,
    SqliteClient
  >;
  sendOnce: (
    input: NoticeSendOnceInput
  ) => Effect.Effect<
    NoticeSendOnceResult,
    | SqlError.SqlError
    | Schema.SchemaError
    | PlatformError.PlatformError
    | StoreCapacityUnavailable
    | InsightUnavailable
    | Cause.UnknownError,
    SqliteClient | HostedSender | TemplateSenders | SqlClient.SqlClient | StoreCapacity
  >;
}>;

const settle = Effect.fn(function* ({ row, notice }: Staged, outcome: NoticeOutcome) {
  const sql = yield* SqliteClient;

  const settled =
    yield* sql`UPDATE notices SET outcome=${outcome},due_ms=NULL WHERE id=${row.id} AND outcome IS NULL RETURNING 1`;

  if (settled.length === 1) {
    yield* Effect.logInfo({ component: "notice-delivery", kind: notice._tag, outcome });
  }
});

const preserveAlarm = Effect.fn(function* (instant: number) {
  yield* (yield* StoreAlarm).preserve(instant);
});

const deferUntil = Effect.fn(function* (row: NoticeRow, until: number) {
  const sql = yield* SqliteClient;
  yield* sql`UPDATE notices SET due_ms=${until} WHERE id=${row.id} AND outcome IS NULL AND started_ms IS NULL`;
  yield* preserveAlarm(until);
});

const lease = Effect.fn(function* (row: NoticeRow, now: number) {
  const sql = yield* SqliteClient;
  const retry = retryNoticeAt({ now, attempts: row.attempts });
  yield* sql`UPDATE notices SET due_ms=${retry},attempts=attempts+1 WHERE id=${row.id} AND outcome IS NULL AND started_ms IS NULL`;
  yield* preserveAlarm(retry);
});

const beforeStart = (
  staged: Staged
): Effect.Effect<boolean, SqlError.SqlError | Schema.SchemaError, SqliteClient> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    if (!(yield* noticeStillWanted(staged.row.id, now))) {
      yield* settle(staged, "withdrawn");

      return false;
    }

    const sql = yield* SqliteClient;

    const started =
      yield* sql`UPDATE notices SET started_ms=${now} WHERE id=${staged.row.id} AND started_ms IS NULL AND outcome IS NULL RETURNING 1`;

    return started.length === 1;
  });

const prepare = Effect.fn(function* (row: NoticeRow, channel: NoticeChannel) {
  const sql = yield* SqliteClient;
  const notice = yield* Schema.decodeEffect(Schema.fromJsonString(Notice))(row.notice_json);
  const staged: Staged = { row, notice };

  if (row.started_ms !== null) {
    yield* settle(staged, "ambiguous");

    return Option.none<Ready>();
  }

  const unseen =
    yield* sql`SELECT 1 FROM notices WHERE id=${row.id} AND (seen_ms IS NULL OR started_ms IS NOT NULL)`;

  const found = unseen.length === 0 ? Option.none() : yield* channel.reach(row.user_id);

  if (Option.isNone(found) || found.value.erasing) {
    yield* settle(staged, "withdrawn");

    return Option.none<Ready>();
  }

  const { contact, lastInboundAt, timeZone } = found.value;
  const now = yield* Clock.currentTimeMillis;

  const decision = decideNotice({
    notice,
    now,
    notBefore: row.not_before_ms,
    expiresAt: row.expires_ms,
    attempts: row.attempts,
    reachable: Option.isSome(contact),
    lastInboundAt,
    timeZone,
    window: decideDaytimeDeliveryWindow({
      now: DateTime.makeUnsafe(now),
      earliestAt: DateTime.makeUnsafe(now),
      expiresAt: DateTime.makeUnsafe(row.expires_ms),
      timeZone,
    }),
  });

  return yield* NoticeDecision.$match(decision, {
    Drop: ({ outcome }) => Effect.as(settle(staged, outcome), Option.none<Ready>()),
    Defer: ({ until }) => Effect.as(deferUntil(row, until), Option.none<Ready>()),
    Send: ({ message }) =>
      Option.match(contact, {
        onNone: () => Effect.succeed(Option.none<Ready>()),
        onSome: (reached) =>
          Effect.as(lease(row, now), Option.some<Ready>({ ...staged, contact: reached, message })),
      }),
  });
});

const deliverOne = Effect.fn(function* (row: NoticeRow, channel: NoticeChannel) {
  const ready = yield* withStoreCapacity("required")(prepare(row, channel));

  if (Option.isNone(ready)) return;
  const { contact, message, ...staged } = ready.value;

  const sent = yield* channel.sendOnce({
    user: row.user_id,
    operationId: row.id,
    correlation: row.correlation,
    deadline: row.expires_ms,
    contact,
    message,
    beforeStart: beforeStart(staged),
  });

  if (sent === "withheld") return;

  if (sent === "unavailable") {
    return yield* Effect.logWarning({
      component: "notice-delivery",
      kind: staged.notice._tag,
      outcome: "retry",
      reason: "channel_unavailable",
    });
  }

  if (sent === "refused") {
    yield* withStoreCapacity("required")(settle(staged, "withdrawn"));

    return;
  }

  yield* withStoreCapacity("required")(
    Effect.gen(function* () {
      yield* settle(staged, sent);

      if (sent === "accepted") {
        const sql = yield* SqliteClient;
        const sentAt = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE notices SET seen_ms=${sentAt} WHERE id=${row.id} AND seen_ms IS NULL`;
      }
    })
  );
});

const DueRows = Schema.Array(NoticeRow);

export const deliverNotices = Effect.fn(function* (channel: NoticeChannel) {
  const sql = yield* SqliteClient;
  const now = yield* Clock.currentTimeMillis;

  const rows = yield* Schema.decodeUnknownEffect(DueRows)(
    yield* sql`SELECT id,user_id,notice_json,correlation,not_before_ms,expires_ms,attempts,started_ms FROM notices WHERE outcome IS NULL AND due_ms<=${now} ORDER BY staged_ms,id LIMIT ${pageSize}`
  );

  const failures = yield* Effect.forEach(rows, (row) =>
    deliverOne(row, channel).pipe(
      Effect.as(0),
      Effect.catchCause((cause) =>
        Effect.logWarning({
          component: "notice-delivery",
          outcome: "retry",
          reason: "unavailable",
          cause,
        }).pipe(Effect.as(1))
      )
    )
  );

  yield* withStoreCapacity("required")(
    sql`DELETE FROM notices WHERE rowid IN(SELECT rowid FROM notices WHERE outcome IS NOT NULL AND retain_until_ms<=${now} ORDER BY retain_until_ms LIMIT ${retentionPage})`
  );
  yield* repairNoticeAlarm(now);

  return { attempted: rows.length, failed: failures.reduce((sum, failed) => sum + failed, 0) };
});

const NextDue = Schema.Struct({ due: Schema.NullOr(Schema.Int) });

export const repairNoticeAlarm = Effect.fn(function* (current: number) {
  const sql = yield* SqliteClient;

  const [next] =
    yield* sql`SELECT min(at) AS due FROM (SELECT min(due_ms) AS at FROM notices WHERE outcome IS NULL UNION ALL SELECT min(retain_until_ms) FROM notices WHERE outcome IS NOT NULL)`;

  const { due } = yield* Schema.decodeUnknownEffect(NextDue)(next);

  return due === null ? false : yield* (yield* StoreAlarm).preserve(Math.max(current, due));
});
