import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  E164PhoneNumber,
  UserId,
  WhatsAppBusinessScopedUserId,
  WhatsAppParentBusinessScopedUserId,
} from "./model.pure";

const accepts = (schema: Schema.Top, input: string): boolean => Schema.is(schema)(input);

it("refuses a UserId that is not a UUID", () => {
  expect(accepts(UserId, "5d3c1b9e-7f2a-4c8d-9e1f-2a3b4c5d6e7f")).toBe(true);
  expect(accepts(UserId, "5d3c1b9e-7f2a-4c8d-9e1f-2a3b4c5d6e7")).toBe(false);
});

it.each([
  ["+12345678", true],
  ["+987654321098765", true],
  ["+573001234560", true],
  ["573001234567", false],
  ["+57 3001234567", false],
  ["+0573001234567", false],
  ["x+573001234567", false],
  ["+573001234567x", false],
  ["+57300123456a", false],
  ["+573001234567\n", false],
  ["+1234567", false],
  ["+1234567890123456", false],
])("accepts only E.164 phone numbers: %j", (input, expected) => {
  expect(accepts(E164PhoneNumber, input)).toBe(expected);
});

const suffix128 = "aZ09".repeat(32);

it.each([
  ["CO.abcXYZ019", true],
  ["co.a", true],
  ["Us.Z", true],
  [`CO.${suffix128}`, true],
  ["XCO.abc", false],
  ["C.abc", false],
  ["C1.abc", false],
  ["CO-abc", false],
  ["CO.ab-c", false],
  ["CO.abç", false],
  ["CO.", false],
  [`CO.${suffix128}a`, false],
])("accepts only business-scoped user ids: %j", (input, expected) => {
  expect(accepts(WhatsAppBusinessScopedUserId, input)).toBe(expected);
  expect(accepts(WhatsAppParentBusinessScopedUserId, input.replace(".", ".ENT."))).toBe(expected);
});

it("requires ENT in a parent business-scoped user id", () => {
  expect(accepts(WhatsAppParentBusinessScopedUserId, "co.ent.abc")).toBe(true);
  expect(accepts(WhatsAppParentBusinessScopedUserId, "CO.abc")).toBe(false);
  expect(accepts(WhatsAppBusinessScopedUserId, "CO.ENT.abc")).toBe(false);
});
