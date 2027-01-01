import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { expect } from "vitest";
import { recoverUserWork } from "./user-store";

type Attempts = Readonly<{ attempted: number; failed: number }>;

type Run = Readonly<{
  events: ReadonlyArray<string>;
  family: (name: string) => Effect.Effect<Attempts>;
}>;

const openRun = (): Run => {
  const events: Array<string> = [];

  return {
    events,
    family: (name) =>
      Effect.sync(() => {
        events.push(name);

        return { attempted: 1, failed: 0 };
      }),
  };
};

it.effect("delivers Notices only once every other family of the alarm run settled", () =>
  Effect.gen(function* () {
    const { events, family } = openRun();
    const othersSettled = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const run = yield* recoverUserWork({
      families: [
        Deferred.await(release).pipe(Effect.andThen(family("staging"))),
        family("first"),
        family("second"),
      ],
      notices: family("notices"),
      hosted: family("hosted").pipe(Effect.tap(Deferred.succeed(othersSettled, undefined))),
      timeoutMs: 5000,
    }).pipe(Effect.forkChild);

    yield* Deferred.await(othersSettled);
    expect(events).toEqual(["first", "second", "hosted"]);
    yield* Deferred.succeed(release, undefined);

    expect(yield* Fiber.join(run)).toEqual({ failedFamilies: 0, attempted: 5, failedOffers: 0 });
    expect(events.slice(-2)).toEqual(["staging", "notices"]);
  })
);

it.effect("delivers Notices even when a staging family of the alarm run fails", () =>
  Effect.gen(function* () {
    const { events, family } = openRun();

    const result = yield* recoverUserWork({
      families: [Effect.fail("unavailable" as const), family("staging")],
      notices: family("notices"),
      hosted: family("hosted"),
      timeoutMs: 5000,
    });

    expect(result).toEqual({ failedFamilies: 1, attempted: 3, failedOffers: 0 });
    expect(events).toEqual(["staging", "hosted", "notices"]);
  })
);
