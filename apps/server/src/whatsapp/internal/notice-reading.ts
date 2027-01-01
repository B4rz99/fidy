import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Option, Predicate, Schema } from "effect";
import { prepareLocalWrite } from "~/canonical-admission/canonical-admission";
import { committedResult } from "~/canonical-admission/canonical-admission-contract";
import type { UserId } from "~/identity/model.pure";
import { ListedNotice, MarkedNotices, maximumListedNotices } from "~/notices/declarations";
import { outcomeOnceSeen } from "~/notices/decisions.pure";
import {
  Notice,
  NoticeId,
  NoticeOutcome,
  ReadableNotice,
  readableNoticeKinds,
} from "~/notices/model.pure";
import { isLinkReminderWanted } from "~/onboarding/onboarding";

const ReadableRow = Schema.Struct({
  id: NoticeId,
  stored: Schema.fromJsonString(Notice),
  readable: ReadableNotice.pipe(Schema.toCodecJson, Schema.fromJsonString),
  announced_ms: Schema.DateTimeUtcFromMillis,
  seen_ms: Schema.OptionFromNullOr(Schema.DateTimeUtcFromMillis),
});

const UnseenRow = Schema.Struct({
  id: NoticeId,
  outcome: Schema.OptionFromNullOr(NoticeOutcome),
  started_ms: Schema.OptionFromNullOr(Schema.Int),
});

const listing = ListedNotice.pipe(Schema.Array, Schema.toCodecJson, Schema.encodeEffect);

export const readLocalNotices = Effect.fn(function* (user: UserId, current: number) {
  const sql = yield* SqliteClient;

  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(ReadableRow))(
    yield* sql`SELECT id,notice_json AS stored,notice_json AS readable,announced_ms,seen_ms FROM (
      SELECT id,notice_json,max(staged_ms,not_before_ms) AS announced_ms,seen_ms
      FROM whatsapp_notices WHERE user_id=${user} AND ${sql.in("kind", readableNoticeKinds)} AND notice_json IS NOT NULL
      AND not_before_ms<=${current} AND retain_until_ms>${current}
      ORDER BY seen_ms IS NOT NULL,announced_ms DESC,id DESC LIMIT ${maximumListedNotices}
    ) ORDER BY announced_ms DESC,id DESC`
  );

  const wanted = yield* Effect.filter(rows, ({ stored }) =>
    Predicate.isTagged(stored, "ProviderLinkReminder")
      ? isLinkReminderWanted(user, stored.trialEndsAt, current)
      : Effect.succeed(true)
  );

  return committedResult(
    yield* listing(
      wanted.map((row) => ({
        id: row.id,
        notice: row.readable,
        announcedAt: row.announced_ms,
        seenAt: row.seen_ms,
      }))
    )
  );
});

type SeenNotices = Readonly<{
  ids: ReadonlyArray<NoticeId>;
  user: UserId;
  current: number;
}>;

const NoticeIds = NoticeId.pipe(Schema.Array, Schema.fromJsonString);

export const markLocalNoticesSeen = Effect.fn(function* ({ ids, user, current }: SeenNotices) {
  const sql = yield* SqliteClient;

  const unseen = yield* Schema.decodeUnknownEffect(Schema.Array(UnseenRow))(
    yield* sql`SELECT id,outcome,started_ms FROM whatsapp_notices WHERE user_id=${user} AND id IN (SELECT value FROM json_each(${yield* Schema.encodeEffect(NoticeIds)(ids)})) AND ${sql.in("kind", readableNoticeKinds)} AND seen_ms IS NULL`
  );

  yield* Effect.forEach(
    unseen,
    ({ id, outcome, started_ms }) => {
      const settled = outcomeOnceSeen({ outcome, started: Option.isSome(started_ms) }).pipe(
        Option.getOrNull
      );

      return sql`UPDATE whatsapp_notices SET seen_ms=${current},outcome=${settled},due_ms=CASE WHEN ${settled} IS NULL THEN due_ms END WHERE id=${id}`;
    },
    { discard: true }
  );

  return unseen.length;
});

const AddressNotice = Schema.Struct({ id: NoticeId });

export const addressNoticesToldIn = Effect.fn(function* (text: string, user: UserId) {
  const sql = yield* SqliteClient;

  const told = yield* Schema.decodeUnknownEffect(Schema.Array(AddressNotice))(
    yield* sql`SELECT id FROM whatsapp_notices WHERE user_id=${user} AND kind='ForwardingAddress' AND seen_ms IS NULL AND instr(${text},json_extract(notice_json,'$.address'))>0`
  );

  return told.map(({ id }) => id);
});

export const prepareLocalNoticesSeen = (seen: SeenNotices): ReturnType<typeof prepareLocalWrite> =>
  prepareLocalWrite({
    targets: seen.ids.map((id) => `notice:${id}`),
    commit: Effect.gen(function* () {
      const marked = yield* markLocalNoticesSeen(seen);

      return committedResult(
        yield* Schema.encodeEffect(Schema.toCodecJson(MarkedNotices))({ marked })
      );
    }),
  });
