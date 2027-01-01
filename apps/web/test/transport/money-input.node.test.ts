import { BigDecimal, Option, Schema } from "effect";
import { Transaction } from "@fidy/server/client";
import { expect, it } from "vitest";
import {
  encodeMoney,
  formatMoneyInput,
  moneyInputError,
  moneyInputHint,
  parseMoneyInput,
} from "@/transport/money-input";

const money = Schema.decodeSync(Transaction.fields.money);

const { currency: COP } = money({ amount: "1", currency: "COP" });

const { currency: JPY } = money({ amount: "1", currency: "JPY" });

const { currency: KWD } = money({ amount: "1", currency: "KWD" });

const { currency: USD } = money({ amount: "1", currency: "USD" });

it.each([
  ["12500", COP, "12500"],
  ["12.500", COP, "12500"],
  ["12.500,50", COP, "12500.5"],
  [" 12,50 ", COP, "12.5"],
  ["1.234.567,89", COP, "1234567.89"],
  ["9.007.199.254.740.993,12", USD, "9007199254740993.12"],
  ["0,001", KWD, "0.001"],
  ["1.234", JPY, "1234"],
])("reads %j in %s as exact Money", (text, currency, amount) => {
  const parsed = Option.getOrThrow(parseMoneyInput({ text, currency }));

  expect(parsed.currency).toBe(currency);
  expect(BigDecimal.equals(parsed.amount, BigDecimal.fromStringUnsafe(amount))).toBe(true);
  expect(moneyInputError({ text, currency })).toStrictEqual(Option.none());
});

const malformed = "Usa punto para miles y coma para decimales. Por ejemplo: 12.500,50.";

const notPositive = "El monto debe ser mayor que cero.";

const tooPrecise = "Para COP, ingresa máximo 2 decimales.";

it.each([
  ["12.50", COP, malformed],
  ["12,500.50", COP, malformed],
  ["12..500", COP, malformed],
  ["1234.500", COP, malformed],
  ["0.125", COP, malformed],
  ["1.23.456", COP, malformed],
  ["12.500,", COP, malformed],
  ["12,50,0", COP, malformed],
  ["1e3", COP, malformed],
  ["+12", COP, malformed],
  ["", COP, "Ingresa un monto mayor que cero."],
  ["  ", COP, "Ingresa un monto mayor que cero."],
  ["0", COP, notPositive],
  ["-12", COP, notPositive],
  ["12,501", COP, tooPrecise],
  ["12,500", COP, tooPrecise],
  ["12,0", JPY, "JPY no admite decimales. Ingresa un monto entero."],
  ["0,0001", KWD, "Para KWD, ingresa máximo 3 decimales."],
])("refuses %j in %s and explains why", (text, currency, error) => {
  expect(parseMoneyInput({ text, currency })).toStrictEqual(Option.none());
  expect(moneyInputError({ text, currency })).toStrictEqual(Option.some(error));
});

it.each([
  ["12.5", "12,5"],
  ["9007199254740993123456.12", "9007199254740993123456,12"],
])("opens existing Money of %s as a draft that keeps its amount", (amount, draft) => {
  const existing = money({ amount, currency: "COP" });
  const reopened = parseMoneyInput({ text: formatMoneyInput(existing), currency: COP });

  expect(formatMoneyInput(existing)).toBe(draft);
  expect(encodeMoney(Option.getOrThrow(reopened))).toStrictEqual({ amount, currency: "COP" });
});

it("hints at the fractional digits each Currency admits", () => {
  expect([COP, KWD, JPY].map(moneyInputHint)).toStrictEqual([
    "Usa punto para miles y coma para decimales. Máximo 2 decimales (ej.: 12.500,5).",
    "Usa punto para miles y coma para decimales. Máximo 3 decimales (ej.: 12.500,5).",
    "Usa punto para miles. JPY no admite decimales.",
  ]);
});
