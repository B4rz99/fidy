import { ListedNotice, NoticeId } from "@fidy/server/client";
import { Schema } from "effect";

export const NoticesState = Schema.Struct({
  loading: Schema.Literals(["Idle", "Loading", "Ready", "Failed"]),
  notices: ListedNotice.pipe(Schema.toCodecJson, Schema.Array),
  refreshFailed: Schema.Boolean,
  open: Schema.Boolean,
  newIds: Schema.Array(NoticeId),
});

export type NoticesState = typeof NoticesState.Type;

export const NoticeAction = Schema.Literals(["Review", "GmailGuide", "SupportedBanks"]);

export type NoticeAction = typeof NoticeAction.Type;

export const NoticeCard = Schema.Struct({
  id: NoticeId,
  text: Schema.String,
  time: Schema.String,
  isNew: Schema.Boolean,
  action: Schema.OptionFromNullOr(NoticeAction),
});

export type NoticeCard = typeof NoticeCard.Type;

export const NoticesView = Schema.Struct({
  unseen: Schema.Int,
  latest: Schema.OptionFromNullOr(Schema.String),
  days: Schema.Array(Schema.Struct({ label: Schema.String, cards: Schema.Array(NoticeCard) })),
});

export type NoticesView = typeof NoticesView.Type;

export const OpenNotices = Schema.TaggedStruct("notices", { open: Schema.Boolean });

export const FollowNotice = Schema.TaggedStruct("follow-notice", { action: NoticeAction });

export const NoticesCommand = Schema.Union([OpenNotices, FollowNotice]);
