import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Clock, Effect, Option, Schema } from "effect";
import type { UserId } from "~/identity/model.pure";
import { Notice, NoticeId } from "~/notices/model.pure";
import { AgentNotice, MarkSeenOutcome } from "~/notices/declarations";
import {
  type SuggestedOperationCaller,
  checkpointSuggestedOperations,
  suggestOperation,
} from "~/canonical-operations/operations";
import type { LocalMutationResult } from "~/canonical-admission/canonical-admission-contract";
import type { OwnedStatement } from "~/owner-write/declarations";
import { NextStep } from "~/public-http/declarations";
import { noticeWantedCondition } from "./freshness";

const pageSize = 50;

const nextOperationsLimit = 3;

const listNoticesOperation = "notices.listNotices";

const ListedNotices = Schema.Array(
  Schema.Struct({
    id: NoticeId,
    notice: Schema.fromJsonString(Notice),
    stagedAt: Schema.DateTimeUtcFromMillis,
    seenAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromMillis),
  })
);

const listedCondition = (user: UserId, now: number): OwnedStatement => {
  const wanted = noticeWantedCondition(now);

  return {
    sql: `n.user_id=? AND n.kind<>'WhatsAppConnected' AND n.not_before_ms<=? AND n.retain_until_ms>? AND ${wanted.sql}`,
    params: [user, now, now, ...wanted.params],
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

export const readLocalNotices = Effect.fn(function* (user: UserId) {
  const sql = yield* SqliteClient;
  const listed = listedCondition(user, yield* Clock.currentTimeMillis);

  const notices = yield* Schema.decodeUnknownEffect(ListedNotices)(
    yield* sql.unsafe(
      `SELECT n.id,n.notice_json AS notice,n.staged_ms AS stagedAt,n.seen_ms AS seenAt FROM notices n WHERE ${listed.sql} ORDER BY n.staged_ms DESC,n.id DESC LIMIT ${pageSize}`,
      listed.params
    )
  );

  return {
    status: 200,
    outcome: "success" as const,
    body: {
      data: yield* AgentNotice.pipe(Schema.Array, Schema.toCodecJson, Schema.encodeEffect)(notices),
      next: [],
    },
  } satisfies LocalMutationResult;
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

const encodeIds = NoticeId.pipe(Schema.Array, Schema.fromJsonString, Schema.encodeEffect);

export const markLocalNoticesSeen = Effect.fn(function* (
  user: UserId,
  ids: ReadonlyArray<NoticeId>
) {
  const sql = yield* SqliteClient;
  const now = yield* Clock.currentTimeMillis;

  const marked =
    yield* sql`UPDATE notices SET seen_ms=${now} WHERE user_id=${user} AND seen_ms IS NULL AND id IN(SELECT value FROM json_each(${yield* encodeIds(ids)})) RETURNING 1`;

  return {
    status: 200,
    outcome: "success" as const,
    body: {
      data: yield* Schema.encodeEffect(Schema.toCodecJson(MarkSeenOutcome))({
        marked: marked.length,
      }),
      next: [],
    },
  } satisfies LocalMutationResult;
});
