import { Category, Transaction, TransactionId } from "@fidy/server/client";
import { Schema } from "effect";
import { FilterChanges, HistoryFilters, HistoryPanel } from "./filters";

export {
  FilterChanges,
  HistoryFilters,
  HistoryPanel,
  historyFiltersAtom,
  noFilters,
} from "./filters";

export {
  Corrections,
  type Replacement,
  noCorrections,
  sentCorrectionsAtom,
  withCorrections,
  withReplacement,
} from "./correction";

export { FeedRow, feedDays, presentFeedRows, signedAmount, uncategorized } from "./rows";

export const HistorySignedOut = Schema.TaggedStruct("SignedOut", {});

export const HistoryLoading = Schema.TaggedStruct("Loading", { filters: HistoryFilters });

export const HistoryReady = Schema.TaggedStruct("Ready", {
  filters: HistoryFilters,
  transactions: Transaction.pipe(Schema.toCodecJson, Schema.Array),
  categories: Schema.Array(Category),
  cursor: Schema.OptionFromNullOr(Schema.String),
  reloading: Schema.Boolean,
  refreshFailed: Schema.Boolean,
});

export const HistoryFailed = Schema.TaggedStruct("Failed", { filters: HistoryFilters });

export const HistoryState = Schema.Union([
  HistorySignedOut,
  HistoryLoading,
  HistoryReady,
  HistoryFailed,
]);

export type HistoryState = typeof HistoryState.Type;

export const ChangeFilters = Schema.TaggedStruct("filter", { changes: FilterChanges });

export const ClearFilters = Schema.TaggedStruct("clear-filters", {});

export const OpenHistoryPanel = Schema.TaggedStruct("panel", {
  panel: Schema.OptionFromNullOr(HistoryPanel),
});

export const OpenCorrection = Schema.TaggedStruct("correct", { id: TransactionId });

export const SaveCorrection = Schema.TaggedStruct("save", {});

export const LeaveCorrection = Schema.TaggedStruct("back", {});

export const AskDeletion = Schema.TaggedStruct("delete", {});

export const AnswerQuestion = Schema.TaggedStruct("answer", { accepted: Schema.Boolean });

export const RetryCorrection = Schema.TaggedStruct("retry-correction", {});

export const HideCorrectionFailure = Schema.TaggedStruct("hide-correction-failure", {
  key: Schema.String,
});

export const TransactionsCommand = Schema.Union([
  ChangeFilters,
  ClearFilters,
  OpenHistoryPanel,
  OpenCorrection,
  SaveCorrection,
  LeaveCorrection,
  AskDeletion,
  AnswerQuestion,
  RetryCorrection,
  HideCorrectionFailure,
]);
