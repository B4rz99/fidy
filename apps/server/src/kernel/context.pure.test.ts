import { expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { IanaTimeZone } from "./context.pure";

const decode = Schema.decodeUnknownSync(Schema.Struct({ timeZone: IanaTimeZone }));

it("accepts a named time zone other than the Colombian default", () => {
  expect(decode({ timeZone: "Europe/Madrid" })).toEqual({ timeZone: "Europe/Madrid" });
});

it.each(["Mars/Olympus", "+05:00", "-05:00"])(
  "rejects %s as a time zone at the containing field",
  (timeZone) => {
    expect(() => decode({ timeZone })).toThrow(
      /^Expected a valid named IANA time zone\n {2}at \["timeZone"\]$/u
    );
  }
);
