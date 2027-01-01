import { expect, it } from "@effect/vitest";
import { DateTime } from "effect";
import { calculateWebSessionDeadlines, renewWebSessionIdleDeadline } from "./decisions.pure";

const at = (iso: string): DateTime.Utc => DateTime.makeUnsafe(iso);

it("makes a new WebSession fresh for ten minutes, idle for thirty days and hard for ninety", () => {
  const deadlines = calculateWebSessionDeadlines(at("2026-01-01T00:00:00Z"));

  expect({
    freshUntil: DateTime.formatIso(deadlines.freshUntil),
    idleExpiresAt: DateTime.formatIso(deadlines.idleExpiresAt),
    hardExpiresAt: DateTime.formatIso(deadlines.hardExpiresAt),
  }).toStrictEqual({
    freshUntil: "2026-01-01T00:10:00.000Z",
    idleExpiresAt: "2026-01-31T00:00:00.000Z",
    hardExpiresAt: "2026-04-01T00:00:00.000Z",
  });
});

it.each([
  ["2026-01-10T00:00:00Z", "2026-02-01T00:00:00Z", "2026-02-09T00:00:00.000Z"],
  ["2026-01-01T00:00:00Z", "2026-02-15T00:00:00Z", "2026-02-15T00:00:00.000Z"],
  ["2026-03-20T00:00:00Z", "2026-03-25T00:00:00Z", "2026-04-01T00:00:00.000Z"],
])(
  "moves the idle deadline thirty days after use at %s, never back and never past the hard deadline",
  (usedAt, currentIdleExpiresAt, expected) => {
    expect(
      DateTime.formatIso(
        renewWebSessionIdleDeadline({
          usedAt: at(usedAt),
          currentIdleExpiresAt: at(currentIdleExpiresAt),
          hardExpiresAt: at("2026-04-01T00:00:00Z"),
        })
      )
    ).toBe(expected);
  }
);
