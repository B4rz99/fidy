import { expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { HostedCard, StoredCards } from "./cards.pure";

it("keeps a review, what was already done and a confirmation through the stored cards", () => {
  const money = { amount: "9000", currency: "COP" };

  const cards = [
    {
      kind: "review",
      change: "change-recurring",
      facts: [
        { fact: "name", before: "Arriendo", after: "Casa" },
        { fact: "money", after: money, approximate: true },
        { fact: "frequency", before: "monthly" },
      ],
    },
    { kind: "earlier", text: "Registré el almuerzo." },
    { kind: "confirmed" },
  ];

  const stored = Schema.decodeSync(StoredCards)(JSON.stringify(cards));

  expect(JSON.parse(Schema.encodeSync(StoredCards)(stored))).toStrictEqual(cards);
});

it("refuses a card or a reviewed fact of an unknown kind", () => {
  const review = { kind: "review", change: "other", facts: [] };
  const unknownFact = { fact: "color", before: Option.none(), after: Option.none() };

  expect(
    [
      review,
      { ...review, change: "rename-user" },
      { ...review, facts: [unknownFact] },
      { kind: "chart" },
    ].map((card) => Schema.is(HostedCard)(card))
  ).toStrictEqual([true, false, false, false]);
});
