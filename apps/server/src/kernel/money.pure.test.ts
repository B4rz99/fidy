import { expect, it } from "@effect/vitest";
import { BigDecimal, Effect, Equal, Exit, Schema } from "effect";
import {
  Currency,
  CurrencyMismatch,
  Money,
  MoneyGroups,
  type ReadonlyMoney,
  addMoney,
  compareMoney,
  currencyMetadata,
  groupMoney,
} from "./money.pure";

const money = (amount: string, currency: Currency): ReadonlyMoney => ({
  amount: BigDecimal.fromStringUnsafe(amount),
  currency,
});

const decode = Schema.decodeUnknownSync(Money);

const encode = Schema.encodeSync(Money);

it("rejects signs, exponents and locale separators in an amount", () => {
  for (const amount of ["-1", "+1", "1e3", "1E3", "1,234.56", "1.234,56", "1 234", ""]) {
    expect(() => decode({ amount, currency: "COP" })).toThrow('at ["amount"]');
  }
});

it.each([
  ["JPY", "1", "1.1"],
  ["COP", "1.01", "1.001"],
  ["USD", "1.01", "1.001"],
  ["KWD", "1.001", "1.0001"],
  ["UYW", "1.0001", "1.00001"],
])("limits %s Money to its fractional digits", (currency, precise, excessive) => {
  expect(encode(decode({ amount: precise, currency }))).toEqual({ amount: precise, currency });
  expect(() => decode({ amount: excessive, currency })).toThrow('at ["amount"]');
});

it("knows the fractional digits of every Currency and no fund, metal or test code", () => {
  const byDigits = Map.groupBy(
    Currency.literals,
    (code) => currencyMetadata(code).fractionalDigits
  );

  expect(byDigits.get(0)?.join(" ")).toBe(
    "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF"
  );
  expect(byDigits.get(3)?.join(" ")).toBe("BHD IQD JOD KWD LYD OMR TND");
  expect(byDigits.get(4)).toEqual(["UYW"]);
  expect(new Set(byDigits.keys())).toEqual(new Set([0, 2, 3, 4]));
  expect(Currency.literals.map((code) => currencyMetadata(code).alphabeticCode)).toEqual(
    Currency.literals
  );
  expect(["ZZZ", "CLF", "XAU", "XTS", "XXX"].filter(Schema.is(Currency))).toEqual([]);
});

it("encodes plain text without trailing zeros or an exponent and decodes it back", () => {
  for (const [amount, text] of [
    ["0", "0"],
    ["0.1", "0.1"],
    ["0.01", "0.01"],
    ["7.00", "7"],
    ["12.340", "12.34"],
    ["1e20", "100000000000000000000"],
  ] as const) {
    const original = money(amount, "USD");
    const encoded = encode(original);

    expect(encoded).toEqual({ amount: text, currency: "USD" });
    expect(Equal.equals(decode(encoded).amount, original.amount)).toBe(true);
  }
});

it("refuses to encode negative or too precise Money", () => {
  expect(() => encode(money("-1", "COP"))).toThrow('at ["amount"]');
  expect(() => encode(money("1.001", "COP"))).toThrow('at ["amount"]');
});

it.effect("adds and compares Money of one Currency exactly", () =>
  Effect.gen(function* () {
    const left = money("9007199254740993.1", "USD");
    const right = money("0.2", "USD");
    const same = money("0.20", "USD");

    expect(encode(yield* addMoney({ left, right }))).toEqual({
      amount: "9007199254740993.3",
      currency: "USD",
    });
    expect(yield* compareMoney({ left, right })).toBe(1);
    expect(yield* compareMoney({ left: right, right: left })).toBe(-1);
    expect(yield* compareMoney({ left: right, right: same })).toBe(0);
  })
);

it.effect.each([
  [money("1", "COP"), money("0.0001", "UYW")],
  [money("0.0001", "UYW"), money("1", "COP")],
] as const)("names both Currencies of a mismatch before building an invalid sum", ([left, right]) =>
  Effect.gen(function* () {
    const mismatch = Exit.fail(
      new CurrencyMismatch({ left: left.currency, right: right.currency })
    );

    expect(yield* Effect.exit(addMoney({ left, right }))).toStrictEqual(mismatch);
    expect(yield* Effect.exit(compareMoney({ left, right }))).toStrictEqual(mismatch);
  })
);

const group = (
  currency: Currency,
  inflow: string,
  outflow: string
): (typeof MoneyGroups.Encoded)[number] => ({
  currency,
  inflow: { amount: inflow, currency },
  outflow: { amount: outflow, currency },
});

it.effect("groups movements per Currency alphabetically and leaves out empty groups", () =>
  Effect.gen(function* () {
    const groups = yield* groupMoney({
      inflows: [money("1", "USD"), money("0.1", "COP"), money("0", "JPY"), money("0.2", "COP")],
      outflows: [money("2", "EUR"), money("0", "JPY"), money("5", "COP"), money("2.5", "EUR")],
    });

    expect(yield* Schema.encodeEffect(MoneyGroups)(groups)).toEqual([
      group("COP", "0.3", "5"),
      group("EUR", "0", "4.5"),
      group("USD", "1", "0"),
    ]);
  })
);

const cop = group("COP", "1", "1");

const usd = group("USD", "1", "1");

it.each([
  ['[0]["inflow"]["currency"]', [{ ...cop, inflow: usd.inflow }]],
  ['[0]["outflow"]["currency"]', [{ ...cop, outflow: usd.outflow }]],
  ["non-zero Money value", [group("COP", "0", "0")]],
  ['[1]["currency"]', [cop, cop]],
  ['[2]["currency"]', [cop, usd, group("EUR", "1", "1"), group("AED", "1", "1")]],
])("reports %s for invalid Money groups", (message, groups) => {
  expect(() => Schema.decodeSync(MoneyGroups)(groups)).toThrow(message);
});
