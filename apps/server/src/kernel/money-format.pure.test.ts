import { expect, it, vi } from "@effect/vitest";
import { BigDecimal } from "effect";
import {
  type Currency,
  type ReadonlyMoney,
  formatCurrencyAmount,
  formatMoney,
  formatMoneyWithCode,
  formatMoneyWithCompactCode,
} from "./money.pure";

const money = (amount: string, currency: Currency): ReadonlyMoney => ({
  amount: BigDecimal.fromStringUnsafe(amount),
  currency,
});

it("reuses formatters and clears the cache when storing one more than 32", () => {
  using constructed = vi.spyOn(Intl, "NumberFormat");

  const builds = (locale: string): number => {
    const before = constructed.mock.calls.length;
    formatMoney({ locale, money: money("1", "JPY") });

    return constructed.mock.calls.length - before;
  };

  const locales = Array.from({ length: 64 }, (_, index) => `es-CO-x-n${index}`);
  builds("es-CO");

  const cleared = locales.findIndex((locale) => builds(locale) === 1 && builds("es-CO") === 1);
  const following = locales.slice(cleared + 1);
  expect(cleared).toBeGreaterThanOrEqual(0);
  expect(following.slice(0, 30).map(builds)).toEqual(Array.from({ length: 30 }, () => 1));
  expect(builds("es-CO")).toBe(0);
  expect(following.slice(30, 31).map(builds)).toEqual([1]);
  expect(builds("es-CO")).toBe(1);
});

it("formats exact amounts with an explicit code", () => {
  const colombian = [
    money("12345678901.99", "COP"),
    money("0.001", "KWD"),
    money("1", "JPY"),
    money("9007199254740993.12", "USD"),
    money("-524000", "COP"),
    money("-12.5", "USD"),
    money("-0.01", "USD"),
  ];

  expect(colombian.map((value) => formatMoneyWithCode({ locale: "es-CO", money: value }))).toEqual([
    "COP 12.345.678.901,99",
    "KWD 0,001",
    "JPY 1",
    "USD 9.007.199.254.740.993,12",
    "COP -524.000,00",
    "USD -12,50",
    "USD -0,01",
  ]);
  expect(formatMoneyWithCode({ locale: "fr-FR", money: money("1234.56", "EUR") })).toBe(
    "EUR 1\u202f234,56"
  );
});

it("formats exact amounts with the symbol and spacing of the locale", () => {
  const amounts = [
    money("12.34", "USD"),
    money("9007199254740993.12", "USD"),
    money("25000", "COP"),
    money("1.2345", "UYW"),
  ];

  expect(amounts.map((value) => formatMoney({ locale: "es-CO", money: value }))).toEqual([
    "$\u00a012,34",
    "$\u00a09.007.199.254.740.993,12",
    "$\u00a025.000,00",
    "UYW\u00a01,2345",
  ]);
  expect(
    ["25000", "1234.56"].map((amount) =>
      formatCurrencyAmount({ amount, currency: "USD", locale: "es-CO" })
    )
  ).toEqual(["$\u00a025.000,00", "$\u00a01.234,56"]);
});

it("leaves out only an empty fraction in the compact form and uses ordinary spaces", () => {
  const amounts = [
    money("28900", "COP"),
    money("28900.00", "COP"),
    money("28900.5", "COP"),
    money("9007199254740993", "COP"),
    money("9007199254740993.12", "USD"),
  ];

  expect(
    amounts.map((value) => formatMoneyWithCompactCode({ locale: "es-CO", money: value }))
  ).toEqual([
    "$ 28.900 COP",
    "$ 28.900 COP",
    "$ 28.900,50 COP",
    "$ 9.007.199.254.740.993 COP",
    "$ 9.007.199.254.740.993,12 USD",
  ]);
});
