import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import type { UserId } from "~/identity/model.pure";
import { outcomeOnceSeen } from "~/notices/decisions.pure";
import { NoticeId, NoticeOutcome, ReadableNotice, readableNoticeKinds } from "~/notices/model.pure";
import { ListedNotice, MarkedNotices, maximumListedNotices } from "~/notices/declarations";
import {
  type SuggestedOperationCaller,
  checkpointSuggestedOperations,
  suggestOperation,
} from "~/canonical-operations/operations";
import { committedResult } from "~/canonical-admission/canonical-admission-contract";
import type { OwnedStatement } from "~/owner-write/declarations";
import { NextStep } from "~/public-http/declarations";
import { noticeWantedCondition } from "./freshness";

const nextOperationsLimit = 3;

const listNoticesOperation = "notices.listNotices";

const ListedRow = Schema.Struct({
  id: NoticeId,
  notice: ReadableNotice.pipe(Schema.toCodecJson, Schema.fromJsonString),
  announcedAt: Schema.DateTimeUtcFromMillis,
  seenAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromMillis),
});

const readableKinds = readableNoticeKinds.map(() => "?").join(",");

const listedCondition = (user: UserId, now: number): OwnedStatement => {
  const wanted = noticeWantedCondition(now);

  return {
    sql: `n.user_id=? AND n.kind IN(${readableKinds}) AND n.notice_json IS NOT NULL AND n.not_before_ms<=? AND n.retain_until_ms>? AND ${wanted.sql}`,
    params: [user, ...readableNoticeKinds, now, now, ...wanted.params],
  };
};

const unreadExists = Effect.fnUntraced(function* (user: UserId) {
  const sql = yield* SqliteClient;
  const listed = listedCondition(user, yield* Clock.currentTimeMillis);

  const rows = yield* sql.unsafe(
    `SELECT 1 FROM notices n WHERE n.seen_ms IS NULL AND ${listed.sql} LIMIT 1`,
    listed.params
  );

  return rows.length === 1;
});

const encodeListing = ListedNotice.pipe(Schema.Array, Schema.toCodecJson, Schema.encodeEffect);

export const readLocalNotices = Effect.fn(function* (user: UserId, current: number) {
  const sql = yield* SqliteClient;
  const listed = listedCondition(user, current);

  const notices = yield* Schema.decodeUnknownEffect(Schema.Array(ListedRow))(
    yield* sql.unsafe(
      `SELECT * FROM (
        SELECT n.id,n.notice_json AS notice,max(n.staged_ms,n.not_before_ms) AS announcedAt,n.seen_ms AS seenAt
        FROM notices n WHERE ${listed.sql}
        ORDER BY n.seen_ms IS NOT NULL,announcedAt DESC,n.id DESC LIMIT ${maximumListedNotices}
      ) ORDER BY announcedAt DESC,id DESC`,
      listed.params
    )
  );

  return committedResult(yield* encodeListing(notices));
});

const BodyWithNext = Schema.Struct({ data: Schema.Json, next: Schema.Array(Schema.Json) });

const decodeBody = Schema.decodeUnknownOption(BodyWithNext);

const encodeStep = Schema.encodeSync(Schema.toCodecJson(NextStep));

export const unreadNoticesNext = Effect.fn(function* (options: {
  readonly operation: string;
  readonly user: UserId;
  readonly body: Schema.Json;
  readonly caller: SuggestedOperationCaller;
}) {
  const { operation, user, body, caller } = options;

  if (operation === listNoticesOperation) return body;
  const decoded = decodeBody(body);

  if (Option.isNone(decoded) || !(yield* unreadExists(user))) return body;

  const suggestions = checkpointSuggestedOperations({
    candidates: [
      suggestOperation({
        tool: listNoticesOperation,
        hint: "Read the unread Notices to learn what Fidy has to tell the User.",
      }),
    ],
    caller,
  });

  if (suggestions.length === 0) return body;

  return {
    data: decoded.value.data,
    next: [...suggestions.map((suggestion) => encodeStep(suggestion)), ...decoded.value.next].slice(
      0,
      nextOperationsLimit
    ),
  };
});

const UnseenRow = Schema.Struct({
  id: NoticeId,
  outcome: Schema.OptionFromNullOr(NoticeOutcome),
  started_ms: Schema.OptionFromNullOr(Schema.Int),
});

const encodeIds = NoticeId.pipe(Schema.Array, Schema.fromJsonString, Schema.encodeEffect);

export const markLocalNoticesSeen = Effect.fn(function* ({
  ids,
  user,
  current,
}: Readonly<{ ids: ReadonlyArray<NoticeId>; user: UserId; current: number }>) {
  const sql = yield* SqliteClient;

  const unseen = yield* Schema.decodeUnknownEffect(Schema.Array(UnseenRow))(
    yield* sql`SELECT id,outcome,started_ms FROM notices WHERE user_id=${user} AND id IN(SELECT value FROM json_each(${yield* encodeIds(ids)})) AND ${sql.in("kind", readableNoticeKinds)} AND seen_ms IS NULL`
  );

  yield* Effect.forEach(
    unseen,
    ({ id, outcome, started_ms }) => {
      const settled = outcomeOnceSeen({ outcome, started: Option.isSome(started_ms) }).pipe(
        Option.getOrNull
      );

      return sql`UPDATE notices SET seen_ms=${current},outcome=${settled},due_ms=CASE WHEN ${settled} IS NULL THEN due_ms END WHERE id=${id}`;
    },
    { discard: true }
  );

  return committedResult(
    yield* Schema.encodeEffect(Schema.toCodecJson(MarkedNotices))({ marked: unseen.length })
  );
});

export const recordNoticeReceived = Effect.fn(function* ({
  user,
  notice,
  receivedAt,
}: Readonly<{ user: UserId; notice: string; receivedAt: number }>) {
  const sql = yield* SqliteClient;

  yield* sql`UPDATE notices SET seen_ms=coalesce(seen_ms,${receivedAt}) WHERE id=${notice} AND user_id=${user}`;
});

const AddressNotice = Schema.Struct({ id: NoticeId });

export const addressNoticesToldIn = Effect.fn(function* (text: string, user: UserId) {
  const sql = yield* SqliteClient;

  const told = yield* Schema.decodeUnknownEffect(Schema.Array(AddressNotice))(
    yield* sql`SELECT id FROM notices WHERE user_id=${user} AND kind='ForwardingAddress' AND seen_ms IS NULL AND instr(${text},json_extract(notice_json,'$.address'))>0`
  );

  return told.map(({ id }) => id);
});
