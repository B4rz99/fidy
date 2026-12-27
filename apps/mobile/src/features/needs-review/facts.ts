import {
  type CanonicalInput,
  type CanonicalSuccess,
  type Currency,
  ReviewCommand,
} from "@fidy/server/client";
import { DateTime, Option, Schema } from "effect";
import {
  Day,
  Draft,
  amountText,
  dayAt,
  draftMoney,
  groupAmount,
  nonBlankText,
  startOfDay,
} from "@/features/quick-record/contract";
import {
  type FactChanges,
  type OpenedReview,
  OriginalMissing,
  OriginalText,
  OriginalUnread,
  RequiredFact,
  type ReviewFacts,
  type SentReview,
} from "./contract";

export type ReviewDetail = CanonicalSuccess<"ingestion.getReviewItem">["data"];

type Material = CanonicalSuccess<"ingestion.getReviewMaterial">["data"];

const mostPreciseCurrency: Currency = "UYW";

export const currencyWhileTyping = ({ currency }: Pick<ReviewFacts, "currency">): Currency =>
  Option.getOrElse(currency, () => mostPreciseCurrency);

const decodeAmount = Schema.decodeUnknownOption(Draft.fields.amount);

const decodeCounterparty = Schema.decodeUnknownOption(Draft.fields.counterparty);

const isDay = Schema.is(Day);

const noFacts: ReviewFacts = {
  amount: "",
  currency: Option.none(),
  direction: Option.none(),
  day: Option.none(),
  category: Option.none(),
  counterparty: "",
};

type Occurrence = Pick<OpenedReview, "occurredAt"> & Pick<ReviewFacts, "day">;

type Moment = Readonly<{ timeZone: string; now: DateTime.Utc }>;

const untilToday = (day: ReviewFacts["day"], { timeZone, now }: Moment): ReviewFacts["day"] =>
  Option.filter(day, (chosen) => chosen <= dayAt({ instant: now, timeZone }));

const occurrenceOf = (written: string, { timeZone, now }: Moment): Occurrence => {
  if (isDay(written)) {
    return { occurredAt: Option.none(), day: untilToday(Option.some(written), { timeZone, now }) };
  }

  const occurredAt = DateTime.make(written).pipe(
    Option.map(DateTime.toUtc),
    Option.filter(DateTime.isLessThanOrEqualTo(now))
  );

  return { occurredAt, day: Option.map(occurredAt, (instant) => dayAt({ instant, timeZone })) };
};

const understood = (
  { draft, suggestions, item: { timeZone } }: ReviewDetail,
  now: DateTime.Utc
): Pick<OpenedReview, "occurredAt" | "initial"> => {
  const known = Option.orElse(draft, () => suggestions);

  if (Option.isNone(known)) return { occurredAt: Option.none(), initial: noFacts };

  const { amount, currency, direction, counterparty, categoryId, ...written } = known.value;
  const { occurredAt, day } = occurrenceOf(written.occurredAt, { timeZone, now });

  const typed = Option.getOrElse(
    decodeAmount(Option.isSome(draft) ? amount.trim() : amountText(amount)),
    () => ""
  );

  return {
    occurredAt,
    initial: {
      amount: amountText(typed.replaceAll(".", "").replace(",", ".")),
      currency,
      direction,
      day,
      category: Option.filter(categoryId, () => written.userProvidedFields.includes("categoryId")),
      counterparty: Option.getOrElse(decodeCounterparty(counterparty), () => ""),
    },
  };
};

const originalOf = (material: Material): OpenedReview["original"] =>
  material.available
    ? OriginalText.make({ text: material.text.trim(), truncated: material.truncated })
    : OriginalMissing.make({});

export const openedReview = ({
  detail,
  material,
  now,
}: Readonly<{
  detail: ReviewDetail;
  material: Option.Option<Material>;
  now: DateTime.Utc;
}>): OpenedReview => {
  const { id, source, expiresAt, timeZone } = detail.item;
  const { occurredAt, initial } = understood(detail, now);

  return {
    id,
    source,
    expiresAt,
    timeZone,
    revision: detail.revision,
    original: Option.match(material, {
      onNone: () => OriginalUnread.make({}),
      onSome: originalOf,
    }),
    occurredAt,
    initial,
    facts: initial,
    attempted: [],
  };
};

export const withChanges = ({
  review: { facts, timeZone },
  changes,
  now,
}: Readonly<{
  review: Pick<OpenedReview, "facts" | "timeZone">;
  changes: FactChanges;
  now: DateTime.Utc;
}>): ReviewFacts => {
  const next = { ...facts, ...changes };

  return {
    ...next,
    day: untilToday(next.day, { timeZone, now }),
    amount:
      changes.amount === undefined
        ? next.amount
        : groupAmount({ amount: next.amount, currency: currencyWhileTyping(next) }),
  };
};

export const missingFacts = (facts: ReviewFacts): ReadonlyArray<RequiredFact> => {
  const known: Readonly<Record<RequiredFact, boolean>> = {
    amount: Option.isSome(
      draftMoney({ amount: facts.amount, currency: currencyWhileTyping(facts) })
    ),
    currency: Option.isSome(facts.currency),
    direction: Option.isSome(facts.direction),
    day: Option.isSome(facts.day),
  };

  return RequiredFact.literals.filter((fact) => !known[fact]);
};

export const canSend = ({ action, review }: Pick<SentReview, "action" | "review">): boolean =>
  action === "Skip" || missingFacts(review.facts).length === 0;

const commands = ReviewCommand.pipe(Schema.toTaggedUnion("_tag")).cases;

type ReviewPayload = CanonicalInput<"ingestion.applyReviewEdit">["payload"];

const confirmation = (
  { id, facts, initial, occurredAt, timeZone }: OpenedReview,
  revision: number
): Option.Option<ReviewPayload> =>
  Option.all({
    money: Option.flatMap(facts.currency, (currency) =>
      draftMoney({ amount: facts.amount, currency })
    ),
    direction: facts.direction,
    day: facts.day,
  }).pipe(
    Option.map(({ money, direction, day }) =>
      commands.Create.make({
        id,
        revision,
        categoryId: facts.category,
        extraction: {
          money,
          direction,
          counterparty: nonBlankText(facts.counterparty),
          occurredAt: occurredAt.pipe(
            Option.filter(() => Option.contains(initial.day, day)),
            Option.getOrElse(() => DateTime.toUtc(startOfDay({ day, timeZone })))
          ),
        },
      })
    )
  );

export const payloadOf = ({
  sent: { action, review },
  revision,
}: Readonly<{
  sent: Pick<SentReview, "action" | "review">;
  revision: number;
}>): Option.Option<ReviewPayload> =>
  action === "Confirm"
    ? confirmation(review, revision)
    : Option.some(commands.Skip.make({ items: [{ id: review.id, revision }] }));
