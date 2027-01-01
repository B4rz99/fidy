import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { WebSessionBearer } from "./model.pure";

const bearer = "AZaz09_-".padEnd(43, "Qm");

it.each([
  [bearer, true],
  [bearer.slice(1), false],
  [`${bearer}a`, false],
  [`+${bearer.slice(1)}`, false],
  [`${bearer.slice(0, 20)}+${bearer.slice(21)}`, false],
  [`${bearer.slice(1)}=`, false],
])("accepts only 43 base64url characters as a WebSession bearer: %s", (input, expected) => {
  expect(Schema.is(WebSessionBearer)(input)).toBe(expected);
});
