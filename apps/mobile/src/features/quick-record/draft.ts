import {
  CategoryId,
  Direction,
  maximumCounterpartyLength,
  maximumTransactionNotesLength,
} from "@fidy/server/client";
import { DateTime, Option, Schema, Struct } from "effect";

const TypedAmount = Schema.String.check(
  Schema.isPattern(/^(?:\d{0,12}|\d{1,3}(?:\.\d{3})+)(?:,\d{0,4})?$/u)
);

export const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u)).check(
  Schema.makeFilter((day) =>
    Option.exists(DateTime.make(day), (date) => DateTime.formatIsoDateUtc(date) === day)
      ? undefined
      : "Expected a calendar day"
  )
);

export type Day = typeof Day.Type;

export const Draft = Schema.Struct({
  direction: Direction,
  amount: TypedAmount,
  day: Schema.OptionFromNullOr(Day),
  category: Schema.OptionFromNullOr(CategoryId),
  counterparty: Schema.String.check(Schema.isMaxLength(maximumCounterpartyLength)),
  notes: Schema.String.check(Schema.isMaxLength(maximumTransactionNotesLength)),
});

export type Draft = typeof Draft.Type;

export const emptyDraft: Draft = {
  direction: "outflow",
  amount: "",
  day: Option.none(),
  category: Option.none(),
  counterparty: "",
  notes: "",
};

export const Detail = Schema.Literals(["day", "category", "counterparty", "notes"]);

export type Detail = typeof Detail.Type;

export const DraftChanges = Draft.mapFields(Struct.map(Schema.optionalKey));

export type DraftChanges = typeof DraftChanges.Type;

export const nonBlankText = (text: string): Option.Option<string> =>
  Option.liftPredicate(text.trim(), (trimmed) => trimmed !== "");
