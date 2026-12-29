import { it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { expect, vi } from "vitest";
import { leaseNativeReader } from "./native-reader";

const leased = Effect.sync(() => {
  const cancelling = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();

  const cancelStream = vi.fn(() => {
    cancelling.resolve();

    return settled.promise;
  });

  const releaseLease = vi.fn();
  const stream = new ReadableStream({ cancel: cancelStream });
  const lease = leaseNativeReader({ reader: stream.getReader(), releaseLease });

  return { stream, lease, cancelStream, cancelling: cancelling.promise, settled, releaseLease };
});

it.effect("releases a finished reader once, whatever is called after it", () =>
  Effect.gen(function* () {
    const { stream, lease, releaseLease } = yield* leased;
    lease.finish();
    expect(stream.locked).toBe(false);
    lease.finish();
    yield* Effect.tryPromise(() => lease.cancel());
    expect(releaseLease).toHaveBeenCalledOnce();
  })
);

it.effect("holds the lease through one shared cancellation", () =>
  Effect.gen(function* () {
    const { stream, lease, cancelStream, cancelling, settled, releaseLease } = yield* leased;
    const cancellation = lease.cancel();
    expect(lease.cancel()).toBe(cancellation);
    yield* Effect.tryPromise(() => cancelling);
    lease.finish();
    expect(stream.locked).toBe(true);
    expect(releaseLease).not.toHaveBeenCalled();
    settled.resolve();
    yield* Effect.tryPromise(() => cancellation);
    expect(lease.cancel()).toBe(cancellation);
    expect(stream.locked).toBe(false);
    expect(cancelStream).toHaveBeenCalledOnce();
    expect(releaseLease).toHaveBeenCalledOnce();
  })
);

it.effect("reports a rejected cancellation and still releases the reader once", () =>
  Effect.gen(function* () {
    const { stream, lease, settled, releaseLease } = yield* leased;
    const failure = new Error("cancel refused");
    settled.reject(failure);

    const exit = yield* Effect.tryPromise({
      try: () => lease.cancel(),
      catch: (cause) => ({ same: cause === failure }),
    }).pipe(Effect.exit);

    lease.finish();
    expect(exit).toStrictEqual(Exit.fail({ same: true }));
    expect(stream.locked).toBe(false);
    expect(releaseLease).toHaveBeenCalledOnce();
  })
);
