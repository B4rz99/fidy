import { Category } from "@fidy/server/client";
import { Schema } from "effect";
import { Detail, Draft, DraftChanges } from "./draft";

export { amountText, draftMoney, groupAmount } from "./amount";

export {
  calendarMonth,
  dayAt,
  dayBefore,
  dayLabel,
  dayOfYear,
  groupByDay,
  lastDayOf,
  longDay,
  monthFrom,
  monthLabel,
  phoneTimeZone,
  startOfDay,
  weekDays,
  weekdayName,
  withoutObviousYear,
} from "./day";

export { Day, Detail, Draft, DraftChanges, emptyDraft, nonBlankText } from "./draft";

export const Editing = Schema.TaggedStruct("Editing", {});

export const MissingAmount = Schema.TaggedStruct("MissingAmount", {});

export const Confirmed = Schema.TaggedStruct("Confirmed", {});

export const Progress = Schema.Union([Editing, MissingAmount, Confirmed]);

export type Progress = typeof Progress.Type;

export const PendingRecording = Schema.Struct({
  retryKey: Schema.String,
  occurredAt: Schema.DateTimeUtcFromString,
  draft: Draft,
  status: Schema.Literals(["Sending", "Failed"]),
});

export type PendingRecording = typeof PendingRecording.Type;

export const QuickRecordState = Schema.Struct({
  draft: Draft,
  opened: Schema.OptionFromNullOr(Detail),
  progress: Progress,
  confirmations: Schema.Int,
  pending: Schema.Array(PendingRecording),
  hiddenFailures: Schema.Array(Schema.String),
  categories: Schema.Array(Category),
  categoriesFailed: Schema.Boolean,
});

export type QuickRecordState = typeof QuickRecordState.Type;

export const EditDraft = Schema.TaggedStruct("draft", { changes: DraftChanges });

export const RecordDraft = Schema.TaggedStruct("record", {});

export const RetryRecording = Schema.TaggedStruct("retry-recording", {});

export const HideFailure = Schema.TaggedStruct("hide-failure", { retryKey: Schema.String });

export const OpenDetail = Schema.TaggedStruct("detail", {
  detail: Schema.OptionFromNullOr(Detail),
});

export const QuickRecordCommand = Schema.Union([
  EditDraft,
  OpenDetail,
  RecordDraft,
  RetryRecording,
  HideFailure,
]);
