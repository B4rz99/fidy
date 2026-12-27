import { expect, it } from "@effect/vitest";
import { pressKey } from "@/features/quick-record/amount";

it.each([
  ["100", "0", "1.000"],
  ["1.000", "backspace", "100"],
  ["0", "7", "7"],
  ["", ",", "0,"],
  ["45,5", ",", "45,5"],
  ["45,50", "9", "45,50"],
  ["123.456.789.012", "3", "123.456.789.012"],
  ["123.456.789.012", ",", "123.456.789.012,"],
  ["1.234.567.890.123,45", "backspace", "1.234.567.890.123,4"],
] as const)("turns %s into the right amount after pressing %s", (amount, key, next) => {
  expect(pressKey({ amount, currency: "COP", key })).toBe(next);
});

it.each([
  { currency: "KWD", amount: "1,23", key: "4", next: "1,234" },
  { currency: "KWD", amount: "1,234", key: "5", next: "1,234" },
  { currency: "JPY", amount: "100", key: ",", next: "100" },
] as const)("types the decimals that $currency has", ({ next, currency, amount, key }) => {
  expect(pressKey({ amount, currency, key })).toBe(next);
});
