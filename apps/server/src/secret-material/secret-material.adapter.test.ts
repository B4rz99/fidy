import { it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, PlatformError, Redacted } from "effect";
import { Hex } from "effect/encoding";
import { expect, vi } from "vitest";
import { digestBytes, newId, newSecret, secretDigest } from "./secret-material";

const bytes = new TextEncoder().encode("abc");

const value = Redacted.make("abc");

it.effect("digests bytes with SHA-256 and binds a secret to its purpose", () =>
  Effect.gen(function* () {
    expect(Hex.encode(yield* digestBytes(bytes))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    const pat = Hex.encode(yield* secretDigest({ purpose: "pat", value }));
    expect(pat).toBe("7ed5b8c2a16492bc2548488a50dd9cc33e93bf4523ee3b12578ae9538dac884c");
    expect(Hex.encode(yield* secretDigest({ purpose: "session", value }))).not.toBe(pat);
  })
);

it.effect("makes identities and secrets without the digest service, whose failure is typed", () =>
  Effect.gen(function* () {
    const digest = vi
      .spyOn(crypto.subtle, "digest")
      .mockRejectedValue(new Error("digest unavailable"));

    expect(newId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    );
    const [first, second] = yield* Effect.all([newSecret, newSecret]);
    expect(Redacted.value(first)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Redacted.value(second)).not.toBe(Redacted.value(first));
    expect(digest).not.toHaveBeenCalled();

    const failures = yield* Effect.all([
      Effect.flip(digestBytes(bytes)),
      Effect.flip(secretDigest({ purpose: "pat", value })),
    ]);

    expect(failures).toEqual([
      expect.any(PlatformError.PlatformError),
      expect.any(PlatformError.PlatformError),
    ]);
  })
);

it.effect("interrupts a pending digest", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();

    vi.spyOn(crypto.subtle, "digest").mockImplementation(() => {
      Deferred.doneUnsafe(started, Effect.void);

      return Promise.withResolvers<ArrayBuffer>().promise;
    });

    const fiber = yield* Effect.forkScoped(digestBytes(bytes));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  })
);
