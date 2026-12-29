import { expect, it } from "@effect/vitest";
import { Result, Schema } from "effect";
import {
  TrialPeriod,
  UserContext,
  UserPreferences,
  WhatsAppBusinessPhoneNumberId,
} from "./model.pure";

const trial = (endsAt: string): Result.Result<TrialPeriod, Schema.SchemaError> =>
  Schema.decodeResult(TrialPeriod)({ startedAt: "2026-06-01T12:00:00Z", endsAt });

it("accepts a TrialPeriod of exactly 168 hours and names endsAt otherwise", () => {
  expect(Result.isSuccess(trial("2026-06-08T12:00:00Z"))).toBe(true);

  for (const endsAt of ["2026-06-08T12:00:00.001Z", "2026-06-08T11:59:59.999Z"]) {
    const result = trial(endsAt);
    expect(Result.isFailure(result) ? result.failure.message : "").toContain('["endsAt"]');
  }
});

it("holds locale and time zone together as UserPreferences", () => {
  const decode = Schema.decodeUnknownResult(UserPreferences);

  expect(decode({ locale: "es-CO", timeZone: "America/Bogota" })).toStrictEqual(
    Result.succeed({ locale: "es-CO", timeZone: "America/Bogota" })
  );
  expect(Result.isFailure(decode({ locale: "en-US", timeZone: "America/Bogota" }))).toBe(true);
});

it("keeps an explicit UserContext without the User id and never infers its time zone", () => {
  const decode = Schema.decodeUnknownResult(UserContext);
  const context = { serviceMarket: "CO", locale: "es-CO", timeZone: "Asia/Tokyo" };

  expect(decode({ ...context, id: "5d3c1b9e-7f2a-4c8d-9e1f-2a3b4c5d6e7f" })).toStrictEqual(
    Result.succeed(context)
  );
  expect(Result.isFailure(decode({ serviceMarket: "CO", locale: "es-CO" }))).toBe(true);
});

it.each([
  ["0", true],
  ["9", true],
  ["01234567890123456789012345678901", true],
  ["", false],
  ["012345678901234567890123456789012", false],
  ["a123", false],
  ["123a", false],
  ["123\n", false],
])("accepts only 1 to 32 digits as a WhatsAppBusinessPhoneNumberId: %j", (input, expected) => {
  expect(Schema.is(WhatsAppBusinessPhoneNumberId)(input)).toBe(expected);
});
