import { expect, it } from "@effect/vitest";
import { BigDecimal, DateTime, Option, Result, Schema } from "effect";
import { IanaTimeZone } from "~/kernel/context.pure";
import { type Currency, Money, encodeMoneyAmount } from "~/kernel/money.pure";
import { Counterparty, TransactionId } from "~/transactions/model.pure";
import {
  comparableMoney,
  decideAnnouncement,
  detectMonthlySeries,
  normalizeCounterparty,
} from "./decisions.pure";
import { type RecurringFact, RecurringProposal, RecurringSeriesPage } from "./model.pure";

const transactionId = (id: number): TransactionId =>
  TransactionId.make(`00000000-0000-4000-8000-${String(id).padStart(12, "0")}`);

type ChargeOptions = Partial<
  Readonly<{
    at: string;
    backfill: boolean;
    counterparty: Option.Option<string>;
    currency: Currency;
  }>
>;

const netflix = Option.some("Netflix");

const spotify = Option.some("Spotify");

type Charge = readonly [id: number, date: string, amount: string, options?: ChargeOptions];

const charge = ([id, date, amount, options = {}]: Charge): RecurringFact => {
  const { at = "12:00", backfill = false, counterparty = netflix, currency = "COP" } = options;

  return {
    id: transactionId(id),
    money: Money.make({ amount: BigDecimal.fromStringUnsafe(amount), currency }),
    counterparty: Option.map(counterparty, (name) => Counterparty.make(name)),
    occurredAt: DateTime.makeUnsafe(`${date}T${at}:00Z`),
    backfill,
  };
};

const summary = (proposal: RecurringProposal): string => {
  const evidence = proposal.supportingTransactionIds.map((id) => Number(id.slice(-12))).join(" ");
  const latest = Number(proposal.latestTransactionId.slice(-12));
  const reference = encodeMoneyAmount(proposal.referenceMoney.amount);
  const amount = encodeMoneyAmount(proposal.money.amount);
  const first = DateTime.formatIsoDateUtc(proposal.firstOccurredAt);
  const last = DateTime.formatIsoDateUtc(proposal.lastOccurredAt);
  const backfill = proposal.backfill ? " | backfill" : "";

  return `${evidence} > ${latest} | ${reference} > ${amount} ${proposal.money.currency} | ${first} > ${last} | ${proposal.counterparty}${backfill}`;
};

const detect = (charges: ReadonlyArray<Charge>): ReadonlyArray<string> =>
  detectMonthlySeries({
    facts: charges.map(charge),
    timeZone: IanaTimeZone.make("America/Bogota"),
  }).map(summary);

const january: Charge = [1, "2026-01-15", "100"];

const february: Charge = [2, "2026-02-15", "100"];

const march: Charge = [3, "2026-03-15", "100"];

const quarter = [january, february, march];

const unextended = "1 2 3 > 3 | 100 > 100 COP | 2026-01-15 > 2026-03-15 | Netflix";

type Scenario = readonly [
  label: string,
  charges: ReadonlyArray<Charge>,
  patterns: ReadonlyArray<string>,
];

const confirmation: ReadonlyArray<Scenario> = [
  [
    "three charges at the edges of 5% and three days",
    [january, [2, "2026-02-18", "105"], [3, "2026-03-12", "95"]],
    ["1 2 3 > 3 | 100 > 95 COP | 2026-01-15 > 2026-03-12 | Netflix"],
  ],
  ["two charges", [january, february], []],
  ["two charges delivered twice", [january, february, january, february], []],
  ["a confirming charge delivered twice", [...quarter, february], [unextended]],
  ["another Currency", [january, february, [3, "2026-03-15", "100", { currency: "USD" }]], []],
  [
    "a missing Counterparty",
    [january, february, [3, "2026-03-15", "100", { counterparty: Option.none() }]],
    [],
  ],
  ["one minor unit above 5%", [january, february, [3, "2026-03-15", "105.01"]], []],
  ["one minor unit below 5%", [january, [2, "2026-02-15", "94.99"], march], []],
  ["four days late", [january, february, [3, "2026-03-19", "100"]], []],
  ["four days early", [january, [2, "2026-02-11", "100"], march], []],
  ["a missing month", [january, february, [3, "2026-04-15", "100"]], []],
  [
    "a local month end that is already February in UTC",
    [
      [1, "2026-02-01", "100", { at: "03:00" }],
      [2, "2026-02-25", "100"],
      [3, "2026-03-28", "100"],
    ],
    ["1 2 3 > 3 | 100 > 100 COP | 2026-02-01 > 2026-03-28 | Netflix"],
  ],
  [
    "four days before a clamped month end",
    [
      [1, "2026-01-31", "100"],
      [2, "2026-02-24", "100"],
      [3, "2026-03-31", "100"],
    ],
    [],
  ],
  [
    "a clamped anchor that does not return to day 31",
    [
      [1, "2026-01-31", "100"],
      [2, "2026-02-28", "100"],
      [3, "2026-03-27", "100"],
    ],
    [],
  ],
  [
    "a year crossed with Transaction identities out of time order",
    [
      [4, "2025-11-15", "100"],
      [3, "2025-12-15", "101"],
      [2, "2026-01-15", "102"],
      [1, "2026-03-15", "103"],
    ],
    ["4 3 2 > 1 | 100 > 103 COP | 2025-11-15 > 2026-03-15 | Netflix"],
  ],
];

const ambiguity: ReadonlyArray<Scenario> = [
  ["two equal charges in the first month", [...quarter, [4, "2026-01-16", "100"]], []],
  ["two equal charges in the second month", [...quarter, [4, "2026-02-16", "100"]], []],
  ["two equal charges in the third month", [...quarter, [4, "2026-03-16", "100"]], []],
  [
    "anchors comparable by amount in one direction only, between independent triples",
    [
      january,
      [2, "2026-02-15", "95"],
      [3, "2026-03-15", "97"],
      [4, "2026-04-15", "96"],
      [5, "2026-06-15", "98"],
      [6, "2026-07-15", "98"],
      [7, "2026-08-15", "98"],
      [8, "2026-01-20", "100", { counterparty: spotify }],
      [9, "2026-02-20", "100", { counterparty: spotify }],
      [10, "2026-03-20", "100", { counterparty: spotify }],
    ],
    [
      "8 9 10 > 10 | 100 > 100 COP | 2026-01-20 > 2026-03-20 | Spotify",
      "5 6 7 > 7 | 98 > 98 COP | 2026-06-15 > 2026-08-15 | Netflix",
    ],
  ],
  [
    "a later anchor that accepts the earlier one but not the reverse",
    [
      january,
      [2, "2026-02-15", "99"],
      [3, "2026-02-15", "105.2"],
      [4, "2026-03-15", "102"],
      [5, "2026-04-15", "105"],
    ],
    [],
  ],
  [
    "anchors comparable by day in one direction only",
    [
      [1, "2026-01-31", "100"],
      [2, "2026-02-25", "100"],
      [3, "2026-03-28", "100"],
      [4, "2026-04-25", "100"],
    ],
    [],
  ],
  [
    "a competing first charge that cannot form its own triple",
    [january, [2, "2026-02-15", "104"], [3, "2026-03-15", "104"], [4, "2026-01-15", "105.2"]],
    [],
  ],
  [
    "other first-month charges that each fit only one of the later two",
    [
      january,
      [2, "2026-02-15", "104"],
      [3, "2026-03-15", "96"],
      [4, "2026-01-15", "108"],
      [5, "2026-01-15", "92"],
    ],
    ["1 2 3 > 3 | 100 > 96 COP | 2026-01-15 > 2026-03-15 | Netflix"],
  ],
];

const extension: ReadonlyArray<Scenario> = [
  [
    "small rises that compound beyond 5% of the first charge",
    [january, [2, "2026-02-15", "104"], [3, "2026-03-15", "105"], [4, "2026-04-15", "109"]],
    ["1 2 3 > 3 | 100 > 105 COP | 2026-01-15 > 2026-03-15 | Netflix"],
  ],
  [
    "later charges four days late or from another Counterparty",
    [...quarter, [4, "2026-06-19", "100"], [5, "2026-07-15", "100", { counterparty: spotify }]],
    [unextended],
  ],
  [
    "an overlapping triple that settles which of two later charges continues the pattern",
    [
      january,
      [2, "2026-02-15", "104"],
      [3, "2026-03-15", "104"],
      [4, "2026-04-15", "105"],
      [5, "2026-04-15", "97"],
    ],
    ["1 2 3 > 4 | 100 > 105 COP | 2026-01-15 > 2026-04-15 | Netflix"],
  ],
  [
    "a backfilled later charge after a gap",
    [
      ...quarter,
      [4, "2026-06-17", "103", { backfill: true, counterparty: Option.some("NETFLIX") }],
    ],
    ["1 2 3 > 4 | 100 > 103 COP | 2026-01-15 > 2026-06-17 | NETFLIX"],
  ],
  [
    "an ambiguous later month",
    [...quarter, [4, "2026-04-15", "101"], [5, "2026-04-16", "101"]],
    [unextended],
  ],
  [
    "an ambiguous later month, then a unique charge one year after it",
    [...quarter, [4, "2026-04-15", "101"], [5, "2026-04-16", "101"], [6, "2027-04-15", "102"]],
    ["1 2 3 > 6 | 100 > 102 COP | 2026-01-15 > 2027-04-15 | Netflix"],
  ],
  [
    "a later backfilled triple anchored four days off whose last charge fits",
    [
      ...quarter,
      [4, "2026-05-19", "104", { backfill: true }],
      [5, "2026-06-17", "104"],
      [6, "2026-07-18", "105"],
      [7, "2026-07-16", "97"],
    ],
    ["1 2 3 > 6 | 100 > 105 COP | 2026-01-15 > 2026-07-18 | Netflix"],
  ],
  [
    "a later triple whose last charge drifts from the first date of the pattern",
    [...quarter, [4, "2026-05-18", "100"], [5, "2026-06-18", "100"], [6, "2026-07-21", "100"]],
    [unextended, "4 5 6 > 6 | 100 > 100 COP | 2026-05-18 > 2026-07-21 | Netflix"],
  ],
  [
    "a later triple whose first charge is beyond 5% of the reference, then a charge that fits it alone",
    [
      ...quarter,
      [4, "2026-05-15", "105.2"],
      [5, "2026-06-15", "103"],
      [6, "2026-07-15", "104"],
      [7, "2026-09-15", "110"],
    ],
    [unextended, "4 5 6 > 7 | 105.2 > 110 COP | 2026-05-15 > 2026-09-15 | Netflix"],
  ],
  [
    "a later triple whose last charge is beyond 5% of the reference",
    [...quarter, [4, "2026-05-15", "104"], [5, "2026-06-15", "104"], [6, "2026-07-15", "109"]],
    [unextended, "4 5 6 > 6 | 104 > 109 COP | 2026-05-15 > 2026-07-15 | Netflix"],
  ],
  [
    "a later triple that fits two patterns",
    [
      ...quarter,
      [4, "2026-01-15", "108"],
      [5, "2026-02-15", "108"],
      [6, "2026-03-15", "108"],
      [7, "2026-05-15", "104"],
      [8, "2026-06-15", "104"],
      [9, "2026-07-15", "104"],
    ],
    [unextended, "4 5 6 > 6 | 108 > 108 COP | 2026-01-15 > 2026-03-15 | Netflix"],
  ],
  [
    "two Counterparties and two Money bands, one of them continued by a later triple",
    [
      ...quarter,
      [4, "2026-01-15", "100", { counterparty: spotify }],
      [5, "2026-02-15", "100", { counterparty: spotify }],
      [6, "2026-03-15", "100", { counterparty: spotify }],
      [7, "2026-01-15", "200"],
      [8, "2026-02-15", "200"],
      [9, "2026-03-15", "200"],
      [10, "2026-05-15", "204"],
      [11, "2026-06-15", "205"],
      [12, "2026-07-15", "206"],
      [13, "2026-07-16", "191"],
    ],
    [
      unextended,
      "4 5 6 > 6 | 100 > 100 COP | 2026-01-15 > 2026-03-15 | Spotify",
      "7 8 9 > 12 | 200 > 206 COP | 2026-01-15 > 2026-07-15 | Netflix",
    ],
  ],
];

it.each([
  ["confirms a monthly pattern only from three matching consecutive months", confirmation],
  ["finds no pattern in ambiguous charges", ambiguity],
  ["extends a pattern only with later charges that fit it alone", extension],
] as const)("%s, in any input order", (_, scenarios) => {
  for (const [label, charges, patterns] of scenarios) {
    expect(detect(charges), label).toStrictEqual(patterns);
    expect(detect(charges.toReversed()), `${label}, reversed`).toStrictEqual(patterns);
  }
});

it("marks a pattern as backfill when any confirming charge was backfilled", () => {
  for (const backfilled of [1, 2, 3]) {
    const charges = quarter.map(([id, date, amount]): Charge => [
      id,
      date,
      amount,
      { backfill: id === backfilled },
    ]);

    expect(detect(charges), `charge ${backfilled}`).toStrictEqual([`${unextended} | backfill`]);
  }
});

it("matches Counterparties by compatible characters, whitespace and case, but not accents", () => {
  const named = (names: ReadonlyArray<string>): number =>
    detect(
      names.map((counterparty, index) => [
        index + 1,
        `2026-0${index + 1}-15`,
        "100",
        { counterparty: Option.some(counterparty) },
      ])
    ).length;

  expect(named(["Café Luna", "CAFÉ  LUNA", "Ｃａｆｅ́ Luna"])).toBe(1);
  expect(named(["Café Luna", "Café Luna", "Cafe Luna"])).toBe(0);
  expect(named(["Café Luna", "Café Luna", "CaféLuna"])).toBe(0);
  expect(normalizeCounterparty("  Café\t\n Luna ")).toBe("café luna");
});

it("suppresses an announcement as backfill first, then as cold start before thirty days", () => {
  const firstCapturedAt = Date.parse("2026-03-01T08:00:00Z");
  const thirtyDays = Date.parse("2026-03-31T08:00:00Z");

  for (const [backfill, confirmedAt, expected] of [
    [true, thirtyDays - 1, { kind: "suppressed", reason: "backfill" }],
    [true, thirtyDays, { kind: "suppressed", reason: "backfill" }],
    [false, thirtyDays - 1, { kind: "suppressed", reason: "cold-start" }],
    [false, thirtyDays, { kind: "eligible" }],
  ] as const) {
    expect(
      decideAnnouncement({ backfill, firstCapturedAt, confirmedAt }),
      `${backfill} ${confirmedAt}`
    ).toStrictEqual(expected);
  }
});

it("retains a proposal only with three distinct Transactions and positive Money", () => {
  const proposal = {
    counterparty: "Netflix",
    money: { amount: "0.01", currency: "COP" },
    referenceMoney: { amount: "0.01", currency: "COP" },
    firstOccurredAt: "2026-01-15T12:00:00.000Z",
    lastOccurredAt: "2026-03-15T12:00:00.000Z",
    supportingTransactionIds: [transactionId(1), transactionId(2), transactionId(3)],
    latestTransactionId: transactionId(3),
    backfill: false,
  };

  for (const [change, accepted] of [
    [{}, true],
    [{ supportingTransactionIds: [1, 2, 1].map(transactionId) }, false],
    [{ supportingTransactionIds: [1, 2].map(transactionId) }, false],
    [{ money: { amount: "0", currency: "COP" } }, false],
    [{ referenceMoney: { amount: "0", currency: "COP" } }, false],
  ] as const) {
    const result = Schema.decodeUnknownResult(RecurringProposal)({ ...proposal, ...change });
    expect(Result.isSuccess(result), JSON.stringify(change)).toBe(accepted);
  }
});

it("keeps a RecurringSeries page through a round trip", () => {
  const page = {
    series: [
      {
        id: "3eb15d67-8f40-4192-9dce-4f5a6b7c8d9e",
        counterparty: "Netflix",
        money: { amount: "44900.5", currency: "COP" },
        cadence: { kind: "monthly" },
        firstOccurredAt: "2026-01-15T12:00:00.000Z",
        lastOccurredAt: "2026-04-16T12:00:00.000Z",
        confirmedAt: "2026-03-15T12:00:05.000Z",
        announcement: { kind: "suppressed", reason: "cold-start" },
      },
    ],
    evaluation: { kind: "updating" },
  };

  const decoded = Schema.decodeUnknownSync(RecurringSeriesPage)(page);

  expect(Option.isNone(decoded.cursor)).toBe(true);
  expect(Schema.encodeSync(RecurringSeriesPage)(decoded)).toStrictEqual(page);
});

it.prop(
  "suppresses backfill even outside the cold start window",
  { elapsed: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 365 })) },
  ({ elapsed }) => {
    const dates = { firstCapturedAt: 0, confirmedAt: elapsed * 86400000 };
    expect(decideAnnouncement({ ...dates, backfill: true })).toStrictEqual({
      kind: "suppressed",
      reason: "backfill",
    });
    expect(decideAnnouncement({ ...dates, backfill: false }).kind).toBe(
      elapsed < 30 ? "suppressed" : "eligible"
    );
  }
);

it.prop(
  "compares only same-currency amounts within five percent of the reference",
  {
    units: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000000 })),
    offset: Schema.Int.check(Schema.isBetween({ minimum: -6, maximum: 6 })),
    foreign: Schema.Boolean,
  },
  ({ units, offset, foreign }) => {
    const reference = Money.make({
      amount: BigDecimal.make(BigInt(units) * 100n, 0),
      currency: "COP",
    });

    const candidate = Money.make({
      amount: BigDecimal.make(BigInt(units) * BigInt(100 + offset), 0),
      currency: foreign ? "USD" : "COP",
    });

    expect(comparableMoney({ reference, candidate })).toBe(!foreign && Math.abs(offset) <= 5);
  }
);
