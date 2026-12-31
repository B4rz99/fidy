import {
  Category,
  CategoryId,
  Currency,
  ListedRecurringSeries,
  MonthDay,
  RecurringDate,
  RecurringDocument,
  RecurringEdit,
  RecurringFulfillment,
  RecurringMonth,
  RecurringPlanInput,
  Transaction,
  TransactionId,
} from "@fidy/server/client";
import { Schema, Struct } from "effect";
import { FeedRow } from "@/features/transactions/contract";

const { kind, currency, amountMode, frequency } = RecurringPlanInput.fields;

export const RecurringSignedOut = Schema.TaggedStruct("SignedOut", {});

export const RecurringLoading = Schema.TaggedStruct("Loading", { month: RecurringMonth });

export const RecurringReady = Schema.TaggedStruct("Ready", {
  month: RecurringMonth,
  document: Schema.toCodecJson(RecurringDocument),
  matched: RecurringFulfillment.pipe(Schema.toCodecJson, Schema.Array),
  invalid: Schema.Array(Schema.String),
  matchesComplete: Schema.Boolean,
  linked: Transaction.mapFields(Struct.pick(["id", "counterparty"])).pipe(
    Schema.toCodecJson,
    Schema.Array
  ),
  series: ListedRecurringSeries.pipe(Schema.toCodecJson, Schema.Array),
  categories: Schema.Array(Category),
  refreshFailed: Schema.Boolean,
});

export type RecurringReady = typeof RecurringReady.Type;

export const RecurringFailed = Schema.TaggedStruct("Failed", { month: RecurringMonth });

export const RecurringState = Schema.Union([
  RecurringSignedOut,
  RecurringLoading,
  RecurringReady,
  RecurringFailed,
]);

export type RecurringState = typeof RecurringState.Type;

export const RecurringEntry = Schema.Struct({
  key: Schema.String,
  day: RecurringDate,
  name: Schema.String,
  category: Schema.OptionFromNullOr(CategoryId),
  amount: Schema.String,
  approximate: Schema.Boolean,
  status: Schema.Literals([
    "completed",
    "partial",
    "unconfirmed",
    "upcoming",
    "detected",
    "unsaved",
  ]),
});

export type RecurringEntry = typeof RecurringEntry.Type;

export const RecurringView = Schema.Struct({
  month: Schema.String,
  firstDay: RecurringDate,
  picked: Schema.OptionFromNullOr(RecurringDate),
  totals: Schema.Array(
    Schema.Struct({ currency: Currency, pending: Schema.String, paid: Schema.String })
  ),
  days: Schema.Array(
    Schema.Struct({
      day: RecurringDate,
      label: Schema.String,
      entries: Schema.Array(RecurringEntry),
    })
  ),
  mayMissPayments: Schema.Boolean,
  hasDetected: Schema.Boolean,
  hasPlans: Schema.Boolean,
});

export type RecurringView = typeof RecurringView.Type;

export const RecurringWindowView = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  kind,
  amount: Schema.String,
  facts: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  canMark: Schema.Boolean,
  takesTransaction: Schema.Boolean,
  canUnmark: Schema.Boolean,
  canStop: Schema.Boolean,
  marksWithoutTransaction: Schema.Boolean,
  candidates: Schema.Array(FeedRow),
});

export type RecurringWindowView = typeof RecurringWindowView.Type;

export const ChangeRecurringMonth = Schema.TaggedStruct("recurring-month", { offset: Schema.Int });

export const RecurringWindow = Schema.Literals(["detected", "payment", "mark", "stop"]);

export type RecurringWindow = typeof RecurringWindow.Type;

export const OpenedRecurring = Schema.Struct({ window: RecurringWindow, key: Schema.String });

export type OpenedRecurring = typeof OpenedRecurring.Type;

export const RecurringOutcome = Schema.Literals([
  "Confirmed",
  "Dismissed",
  "Paid",
  "Received",
  "Transferred",
  "Unmarked",
  "Stopped",
  "Created",
  "Edited",
]);

export type RecurringOutcome = typeof RecurringOutcome.Type;

export const SentRecurringEdit = Schema.Struct({
  key: Schema.String,
  edit: Schema.toCodecJson(RecurringEdit),
  outcome: RecurringOutcome,
  status: Schema.Literals(["Undoable", "Sending", "Failed", "FailureHidden", "Refused"]),
  refused: Schema.Boolean,
});

export type SentRecurringEdit = typeof SentRecurringEdit.Type;

export const RecurringDraft = Schema.Struct({
  name: Schema.String,
  kind,
  category: Schema.OptionFromNullOr(CategoryId),
  currency,
  amountMode,
  amount: Schema.String,
  frequency,
  monthDays: Schema.Array(MonthDay),
  day: RecurringDate,
  end: Schema.OptionFromNullOr(RecurringDate),
});

export type RecurringDraft = typeof RecurringDraft.Type;

export const RecurringFormWindow = Schema.Literals([
  "name",
  "kind",
  "category",
  "money",
  "frequency",
  "month-days",
  "day",
  "end",
  "scope",
]);

export type RecurringFormWindow = typeof RecurringFormWindow.Type;

export const RecurringForm = Schema.Struct({
  payment: Schema.OptionFromNullOr(Schema.String),
  opened: RecurringDraft,
  draft: RecurringDraft,
  window: Schema.OptionFromNullOr(RecurringFormWindow),
});

export type RecurringForm = typeof RecurringForm.Type;

export const RecurringFormView = Schema.Struct({
  canSave: Schema.Boolean,
  hasMarks: Schema.Boolean,
});

export type RecurringFormView = typeof RecurringFormView.Type;

export const RecurringEditing = Schema.Struct({
  picked: Schema.OptionFromNullOr(RecurringDate),
  form: Schema.OptionFromNullOr(RecurringForm),
  opened: Schema.OptionFromNullOr(OpenedRecurring),
  candidates: Transaction.pipe(Schema.toCodecJson, Schema.Array),
  readingCandidates: Schema.Literals(["Idle", "Loading", "Failed"]),
  sent: Schema.Array(SentRecurringEdit),
  confirmed: Schema.Struct({ outcome: RecurringOutcome, count: Schema.Int }),
});

export type RecurringEditing = typeof RecurringEditing.Type;

export const OpenRecurringWindow = Schema.TaggedStruct("recurring-window", {
  opened: Schema.OptionFromNullOr(OpenedRecurring),
});

export const AnswerDetected = Schema.TaggedStruct("answer-detected", {
  series: Schema.String,
  confirmed: Schema.Boolean,
});

export const MarkPayment = Schema.TaggedStruct("mark-payment", {
  key: Schema.String,
  transaction: Schema.OptionFromNullOr(TransactionId),
});

export const UnmarkPayment = Schema.TaggedStruct("unmark-payment", { key: Schema.String });

export const StopRecurring = Schema.TaggedStruct("stop-recurring", { key: Schema.String });

export const UndoRecurringEdit = Schema.TaggedStruct("undo-recurring", {});

export const RetryRecurringEdit = Schema.TaggedStruct("retry-recurring", {});

export const HideRecurringFailure = Schema.TaggedStruct("hide-recurring-failure", {});

export const PickRecurringDay = Schema.TaggedStruct("recurring-day", {
  day: Schema.OptionFromNullOr(RecurringDate),
});

export const OpenRecurringForm = Schema.TaggedStruct("recurring-form", {
  payment: Schema.OptionFromNullOr(Schema.String),
});

export const RecurringDraftChanges = RecurringDraft.mapFields(Struct.map(Schema.optionalKey));

export type RecurringDraftChanges = typeof RecurringDraftChanges.Type;

export const EditRecurring = Schema.TaggedStruct("recurring-draft", {
  changes: RecurringDraftChanges,
});

export const OpenRecurringFormWindow = Schema.TaggedStruct("recurring-form-window", {
  window: Schema.OptionFromNullOr(RecurringFormWindow),
});

export const RecurringScope = Schema.Literals(["once", "forward"]);

export type RecurringScope = typeof RecurringScope.Type;

export const SaveRecurring = Schema.TaggedStruct("save-recurring", {
  scope: Schema.OptionFromNullOr(RecurringScope),
});

export const CloseRecurringForm = Schema.TaggedStruct("close-recurring", {});

export const RecurringScreenCommand = Schema.Union([
  ChangeRecurringMonth,
  OpenRecurringWindow,
  AnswerDetected,
  MarkPayment,
  UnmarkPayment,
  StopRecurring,
  UndoRecurringEdit,
  RetryRecurringEdit,
  HideRecurringFailure,
  PickRecurringDay,
  OpenRecurringForm,
  EditRecurring,
  OpenRecurringFormWindow,
  SaveRecurring,
  CloseRecurringForm,
]);
