import { Currency, Direction, NeedsReviewItemId } from "@fidy/server/client";
import { Schema, Struct } from "effect";
import { Draft } from "@/features/quick-record/contract";

export const ReviewFacts = Schema.Struct({
  amount: Draft.fields.amount,
  currency: Schema.OptionFromNullOr(Currency),
  direction: Schema.OptionFromNullOr(Direction),
  day: Draft.fields.day,
  category: Draft.fields.category,
  counterparty: Draft.fields.counterparty,
});

export type ReviewFacts = typeof ReviewFacts.Type;

export const FactChanges = ReviewFacts.mapFields(Struct.map(Schema.optionalKey));

export type FactChanges = typeof FactChanges.Type;

export const RequiredFact = Schema.Literals(["amount", "currency", "direction", "day"]);

export type RequiredFact = typeof RequiredFact.Type;

export const ReviewFact = Schema.Literals([...RequiredFact.literals, "category", "counterparty"]);

export type ReviewFact = typeof ReviewFact.Type;

const PendingItem = Schema.Struct({
  id: NeedsReviewItemId,
  source: Schema.Literals(["statement", "email", "media"]),
  expiresAt: Schema.DateTimeUtcFromString,
});

export type PendingItem = typeof PendingItem.Type;

export const OriginalText = Schema.TaggedStruct("Text", {
  text: Schema.String,
  truncated: Schema.Boolean,
});

export const OriginalMissing = Schema.TaggedStruct("Missing", {});

export const OriginalUnread = Schema.TaggedStruct("Unread", {});

export const OpenedReview = Schema.Struct({
  ...PendingItem.fields,
  revision: Schema.Int,
  timeZone: Schema.String,
  occurredAt: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  original: Schema.Union([OriginalText, OriginalMissing, OriginalUnread]),
  initial: ReviewFacts,
  facts: ReviewFacts,
  attempted: Schema.Array(ReviewFacts),
});

export type OpenedReview = typeof OpenedReview.Type;

export const SentReview = Schema.Struct({
  review: OpenedReview,
  action: Schema.Literals(["Confirm", "Skip"]),
  status: Schema.Literals(["Undoable", "Sending", "Failed", "FailureHidden", "Gone"]),
});

export type SentReview = typeof SentReview.Type;

export const NeedsReviewState = Schema.Struct({
  loading: Schema.Literals(["Idle", "Loading", "Ready", "Failed"]),
  opening: Schema.Literals(["Idle", "Loading", "Failed"]),
  pendingCount: Schema.Int,
  done: Schema.Int,
  open: Schema.OptionFromNullOr(
    Schema.Struct({ ...OpenedReview.fields, missing: Schema.Array(RequiredFact) })
  ),
  openedFact: Schema.OptionFromNullOr(ReviewFact),
  currencySearch: Schema.String,
  sent: Schema.Array(SentReview),
  confirmations: Schema.Int,
  latestAction: Schema.OptionFromNullOr(SentReview.fields.action),
});

export type NeedsReviewState = typeof NeedsReviewState.Type;

export const EditReview = Schema.TaggedStruct("review", { changes: FactChanges });

export const OpenReviewFact = Schema.TaggedStruct("review-fact", {
  fact: Schema.OptionFromNullOr(ReviewFact),
});

export const SearchCurrency = Schema.TaggedStruct("search-currency", { text: Schema.String });

export const ConfirmReview = Schema.TaggedStruct("confirm", {});

export const SkipReview = Schema.TaggedStruct("skip", {});

export const UndoSkip = Schema.TaggedStruct("undo-skip", {});

export const LeaveReviews = Schema.TaggedStruct("leave-reviews", {});

export const RetryReview = Schema.TaggedStruct("retry-review", {});

export const HideReviewFailure = Schema.TaggedStruct("hide-review-failure", {
  id: NeedsReviewItemId,
});

export const NeedsReviewCommand = Schema.Union([
  EditReview,
  OpenReviewFact,
  SearchCurrency,
  ConfirmReview,
  SkipReview,
  UndoSkip,
  LeaveReviews,
  RetryReview,
  HideReviewFailure,
]);
