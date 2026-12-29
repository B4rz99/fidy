import { expect, it } from "@effect/vitest";
import { DateTime, Exit, Schema } from "effect";
import { IanaTimeZone } from "./context.pure";
import {
  AppliedDashboardPeriod,
  type DashboardPeriod,
  UtcTimestamp,
  resolveDashboardPeriod,
} from "./time.pure";

const decode = Schema.decodeSync(UtcTimestamp);

const accepts = (text: string): boolean => Exit.isSuccess(Schema.decodeExit(UtcTimestamp)(text));

const midnight = (dates: string): ReadonlyArray<string> =>
  dates.split(" ").map((date) => `${date}T00:00:00Z`);

const at = (times: string): ReadonlyArray<string> =>
  times.split(" ").map((time) => `2024-01-15T${time}`);

const jsonSchema = Schema.decodeUnknownSync(
  Schema.Struct({
    type: Schema.Literal("string"),
    format: Schema.Literal("date-time"),
    pattern: Schema.String,
  })
)(Schema.toJsonSchemaDocument(UtcTimestamp).definitions.UtcTimestamp);

it("decodes one instant from UTC or an offset and encodes UTC with milliseconds", () => {
  for (const text of ["2024-03-01T00:30:00Z", "2024-02-29T19:30:00-05:00"]) {
    expect(Schema.encodeSync(UtcTimestamp)(decode(text))).toBe("2024-03-01T00:30:00.000Z");
  }
});

it("accepts every month's last day, leap days, extreme years, times and offsets", () => {
  const texts = [
    ...midnight("2025-01-31 2025-02-28 2025-03-31 2025-04-30 2025-05-31 2025-06-30 2025-07-31"),
    ...midnight("2025-08-31 2025-09-30 2025-10-31 2025-11-30 2025-12-31 2025-01-01 2025-01-10"),
    ...midnight("2024-02-29 2000-02-29 0004-02-29 0001-01-01 0010-01-01 0100-01-01 1000-01-01"),
    ...at("09:59:59Z 19:00:00Z 23:00:00.1Z 00:00:00.123Z"),
    ...at("00:00:00+15:59 00:00:00-15:59 00:00:00+09:00"),
    "9999-12-31T23:59:59.999Z",
  ];

  expect(texts.filter((text) => !accepts(text))).toEqual([]);
});

it("rejects days that the calendar does not have", () => {
  const texts = midnight(
    "2024-02-31 2024-02-30 2025-02-29 1900-02-29 2024-04-31 2024-06-31 2024-09-31 2024-11-31"
  );

  expect(texts.filter(accepts)).toEqual([]);
});

it("rejects malformed text in the decoder and in the exported anchored pattern", () => {
  const valid = "2024-01-15T00:00:00Z";

  const texts = [
    "",
    "yesterday",
    `\u0000${valid}`,
    `${valid}\u0000`,
    ` ${valid}`,
    `${valid} `,
    `00${valid}`,
    "2024",
    "2024-01",
    "2024-01-15",
    "15/01/2024",
    "2024-01-15 00:00:00Z",
    "Mon, 15 Jan 2024 00:00:00 GMT",
    "20240115T000000Z",
    ...midnight("0000-01-01 2024-13-01 2024-00-01 2024-01-00 2024-01-32"),
    ...at("00:00:00 24:00:00Z 00:60:00Z 00:00:60Z 00:00Z 00:00:00.Z"),
    ...at("00:00:00+16:00 00:00:00-16:00 00:00:00+24:00 00:00:00+05:60"),
  ];

  const pattern = new RegExp(jsonSchema.pattern, "u");

  expect(pattern.test(valid)).toBe(true);
  expect(texts.filter((text) => accepts(text) || pattern.test(text))).toEqual([]);
  expect(jsonSchema.pattern).not.toMatch(/\(\?<?[=!]/u);
});

it("bounds instants in memory to the years 0001 to 9999", () => {
  const isTimestamp = Schema.is(UtcTimestamp);

  expect(
    [-62_135_596_800_001, -62_135_596_800_000, 253_402_300_799_999, 253_402_300_800_000].map(
      (millis) => isTimestamp(DateTime.makeUnsafe(millis))
    )
  ).toEqual([false, true, true, false]);
});

it("exports a oneOf union with a timestamp as anyOf", () => {
  const union = Schema.Union([UtcTimestamp, Schema.Null], { mode: "oneOf" });

  expect(Object.keys(Schema.toJsonSchemaDocument(union).schema)).toEqual(["anyOf"]);
});

type Expected = readonly [zone: string, period: DashboardPeriod, from: string, toExclusive: string];

const lastMonth = (from: string, to: string): Expected => [
  "America/Bogota",
  "last-month",
  `${from}T05:00Z`,
  `${to}T05:00Z`,
];

const periods: ReadonlyArray<readonly [now: string, expected: ReadonlyArray<Expected>]> = [
  ["2000-03-01T05:00Z", [lastMonth("2000-02-01", "2000-03-01")]],
  ["2023-03-01T05:00Z", [lastMonth("2023-02-01", "2023-03-01")]],
  ["2100-03-01T05:00Z", [lastMonth("2100-02-01", "2100-03-01")]],
  [
    "2024-03-01T05:00Z",
    [
      lastMonth("2024-02-01", "2024-03-01"),
      ["America/Bogota", "this-month", "2024-03-01T05:00Z", "2024-04-01T05:00Z"],
      ["America/New_York", "this-month", "2024-03-01T05:00Z", "2024-04-01T04:00Z"],
    ],
  ],
  [
    "2024-11-15T12:00Z",
    [["America/New_York", "this-month", "2024-11-01T04:00Z", "2024-12-01T05:00Z"]],
  ],
  [
    "2023-10-10T09:00Z",
    [
      ["America/Asuncion", "this-month", "2023-10-01T04:00Z", "2023-11-01T03:00Z"],
      ["America/Asuncion", "last-month", "2023-09-01T04:00Z", "2023-10-01T04:00Z"],
    ],
  ],
  [
    "2024-09-08T09:00Z",
    [
      ["America/Santiago", "last-7-days", "2024-09-02T04:00Z", "2024-09-09T03:00Z"],
      ["America/Santiago", "last-30-days", "2024-08-10T04:00Z", "2024-09-09T03:00Z"],
    ],
  ],
  [
    "2024-10-06T09:00Z",
    [["Australia/Lord_Howe", "this-week", "2024-09-29T13:30Z", "2024-10-06T13:00Z"]],
  ],
  [
    "2024-10-07T09:00Z",
    [["Australia/Lord_Howe", "last-week", "2024-09-29T13:30Z", "2024-10-06T13:00Z"]],
  ],
  [
    "2011-12-31T09:00Z",
    [["Pacific/Apia", "last-7-days", "2011-12-25T10:00Z", "2011-12-31T10:00Z"]],
  ],
  [
    "2020-11-01T09:00Z",
    [["America/Havana", "this-month", "2020-11-01T04:00Z", "2020-12-01T05:00Z"]],
  ],
];

it("resolves calendar periods in the User's time zone", () => {
  const resolved = periods.flatMap(([instant, expected]) => {
    const now = DateTime.makeUnsafe(instant);

    return expected.map(([zone, period]) =>
      Schema.encodeSync(AppliedDashboardPeriod)(
        resolveDashboardPeriod({ now, period, timeZone: IanaTimeZone.make(zone) })
      )
    );
  });

  expect(resolved).toEqual(
    periods.flatMap(([, expected]) =>
      expected.map(([timeZone, requested, from, toExclusive]) => ({
        requested,
        timeZone,
        from: from.replace("Z", ":00.000Z"),
        toExclusive: toExclusive.replace("Z", ":00.000Z"),
      }))
    )
  );
});

it("rejects an applied period that does not end after it starts", () => {
  const instant = "2024-03-01T05:00:00Z";

  expect(() =>
    Schema.decodeSync(AppliedDashboardPeriod)({
      requested: "this-month",
      timeZone: "America/Bogota",
      from: instant,
      toExclusive: instant,
    })
  ).toThrow('at ["toExclusive"]');
});
