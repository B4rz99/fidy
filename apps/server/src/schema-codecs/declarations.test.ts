import { expect, it } from "vitest";
import { BigDecimal, Equal, Schema } from "effect";
import { jsonStringSchema } from "./declarations";

it("reads and writes an exact decimal through JSON text", () => {
  const codec = jsonStringSchema(Schema.Struct({ amount: Schema.BigDecimal }));
  const { amount } = Schema.decodeSync(codec)('{"amount":"25000.50"}');

  expect(Equal.equals(amount, BigDecimal.make(250005n, 1))).toBe(true);
  expect(Schema.encodeSync(codec)({ amount })).toBe('{"amount":"25000.5"}');
});
