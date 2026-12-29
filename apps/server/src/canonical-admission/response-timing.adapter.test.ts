import { it } from "@effect/vitest";
import { Duration, Effect, Option } from "effect";
import { expect } from "vitest";
import {
  appendSnapshotTimings,
  reportedSqlDuration,
} from "~/canonical-admission/internal/response-timing";

it("reports the summed SQL duration only when every statement measured one", () => {
  const measured = { timings: { sql_duration_ms: 1.25 } };

  expect(
    Option.getOrNull(reportedSqlDuration([measured, { timings: { sql_duration_ms: 2.5 } }]))
  ).toBe(3.75);
  expect(Option.getOrNull(reportedSqlDuration([{ timings: { sql_duration_ms: 0 } }]))).toBe(0);
  expect(Option.isNone(reportedSqlDuration([]))).toBe(true);

  for (const invalid of [
    {},
    { timings: {} },
    ...[-1, Number.NaN, Number.POSITIVE_INFINITY, "1"].map((sql_duration_ms) => ({
      timings: { sql_duration_ms },
    })),
  ]) {
    expect(Option.isNone(reportedSqlDuration([measured, invalid])), JSON.stringify(invalid)).toBe(
      true
    );
  }
});

it.effect.each([
  { sql: Option.none<number>(), phase: "" },
  { sql: Option.some(0), phase: ", canonical-sql;dur=0.000" },
  { sql: Option.some(1.5), phase: ", canonical-sql;dur=1.500" },
])("appends the timing phases to an otherwise unchanged response$phase", ({ sql, phase }) =>
  Effect.gen(function* () {
    const response = appendSnapshotTimings({
      response: new Response("retained", {
        status: 201,
        headers: { "server-timing": "edge;dur=1", "x-retained": "yes" },
      }),
      duration: Duration.millis(10.75),
      timings: { storage: 4.25, presentation: 2, sql },
    });

    expect(response.headers.get("server-timing")).toBe(
      `edge;dur=1, canonical-total;dur=10.750, canonical-storage;dur=4.250, canonical-present;dur=2.000, canonical-other;dur=4.500${phase}`
    );
    expect(response.status).toBe(201);
    expect(response.headers.get("x-retained")).toBe("yes");
    expect(yield* Effect.tryPromise(() => response.text())).toBe("retained");
  })
);
