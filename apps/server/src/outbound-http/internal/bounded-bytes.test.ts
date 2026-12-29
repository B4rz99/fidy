import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { BoundedBytesExceeded, collectBoundedBytes } from "./bounded-bytes";

it.effect("joins fragments in order up to exactly the limit", () =>
  Effect.gen(function* () {
    const expected = Uint8Array.from({ length: 8_192 }, (_, index) => index % 251);

    const fragments = Array.from({ length: 4_096 }, (_, index) => [
      expected.slice(index * 2, index * 2 + 2),
      new Uint8Array(0),
    ]).flat();

    expect(yield* collectBoundedBytes(Stream.fromIterable(fragments), 8_192)).toStrictEqual(
      expected
    );
  })
);

it.effect("stops pulling at the first chunk that passes the limit", () =>
  Effect.gen(function* () {
    let pulled = 0;

    const chunks = Stream.fromIterable([2, 2, 1]).pipe(
      Stream.mapEffect((length) =>
        Effect.sync(() => {
          pulled += 1;

          return new Uint8Array(length);
        })
      )
    );

    expect(yield* Effect.flip(collectBoundedBytes(chunks, 3))).toStrictEqual(
      new BoundedBytesExceeded({ maximumBytes: 3 })
    );
    expect(pulled).toBe(2);
  })
);

it.effect("releases the stream when collection is interrupted", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let released = false;

    const stream = Stream.fromEffect(
      Effect.sync(() => {
        Deferred.doneUnsafe(started, Effect.void);
      }).pipe(Effect.andThen(Effect.never))
    ).pipe(
      Stream.ensuring(
        Effect.sync(() => {
          released = true;
        })
      )
    );

    const fiber = yield* Effect.forkChild(collectBoundedBytes(stream, 3));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);

    expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
    expect(released).toBe(true);
  })
);
