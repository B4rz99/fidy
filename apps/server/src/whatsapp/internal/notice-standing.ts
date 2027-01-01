import { SqliteClient } from "@effect/sql-sqlite-do/SqliteClient";
import { Effect, Schema } from "effect";
import type { UserId } from "~/identity/model.pure";
import { type Notice, NoticeOutcome } from "~/notices/model.pure";

const ForwardingAddressRow = Schema.Struct({
  outcome: Schema.NullOr(NoticeOutcome),
});

type NoticeKey = Readonly<{ user: UserId; kind: Notice["_tag"]; naturalKey: string }>;

export const noticeWasStaged = Effect.fn(function* ({ user, kind, naturalKey }: NoticeKey) {
  const sql = yield* SqliteClient;

  const staged =
    yield* sql`SELECT 1 FROM whatsapp_notices WHERE user_id=${user} AND kind=${kind} AND natural_key=${naturalKey}`;

  return staged.length > 0;
});

export type ForwardingAddressStanding = Readonly<{
  status: "none" | "unsettled" | "accepted" | "uncertain" | "undelivered";
}>;

export const forwardingAddressStanding = Effect.fn(function* (user: UserId) {
  const sql = yield* SqliteClient;

  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(ForwardingAddressRow))(
    yield* sql`SELECT outcome FROM whatsapp_notices WHERE user_id=${user} AND kind='ForwardingAddress' ORDER BY staged_ms DESC,rowid DESC LIMIT 1`
  );

  if (row?.outcome == null) {
    return { status: row === undefined ? "none" : "unsettled" } as const;
  }

  if (row.outcome === "accepted") return { status: "accepted" } as const;

  if (row.outcome === "ambiguous") return { status: "uncertain" } as const;

  return { status: "undelivered" } as const;
});
