import {
  CategoryId,
  HostedAgentSessionId,
  HostedCard,
  HostedConversations,
  RecurringMonth,
  ReviewOutcome,
  TransactionId,
  TranscriptTurnId,
} from "@fidy/server/client";
import { Schema } from "effect";
import { Figure } from "@/features/budgets/contract";

export const ConversationSummary = Schema.Struct({
  ...HostedConversations.fields.conversations.value.fields,
  answer: Schema.OptionFromNullOr(Schema.String),
  review: Schema.OptionFromNullOr(ReviewOutcome),
});

export type ConversationSummary = typeof ConversationSummary.Type;

export const ConversationRow = Schema.Struct({
  id: HostedAgentSessionId,
  title: Schema.String,
  tone: Schema.Literals(["Quiet", "Error", "Warning"]),
  detail: Schema.OptionFromNullOr(Schema.String),
});

export type ConversationRow = typeof ConversationRow.Type;

export const ChatTurn = Schema.Struct({
  key: Schema.String,
  id: Schema.OptionFromNullOr(TranscriptTurnId),
  text: Schema.OptionFromNullOr(Schema.String),
  answer: Schema.OptionFromNullOr(Schema.String),
  cards: HostedCard.pipe(Schema.toCodecJson, Schema.Array),
  status: Schema.Literals(["Waiting", "Answered", "Failed", "Unsure", "Overdue"]),
  at: Schema.Int,
});

export type ChatTurn = typeof ChatTurn.Type;

export const ShownTurn = Schema.Struct({
  ...ChatTurn.fields,
  change: Schema.OptionFromNullOr(
    Schema.Literals(["Pending", "Confirming", "Confirmed", "Dropped"])
  ),
});

export type ShownTurn = typeof ShownTurn.Type;

export const OpenedConversation = Schema.Struct({
  id: HostedAgentSessionId,
  title: Schema.String,
  loading: Schema.Literals(["Loading", "Ready", "Failed"]),
  turns: Schema.Array(ShownTurn),
  earlier: Schema.Boolean,
  earlierFailed: Schema.Boolean,
});

export type OpenedConversation = typeof OpenedConversation.Type;

export const AssistantState = Schema.Struct({
  loading: Schema.Literals(["Idle", "Loading", "Ready", "Failed"]),
  conversations: Schema.Array(ConversationSummary),
  refreshFailed: Schema.Boolean,
  more: Schema.Boolean,
  moreFailed: Schema.Boolean,
  listsAll: Schema.Boolean,
  open: Schema.OptionFromNullOr(OpenedConversation),
  draft: Schema.String,
  limited: Schema.OptionFromNullOr(Schema.Literals(["Message", "Change"])),
  toForget: Schema.OptionFromNullOr(HostedAgentSessionId),
  notForgotten: Schema.Array(HostedAgentSessionId),
  addressCopies: Schema.Int,
  addressNotCopied: Schema.Boolean,
});

export type AssistantState = typeof AssistantState.Type;

export const SpendingLink = Schema.TaggedStruct("spending", { month: RecurringMonth });

export const BudgetsLink = Schema.TaggedStruct("budgets", { month: RecurringMonth });

export const RecurringLink = Schema.TaggedStruct("recurring", { month: RecurringMonth });

export const TransactionLink = Schema.TaggedStruct("transaction", { id: TransactionId });

export const CardLink = Schema.Union([SpendingLink, BudgetsLink, RecurringLink, TransactionLink]);

export type CardLink = typeof CardLink.Type;

export const CardLine = Schema.Struct({
  category: Schema.OptionFromNullOr(CategoryId),
  name: Schema.String,
  amount: Schema.OptionFromNullOr(Schema.String),
  detail: Schema.OptionFromNullOr(Schema.String),
  figure: Schema.OptionFromNullOr(Figure),
});

export type CardLine = typeof CardLine.Type;

export const FactsCard = Schema.Struct({
  heading: Schema.OptionFromNullOr(Schema.Struct({ label: Schema.String, amount: Schema.String })),
  lines: Schema.Array(CardLine),
  open: Schema.OptionFromNullOr(Schema.Struct({ label: Schema.String, link: CardLink })),
});

export type FactsCard = typeof FactsCard.Type;

export const answerLinkPattern =
  /([a-z0-9]{24,64}@fidymail\.com|https:\/\/app\.fidyapp\.com\/connections\/continue\?attempt=[\w-]+)/u;

export const AnswerLink = Schema.String.check(
  Schema.isPattern(new RegExp(`^${answerLinkPattern.source}$`, "u"))
);

export const isPage = (link: string): boolean => link.startsWith("https:");

export const ReviewRow = Schema.Struct({
  label: Schema.String,
  before: Schema.OptionFromNullOr(Schema.String),
  after: Schema.OptionFromNullOr(Schema.String),
});

export type ReviewRow = typeof ReviewRow.Type;

export const ReviewView = Schema.Struct({
  rows: Schema.Array(ReviewRow),
  accept: Schema.String,
  destructive: Schema.Boolean,
  done: Schema.String,
});

export type ReviewView = typeof ReviewView.Type;

export const TurnView = Schema.Struct({
  key: ChatTurn.fields.key,
  text: ChatTurn.fields.text,
  earlier: ChatTurn.fields.answer,
  answer: ChatTurn.fields.answer,
  links: Schema.Array(AnswerLink),
  status: ChatTurn.fields.status,
  change: ShownTurn.fields.change,
  cards: Schema.Array(FactsCard),
  review: Schema.OptionFromNullOr(ReviewView),
});

export type TurnView = typeof TurnView.Type;

export const AssistantView = Schema.Struct({
  turns: Schema.Array(TurnView),
  recent: Schema.Array(ConversationRow),
  days: Schema.Array(
    Schema.Struct({ label: Schema.String, conversations: Schema.Array(ConversationRow) })
  ),
  canSend: Schema.Boolean,
  canRetry: Schema.Boolean,
  nextMonth: Schema.String,
  hasMoreThanRecent: Schema.Boolean,
});

export type AssistantView = typeof AssistantView.Type;

export const DraftMessage = Schema.TaggedStruct("message-draft", { text: Schema.String });

export const SendMessage = Schema.TaggedStruct("send-message", {});

export const RetryMessage = Schema.TaggedStruct("retry-message", {});

export const AnswerChange = Schema.TaggedStruct("answer-change", { accepted: Schema.Boolean });

export const OpenConversation = Schema.TaggedStruct("conversation", {
  id: Schema.OptionFromNullOr(HostedAgentSessionId),
});

export const ListConversations = Schema.TaggedStruct("conversations", { all: Schema.Boolean });

export const AskToForget = Schema.TaggedStruct("ask-forget-conversation", {
  id: Schema.OptionFromNullOr(HostedAgentSessionId),
});

export const ForgetConversation = Schema.TaggedStruct("forget-conversation", {});

export const RetryForget = Schema.TaggedStruct("retry-forget-conversation", {});

export const HideForgetFailure = Schema.TaggedStruct("hide-forget-failure", {});

export const OpenCard = Schema.TaggedStruct("open-card", { link: CardLink });

export const FollowLink = Schema.TaggedStruct("follow-link", { link: AnswerLink });

export const HideCopyFailure = Schema.TaggedStruct("hide-copy-failure", {});

export const AssistantCommand = Schema.Union([
  DraftMessage,
  SendMessage,
  RetryMessage,
  AnswerChange,
  OpenConversation,
  ListConversations,
  AskToForget,
  ForgetConversation,
  RetryForget,
  HideForgetFailure,
  OpenCard,
  FollowLink,
  HideCopyFailure,
]);
