import { Array as Arr, Clock, DateTime, Effect, Option, Schema } from "effect";
import { ReceiptReading } from "./model.pure";

export const fixtureReceipts = ["read", "incomplete", "several", "unreadable"] as const;

export type FixtureReceipt = (typeof fixtureReceipts)[number];

export const fixtureReceiptUrl = "https://receipt.fixture.invalid/next";

const nothingRead: ReceiptReading = {
  outcome: "unreadable",
  amount: null,
  currency: null,
  direction: null,
  counterparty: null,
  date: null,
  time: null,
  category: null,
};

const readingOf = (receipt: FixtureReceipt, date: string): ReceiptReading => {
  const read: ReceiptReading = {
    outcome: "single",
    amount: "92000",
    currency: "COP",
    direction: "outflow",
    counterparty: "Crepes & Waffles",
    date,
    time: null,
    category: null,
  };

  return {
    read,
    incomplete: { ...read, amount: null },
    several: { ...nothingRead, outcome: "multiple" as const },
    unreadable: nothingRead,
  }[receipt];
};

export const FixtureReceiptEntries = Schema.Literals(fixtureReceipts).pipe(
  Schema.Array,
  Schema.fromJsonString
);

const Reply = Schema.fromJsonString(ReceiptReading);

export const receiptModelReply = Effect.fnUntraced(function* (
  entries: typeof FixtureReceiptEntries.Type
) {
  const receipt = Option.getOrElse(Arr.last(entries), () => "read" as const);

  const today = DateTime.makeZonedUnsafe(yield* Clock.currentTimeMillis, {
    timeZone: "America/Bogota",
  });

  const content = yield* Schema.encodeEffect(Reply)(
    readingOf(receipt, DateTime.formatIsoDate(today))
  );

  return Response.json({
    choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  });
});
