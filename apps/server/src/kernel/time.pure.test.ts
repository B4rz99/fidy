import { expect, it } from "@effect/vitest";
import { DateTime, Result, Schema } from "effect";
import { IanaTimeZone } from "./context.pure";
import { UtcTimestamp, resolveDashboardPeriod } from "./time.pure";

const decode = Schema.decodeUnknownResult(UtcTimestamp);

const encode = Schema.encodeSync(UtcTimestamp);

const validateType = Schema.decodeUnknownResult(Schema.toType(UtcTimestamp));

it("reads an offset spelling and a UTC spelling as the same instant", () => {
  const withOffset = decode("2026-03-14T09:30:00-05:00");
  const asUtc = decode("2026-03-14T14:30:00Z");

  expect(Result.isSuccess(withOffset) ? DateTime.toEpochMillis(withOffset.success) : 0).toBe(
    Result.isSuccess(asUtc) ? DateTime.toEpochMillis(asUtc.success) : -1
  );
});

it("rejects text that names no valid instant", () => {
  for (const text of [
    "",
    "yesterday",
    "2026-13-01T00:00:00Z",
    "2026-02-31T00:00:00Z",
    "2026-04-31T00:00:00Z",
    "2025-02-29T09:00:00-05:00",
    "1900-02-29T00:00:00Z",
  ]) {
    expect(Result.isFailure(decode(text))).toBe(true);
  }
});

it("rejects invalid in-memory instants at the domain boundary", () => {
  for (const value of [
    DateTime.makeUnsafe("0000-01-01T00:00:00Z"),
    DateTime.makeUnsafe("+010000-01-01T00:00:00Z"),
  ]) {
    expect(Result.isFailure(validateType(value))).toBe(true);
  }
});

it("accepts the last valid day in months with 30 or 31 days", () => {
  for (const text of [
    "2026-04-30T00:00:00Z",
    "2026-03-31T00:00:00Z",
    "2024-02-29T09:00:00-05:00",
    "2000-02-29T00:00:00Z",
    "0004-02-29T00:00:00Z",
  ]) {
    expect(Result.isSuccess(decode(text))).toBe(true);
  }
});

it("accepts every supported four-digit year", () => {
  for (const year of ["0001", "0009", "0010", "0099", "0100", "0999", "1000", "9999"]) {
    expect(Result.isSuccess(decode(`${year}-01-01T00:00:00Z`))).toBe(true);
  }

  expect(Result.isFailure(decode("0000-01-01T00:00:00Z"))).toBe(true);
});

it("accepts timezone offsets through +15:59", () => {
  expect(Result.isSuccess(decode("2026-03-14T09:30:00+15:59"))).toBe(true);
});

it("rejects timezone offsets outside the supported displacement range", () => {
  expect(Result.isFailure(decode("2026-03-14T09:30:00+16:00"))).toBe(true);
  expect(Result.isFailure(decode("2026-03-14T09:30:00-16:00"))).toBe(true);
});

it("rejects a positive timezone offset beyond +23:59", () => {
  expect(Result.isFailure(decode("2026-03-14T09:30:00+24:00"))).toBe(true);
});

it("rejects junk before or after an otherwise valid instant spelling", () => {
  for (const text of [
    "prefix2026-03-14T09:30:00Z",
    "2026-03-14T09:30:00Zsuffix",
    "+002026-03-14T09:30:00Z",
    "2026-03-14T09:30:00Z\u0000",
  ]) {
    expect(Result.isFailure(decode(text))).toBe(true);
  }
});

it("rejects a spelling that leaves the instant to be guessed at", () => {
  for (const text of [
    "2026",
    "2026-03",
    "2026-03-14",
    "March 14, 2026 GMT",
    "2026-03-14T14:30:00",
  ]) {
    expect(Result.isFailure(decode(text))).toBe(true);
  }
});

it("encodes an instant back to its UTC spelling rather than the caller's", () => {
  const decoded = decode("2026-03-14T09:30:00-05:00");

  expect(Result.isSuccess(decoded) ? encode(decoded.success) : "").toBe("2026-03-14T14:30:00.000Z");
});

it("documents itself as a date-time string without regex lookaround", () => {
  const document = Schema.toJsonSchemaDocument(UtcTimestamp);

  expect(document.definitions.UtcTimestamp).toMatchObject({
    type: "string",
    format: "date-time",
  });
  expect(JSON.stringify(document)).not.toMatch(/\(\?[=!<]/);
  expect(document.definitions.UtcTimestamp).toHaveProperty(
    "pattern",
    expect.stringMatching(/^\^.*\$$/)
  );
});

it("marks calendar validation as approximate when exporting an exclusive schema union", () => {
  const document = Schema.toJsonSchemaDocument(
    Schema.Union([UtcTimestamp, Schema.Literal("2026-02-30T00:00:00Z")], { mode: "oneOf" })
  );

  expect(document.schema).toHaveProperty("anyOf");
  expect(document.schema).not.toHaveProperty("oneOf");
});

it.each([
  ["America/Bogota", "2000-02-01T05:00:00.000Z", "2000-03-01T05:00:00.000Z"],
  ["America/Bogota", "2023-02-01T05:00:00.000Z", "2023-03-01T05:00:00.000Z"],
  ["America/Bogota", "2100-02-01T05:00:00.000Z", "2100-03-01T05:00:00.000Z"],
  ["America/Bogota", "2024-02-01T05:00:00.000Z", "2024-03-01T05:00:00.000Z"],
  ["America/New_York", "2024-03-01T05:00:00.000Z", "2024-04-01T04:00:00.000Z"],
  ["America/New_York", "2024-11-01T04:00:00.000Z", "2024-12-01T05:00:00.000Z"],
])("partitions adjacent local months in %s from %s", (zone, start, end) => {
  const context = { now: DateTime.makeUnsafe(end), timeZone: IanaTimeZone.make(zone) };
  const previous = resolveDashboardPeriod({ ...context, period: "last-month" });
  const current = resolveDashboardPeriod({ ...context, period: "this-month" });

  expect(DateTime.formatIso(previous.from)).toBe(start);
  expect(DateTime.formatIso(previous.toExclusive)).toBe(end);
  expect(DateTime.formatIso(current.from)).toBe(end);
});

it.each([
  {
    zone: "America/Asuncion",
    date: "2023-10-10",
    period: "this-month",
    start: "2023-10-01T04:00:00.000Z",
    end: "2023-11-01T03:00:00.000Z",
  },
  {
    zone: "America/Asuncion",
    date: "2023-10-10",
    period: "last-month",
    start: "2023-09-01T04:00:00.000Z",
    end: "2023-10-01T04:00:00.000Z",
  },
  {
    zone: "America/Santiago",
    date: "2024-09-08",
    period: "last-7-days",
    start: "2024-09-02T04:00:00.000Z",
    end: "2024-09-09T03:00:00.000Z",
  },
  {
    zone: "America/Santiago",
    date: "2024-09-08",
    period: "last-30-days",
    start: "2024-08-10T04:00:00.000Z",
    end: "2024-09-09T03:00:00.000Z",
  },
  {
    zone: "Australia/Lord_Howe",
    date: "2024-10-06",
    period: "this-week",
    start: "2024-09-29T13:30:00.000Z",
    end: "2024-10-06T13:00:00.000Z",
  },
  {
    zone: "Australia/Lord_Howe",
    date: "2024-10-07",
    period: "last-week",
    start: "2024-09-29T13:30:00.000Z",
    end: "2024-10-06T13:00:00.000Z",
  },
  {
    zone: "Pacific/Apia",
    date: "2011-12-31",
    period: "last-7-days",
    start: "2011-12-25T10:00:00.000Z",
    end: "2011-12-31T10:00:00.000Z",
  },
  {
    zone: "America/Havana",
    date: "2020-11-01",
    period: "this-month",
    start: "2020-11-01T04:00:00.000Z",
    end: "2020-12-01T05:00:00.000Z",
  },
] as const)(
  "resolves each boundary independently in $zone on $date for $period",
  ({ zone, date, period, start, end }) => {
    const now = DateTime.makeUnsafe(date + "T09:00:00Z");
    const applied = resolveDashboardPeriod({ now, period, timeZone: IanaTimeZone.make(zone) });

    expect(DateTime.formatIso(applied.from)).toBe(start);
    expect(DateTime.formatIso(applied.toExclusive)).toBe(end);
  }
);
