import { expect, it } from "@effect/vitest";
import { BigDecimal, Data, DateTime, Match, Option, Schema, type Types } from "effect";
import { CapturedInterpretationContext } from "~/interpretation-evidence/model.pure";
import { captureReviewDraft, interpretCapture, proposeReceiptCapture } from "./decisions.pure";
import {
  CaptureInterpretation,
  CaptureOccurrence,
  CaptureProposal,
  ReceiptReading,
  ReviewDraft,
} from "./model.pure";

const submittedAt = DateTime.makeUnsafe("2026-12-01T15:00:00Z");

const now = DateTime.makeUnsafe("2026-12-01T15:05:00Z");

const contextIn = (timeZone: string): CapturedInterpretationContext =>
  Schema.decodeSync(CapturedInterpretationContext)({
    serviceMarket: "CO",
    locale: "es-CO",
    timeZone,
  });

const bogota = contextIn("America/Bogota");

const Proposal = Data.taggedEnum<CaptureProposal>();

const Occurrence = Data.taggedEnum<CaptureOccurrence>();

type SingleMovement = Types.ExtractTag<CaptureProposal, "SingleMovement">;

const explicit = { currencyBasis: "explicit", dateBasis: "explicit", revision: "capture-v1" };

const movement = (fields: Partial<SingleMovement> = {}): SingleMovement =>
  Proposal.SingleMovement({
    amount: Option.some(BigDecimal.fromStringUnsafe("45000")),
    currency: Option.none(),
    direction: Option.some("outflow"),
    counterparty: Option.none(),
    occurrence: Option.none(),
    ...fields,
  });

const amountOf = (text: string): SingleMovement["amount"] =>
  Option.some(BigDecimal.fromStringUnsafe(text));

const localDate = (date: string, time?: string): SingleMovement["occurrence"] =>
  Option.some(Occurrence.LocalDate({ date, time: Option.fromUndefinedOr(time) }));

const instant = (text: string): SingleMovement["occurrence"] =>
  Option.some(Occurrence.Instant({ value: DateTime.makeUnsafe(text) }));

type Extracted = Types.ExtractTag<typeof CaptureInterpretation.Encoded, "Extracted">;

const interpret = (
  proposal: CaptureProposal,
  context = bogota
): Partial<Extracted> | Readonly<{ reason: string }> =>
  Match.valueTags(
    Schema.encodeSync(CaptureInterpretation)(
      interpretCapture({ proposal, context, submittedAt, now })
    ),
    {
      Extracted: ({ extraction, evidence }) => ({ extraction, evidence }),
      NeedsReview: ({ reason }) => ({ reason }),
    }
  );

const reading = (fields: Partial<ReceiptReading> = {}): ReceiptReading => ({
  outcome: "single",
  amount: "18500.50",
  currency: null,
  direction: "outflow",
  counterparty: null,
  date: null,
  time: null,
  category: null,
  ...fields,
});

const draftOf = (proposal: CaptureProposal): Option.Option<typeof ReviewDraft.Encoded> =>
  captureReviewDraft({ proposal, context: bogota, submittedAt }).pipe(
    Option.map(Schema.encodeSync(ReviewDraft))
  );

it("records a movement without Currency or date as COP at the instant it was submitted", () => {
  expect(interpret(movement())).toStrictEqual({
    extraction: {
      money: { amount: "45000", currency: "COP" },
      direction: "outflow",
      occurredAt: "2026-12-01T15:00:00.000Z",
    },
    evidence: { ...explicit, currencyBasis: "default", dateBasis: "submission-date-default" },
  });
});

it.each([
  ["America/Bogota", localDate("2026-09-01"), "2026-09-01T05:00:00.000Z"],
  ["America/Bogota", localDate("2026-09-01", "18:30:15"), "2026-09-01T23:30:15.000Z"],
  ["America/New_York", localDate("2026-09-01", "18:30:15"), "2026-09-01T22:30:15.000Z"],
  ["America/Bogota", instant("2026-09-01T12:00:00Z"), "2026-09-01T12:00:00.000Z"],
])("keeps the stated Currency and date in %s (case %#)", (timeZone, occurrence, occurredAt) => {
  const proposal = movement({
    amount: amountOf("12.34"),
    currency: Option.some("USD"),
    counterparty: Option.some("El Corral"),
    direction: Option.some("inflow"),
    occurrence,
  });

  expect(interpret(proposal, contextIn(timeZone))).toStrictEqual({
    extraction: {
      money: { amount: "12.34", currency: "USD" },
      counterparty: "El Corral",
      direction: "inflow",
      occurredAt,
    },
    evidence: explicit,
  });
});

it("names the Currency basis and the date basis of a capture each on its own", () => {
  const dated = interpret(movement({ occurrence: localDate("2026-09-01") }));
  const priced = interpret(movement({ currency: Option.some("USD") }));

  expect([dated, priced]).toMatchObject([
    { evidence: { currencyBasis: "default", dateBasis: "explicit" } },
    { evidence: { currencyBasis: "explicit", dateBasis: "submission-date-default" } },
  ]);
});

const impossibleDate = localDate("2026-02-30");

it.each<[string, CaptureProposal, string]>([
  ["several movements", Proposal.MultipleMovements(), "multiple-movements"],
  ["unparseable material", Proposal.Unparseable(), "unparseable-material"],
  ["no amount", movement({ amount: Option.none() }), "missing-required-fact"],
  ["no direction", movement({ direction: Option.none() }), "missing-required-fact"],
  ["zero", movement({ amount: amountOf("0") }), "canonical-validation-failed"],
  ["a negative amount", movement({ amount: amountOf("-1") }), "canonical-validation-failed"],
  ["a third COP decimal", movement({ amount: amountOf("1.234") }), "canonical-validation-failed"],
  ["Currency BTC", movement({ currency: Option.some("BTC") }), "canonical-validation-failed"],
  [
    "an unknown Currency on an impossible date",
    movement({ currency: Option.some("BTC"), occurrence: impossibleDate }),
    "canonical-validation-failed",
  ],
])("reviews %s with its own reason", (_case, proposal, reason) => {
  expect(interpret(proposal)).toStrictEqual({ reason });
});

it.each([
  ["a day that does not exist", "America/Bogota", impossibleDate],
  ["the last day of 1999", "America/Bogota", localDate("1999-12-31")],
  ["year zero", "America/Bogota", localDate("0000-01-01")],
  ["year zero in GMT", "GMT", localDate("0000-01-01")],
  ["an instant just after now", "America/Bogota", instant("2026-12-01T15:05:00.001Z")],
  ["a local time after now", "America/Bogota", localDate("2026-12-01", "10:05:01")],
  ["a skipped local time", "America/New_York", localDate("2026-03-08", "02:30:00")],
  ["a repeated local time", "America/New_York", localDate("2026-11-01", "01:30:00")],
])("reviews %s as an invalid occurrence", (_case, timeZone, occurrence) => {
  expect(interpret(movement({ occurrence }), contextIn(timeZone))).toStrictEqual({
    reason: "invalid-occurrence",
  });
});

it.each([
  ["the first day of 2000", localDate("2000-01-01"), "2000-01-01T05:00:00.000Z"],
  ["now itself", instant("2026-12-01T15:05:00Z"), "2026-12-01T15:05:00.000Z"],
])("accepts %s as an occurrence", (_case, occurrence, occurredAt) => {
  expect(interpret(movement({ occurrence }))).toMatchObject({ extraction: { occurredAt } });
});

const dates = {
  accepted: "2026-01-01 2026-09-09 2026-10-10 2026-12-29 2026-11-30 2026-12-31".split(" "),
  refused: [
    "2026-00-01 2026-13-01 2026-20-01 2026-9-01 202-09-01 x026-09-01 2026-09-00 2026-09-32",
    "2026-09-40 2026-09-1 2026-09-3x 2026/09/01 x2026-09-01 2026-09-01x",
  ].flatMap((line) => line.split(" ")),
};

const minutes = {
  accepted: "00:00 09:09 19:59 20:00 23:59".split(" "),
  refused: "24:00 30:00 9:00 x9:00 2x:00 23:60 23:5 23:5x x23:59 23:59x".split(" "),
};

const seconds = {
  accepted: "00:00:00 19:59:09 20:00:10 23:59:59".split(" "),
  refused: [
    "24:00:00 9:00:00 x9:00:00 2x:00:00 23:60:00 23:5:00 23:5x:00 x23:59:59",
    "23:59 23:59:60 23:59:5 23:59:5x 23:59:x9 23:59:59x",
  ].flatMap((line) => line.split(" ")),
};

const currencies = {
  accepted: ["COP", "BTC"],
  refused: "CO COPA cop C0P xCOP COPx".split(" "),
};

const amounts = {
  accepted: ["0", "9".repeat(15), "1.5", "1.2345"],
  refused: ["", "9".repeat(16), ..."1. .5 1.23456 1.x 1,5 x1 1x -1".split(" ")],
};

const EncodedProposal = Data.taggedEnum<typeof CaptureProposal.Encoded>();

const EncodedOccurrence = Data.taggedEnum<typeof CaptureOccurrence.Encoded>();

const accepts = (schema: Schema.Decoder<unknown>, value: unknown): boolean =>
  Option.isSome(Schema.decodeUnknownOption(schema)(value));

const acceptsProposalOf = (currency: string): boolean =>
  accepts(CaptureProposal, EncodedProposal.SingleMovement({ currency }));

const acceptsDate = (date: string): boolean =>
  accepts(CaptureOccurrence, EncodedOccurrence.LocalDate({ date }));

const acceptsTime = (time: string): boolean =>
  accepts(CaptureOccurrence, EncodedOccurrence.LocalDate({ date: "2026-09-01", time }));

const acceptsReceiptWith =
  (field: keyof ReceiptReading) =>
  (value: string): boolean =>
    accepts(ReceiptReading, { ...reading(), [field]: value });

it.each([
  ["the Currency of a proposal", currencies, acceptsProposalOf],
  ["the date of a proposal", dates, acceptsDate],
  ["the time of a proposal", seconds, acceptsTime],
  ["the Currency of a receipt", currencies, acceptsReceiptWith("currency")],
  ["the date of a receipt", dates, acceptsReceiptWith("date")],
  ["the time of a receipt", minutes, acceptsReceiptWith("time")],
  ["the amount of a receipt", amounts, acceptsReceiptWith("amount")],
] as const)("reads %s only in its exact form", (_case, { accepted, refused }, isAccepted) => {
  expect(accepted.filter((value) => !isAccepted(value))).toStrictEqual([]);
  expect(refused.filter(isAccepted)).toStrictEqual([]);
});

it("records a read receipt with its own Currency, trimmed Counterparty and local date and time", () => {
  const proposal = proposeReceiptCapture(
    reading({ currency: "USD", counterparty: "  El Corral ", date: "2026-09-01", time: "18:30" })
  );

  expect(interpret(proposal)).toStrictEqual({
    extraction: {
      money: { amount: "18500.5", currency: "USD" },
      counterparty: "El Corral",
      direction: "outflow",
      occurredAt: "2026-09-01T23:30:00.000Z",
    },
    evidence: explicit,
  });
});

it("records a receipt without Currency and date as COP on the day it was sent", () => {
  expect(interpret(proposeReceiptCapture(reading({ amount: "45.5" })))).toStrictEqual({
    extraction: {
      money: { amount: "45.5", currency: "COP" },
      direction: "outflow",
      occurredAt: "2026-12-01T15:00:00.000Z",
    },
    evidence: { ...explicit, currencyBasis: "default", dateBasis: "submission-date-default" },
  });
});

it.each([
  ["45.000", "missing-required-fact"],
  ["12.500", "missing-required-fact"],
  ["1.2345", "canonical-validation-failed"],
])("reviews the receipt amount %s as %s", (amount, reason) => {
  expect(interpret(proposeReceiptCapture(reading({ amount })))).toStrictEqual({ reason });
});

it("drafts an uncertain receipt from what was read and leaves the rest empty", () => {
  const uncertain = proposeReceiptCapture(
    reading({ currency: "USD", counterparty: "El Corral", direction: null, date: "2026-02-30" })
  );

  expect(draftOf(uncertain)).toStrictEqual(
    Option.some({
      amount: "18500.5",
      currency: "USD",
      counterparty: "El Corral",
      occurredAt: "",
      userProvidedFields: [],
    })
  );
  expect(draftOf(proposeReceiptCapture(reading({ amount: null })))).toStrictEqual(
    Option.some({
      amount: "",
      currency: "COP",
      direction: "outflow",
      counterparty: "",
      occurredAt: "2026-12-01T15:00:00.000Z",
      userProvidedFields: [],
    })
  );
});

it("leaves a drafted amount empty when it is longer than the field", () => {
  expect(
    ["9".repeat(120), "9".repeat(121)].map((amount) =>
      draftOf(movement({ amount: amountOf(amount) })).pipe(Option.map((draft) => draft.amount))
    )
  ).toStrictEqual([Option.some("9".repeat(120)), Option.some("")]);
});

it.each([
  ["multiple", Proposal.MultipleMovements()],
  ["unreadable", Proposal.Unparseable()],
] as const)("gives no draft for a receipt read as %s", (outcome, expected) => {
  const proposal = proposeReceiptCapture(reading({ outcome }));

  expect(proposal).toStrictEqual(expected);
  expect(draftOf(proposal)).toStrictEqual(Option.none());
});
