import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Exit } from "effect";
import { Unavailable } from "~/public-http/declarations";
import type { CurrentUserResponse } from "./declarations";
import { UserId } from "./model.pure";
import { prepareCurrentUser, prepareSelectedCurrentUser } from "./operations";

const userId = UserId.make("5d3c1b9e-7f2a-4c8d-9e1f-2a3b4c5d6e7f");

const otherUserId = UserId.make("8a7b6c5d-4e3f-4a1b-8c9d-0e1f2a3b4c5d");

const createdAtMs = Date.parse("2026-06-01T11:00:00Z");

const startedAtMs = Date.parse("2026-06-01T12:00:00Z");

const row = {
  id: userId,
  service_market: "CO",
  locale: "es-CO",
  time_zone: "Asia/Tokyo",
  created_at_ms: createdAtMs,
  started_at_ms: startedAtMs,
  ends_at_ms: startedAtMs + 168 * 3_600_000,
};

const unavailable = Exit.fail(
  Unavailable.make({
    error: { code: "unavailable", message: "User data is temporarily unavailable. Retry later." },
    next: [],
  })
);

const decodeSelected = (
  rows: ReadonlyArray<unknown>
): Effect.Effect<CurrentUserResponse, Unavailable> =>
  prepareSelectedCurrentUser({ sql: "SELECT ? AS userId", params: [userId] }).decode(rows);

const decodeCurrent = (
  subject: UserId,
  rows: ReadonlyArray<unknown>
): Effect.Effect<CurrentUserResponse, Unavailable> =>
  prepareCurrentUser(subject).pipe(Effect.flatMap((read) => read.decode(rows)));

it.effect("decodes a selected row into the User with its own times and no next", () =>
  Effect.gen(function* () {
    const { data, next } = yield* decodeSelected([row]);

    expect({
      ...data,
      createdAt: DateTime.toEpochMillis(data.createdAt),
      trialPeriod: [
        DateTime.formatIso(data.trialPeriod.startedAt),
        DateTime.formatIso(data.trialPeriod.endsAt),
      ],
      next,
    }).toStrictEqual({
      id: userId,
      serviceMarket: "CO",
      locale: "es-CO",
      timeZone: "Asia/Tokyo",
      createdAt: createdAtMs,
      trialPeriod: ["2026-06-01T12:00:00.000Z", "2026-06-08T12:00:00.000Z"],
      next: [],
    });
  })
);

it.effect("reads the current User only from the resolved User's row", () =>
  Effect.gen(function* () {
    expect(yield* Effect.exit(decodeCurrent(otherUserId, [row]))).toStrictEqual(unavailable);
    expect((yield* decodeCurrent(userId, [row])).data.id).toBe(userId);
  })
);

it.effect("fails as unavailable instead of returning a partial profile", () =>
  Effect.gen(function* () {
    const refusals = [[], [{ ...row, locale: "en-US" }], [{ ...row, ends_at_ms: null }]];

    const exits = yield* Effect.forEach(refusals, (rows) =>
      Effect.all([Effect.exit(decodeCurrent(userId, rows)), Effect.exit(decodeSelected(rows))])
    );

    const invalidId = UserId.make("not-a-user", { disableChecks: true });

    expect(exits.flat()).toStrictEqual(Array.from({ length: 6 }, () => unavailable));
    expect(yield* Effect.exit(decodeCurrent(invalidId, [{ ...row, id: invalidId }]))).toStrictEqual(
      unavailable
    );
  })
);
