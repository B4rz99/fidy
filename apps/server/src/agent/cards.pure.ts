import { Schema } from "effect";
import { CategoryId } from "~/categories/model.pure";
import { Money } from "~/kernel/money.pure";
import {
  RecurringDate,
  RecurringFrequency,
  RecurringMonth,
  RecurringPlanId,
} from "~/recurring-plans/model.pure";
import { Transaction } from "~/transactions/model.pure";

export const maximumCardRows = 5;

const SpendingCard = Schema.Struct({
  kind: Schema.Literal("spending"),
  month: RecurringMonth,
  total: Money,
  rows: Schema.Array(Schema.Struct({ categoryId: CategoryId, spent: Money })).check(
    Schema.isMaxLength(maximumCardRows)
  ),
});

const BudgetsCard = Schema.Struct({
  kind: Schema.Literal("budgets"),
  month: RecurringMonth,
  rows: Schema.Array(Schema.Struct({ categoryId: CategoryId, cap: Money, spent: Money })).check(
    Schema.isMaxLength(maximumCardRows)
  ),
});

const RecurringCard = Schema.Struct({
  kind: Schema.Literal("recurring"),
  month: RecurringMonth,
  total: Money,
  rows: Schema.Array(
    Schema.Struct({
      planId: RecurringPlanId,
      date: RecurringDate,
      name: Schema.String,
      categoryId: Schema.OptionFromOptionalKey(Schema.String),
      remaining: Schema.OptionFromOptionalKey(Money),
      approximate: Schema.Boolean,
    })
  ).check(Schema.isMaxLength(maximumCardRows)),
});

const TransactionCard = Schema.Struct({
  kind: Schema.Literal("transaction"),
  transaction: Transaction,
});

const TextFact = Schema.Struct({
  fact: Schema.Literals([
    "name",
    "counterparty",
    "category",
    "date",
    "month",
    "group",
    "notes",
    "since",
    "occurrence",
  ]),
  before: Schema.OptionFromOptionalKey(Schema.String),
  after: Schema.OptionFromOptionalKey(Schema.String),
});

const MoneyFact = Schema.Struct({
  fact: Schema.Literal("money"),
  before: Schema.OptionFromOptionalKey(Money),
  after: Schema.OptionFromOptionalKey(Money),
  approximate: Schema.Boolean,
});

const FrequencyFact = Schema.Struct({
  fact: Schema.Literal("frequency"),
  before: Schema.OptionFromOptionalKey(RecurringFrequency),
  after: Schema.OptionFromOptionalKey(RecurringFrequency),
});

export const ReviewFact = Schema.Union([TextFact, MoneyFact, FrequencyFact]).annotate({
  identifier: "ReviewFact",
  description:
    "One fact of a reviewed change. Only after: it stays or is new. Both: it changes. Only before: it is removed.",
});

export type ReviewFact = typeof ReviewFact.Type;

const ReviewCard = Schema.Struct({
  kind: Schema.Literal("review"),
  change: Schema.Literals([
    "correct-transaction",
    "delete-transaction",
    "change-budget",
    "delete-budget",
    "create-recurring",
    "change-recurring",
    "mark-payment",
    "stop-recurring",
    "other",
    "other-deletion",
  ]),
  facts: Schema.Array(ReviewFact),
}).annotate({
  description: "A change waiting for the User. The answer's text states it when it has no facts.",
});

export type ReviewCard = typeof ReviewCard.Type;

const EarlierCard = Schema.Struct({
  kind: Schema.Literal("earlier"),
  text: Schema.String,
}).annotate({
  description: "What the same message already changed before asking to confirm a change.",
});

const ConfirmedCard = Schema.Struct({ kind: Schema.Literal("confirmed") });

export const HostedCard = Schema.Union([
  SpendingCard,
  BudgetsCard,
  RecurringCard,
  TransactionCard,
  ReviewCard,
  EarlierCard,
  ConfirmedCard,
]).annotate({ identifier: "HostedCard" });

export type HostedCard = typeof HostedCard.Type;

export const ReviewOutcome = Schema.Struct({
  change: ReviewCard.fields.change,
  confirmed: Schema.Boolean,
  earlier: Schema.OptionFromOptionalKey(Schema.String),
}).annotate({
  description:
    "The change a conversation ends on, whether the User confirmed it, and what the same message changed before asking.",
});

export type ReviewOutcome = typeof ReviewOutcome.Type;

export const StoredCards = HostedCard.pipe(Schema.Array, Schema.toCodecJson, Schema.fromJsonString);
