import { type Currency, Transaction, currencyMetadata } from "@fidy/server/client";
import { BigDecimal, Option, Schema } from "effect";

const integerDigits = 12;

type AmountIn = Readonly<{ amount: string; currency: Currency }>;

export const groupAmount = ({ amount, currency }: AmountIn): string => {
  const { fractionalDigits } = currencyMetadata(currency);

  const [integer = "", ...fraction] = amount.replaceAll(/[^\d,]/gu, "").split(",");

  const whole = integer.replace(/^0+(?=\d)/u, "").replaceAll(/\B(?=(?:\d{3})+$)/gu, ".");

  return fraction.length === 0 || fractionalDigits === 0
    ? whole
    : `${whole === "" ? "0" : whole},${fraction.join("").slice(0, fractionalDigits)}`;
};

export const amountText = (decimal: string): string => {
  const [integer = "", ...fraction] = decimal.split(".");

  return [integer.replaceAll(/\B(?=(?:\d{3})+$)/gu, "."), ...fraction].join(",");
};

const decodeMoney = Schema.decodeUnknownOption(Transaction.fields.money);

export const draftMoney = ({ amount, currency }: AmountIn): Option.Option<Transaction["money"]> =>
  decodeMoney({
    amount: amount.replaceAll(".", "").replace(/,$/u, "").replace(",", "."),
    currency,
  }).pipe(Option.filter((money) => BigDecimal.isPositive(money.amount)));

export const amountKeys = [
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  ",",
  "0",
  "backspace",
] as const;

export type AmountKey = (typeof amountKeys)[number];

const isFull = ({ amount, currency }: AmountIn): boolean => {
  const [integer = "", fraction] = amount.replaceAll(".", "").split(",");

  return fraction === undefined
    ? integer.length >= integerDigits
    : fraction.length >= currencyMetadata(currency).fractionalDigits;
};

export const pressKey = ({
  amount,
  currency,
  key,
}: AmountIn & Readonly<{ key: AmountKey }>): string => {
  if (key === "backspace") return groupAmount({ amount: amount.slice(0, -1), currency });

  return key !== "," && isFull({ amount, currency })
    ? amount
    : groupAmount({ amount: `${amount}${key}`, currency });
};
