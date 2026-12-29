import { expect, it } from "@effect/vitest";
import { Context, Deferred, Effect, Exit, Fiber } from "effect";
import { exitOnAbort } from "./exit-on-abort";

class Caller extends Context.Service<Caller, { readonly name: string }>()(
  "@fidy/server/agent/internal/exit-on-abort.test/Caller"
) {}

const makeAbortController = (): AbortController => new AbortController();

it.effect("returns the success of work run with the caller's services as an exit", () =>
  Effect.gen(function* () {
    const work = Effect.map(Caller, ({ name }) => `hola ${name}`);

    const exit = yield* exitOnAbort(work, makeAbortController().signal).pipe(
      Effect.provideService(Caller, { name: "Ana" })
    );

    expect(exit).toStrictEqual(Exit.succeed("hola Ana"));
  })
);

it.effect("interrupts running work on abort and yields only after its resources close", () =>
  Effect.gen(function* () {
    const controller = makeAbortController();
    const started = yield* Deferred.make<void>();
    const closing = yield* Deferred.make<void>();
    const closed = yield* Deferred.make<void>();
    const events: Array<string> = [];

    const work = Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
      Deferred.succeed(closing, undefined).pipe(
        Effect.andThen(Deferred.await(closed)),
        Effect.andThen(Effect.sync(() => events.push("resources closed")))
      )
    ).pipe(Effect.andThen(Effect.never), Effect.scoped);

    const running = yield* exitOnAbort(work, controller.signal).pipe(
      Effect.tap(() => Effect.sync(() => events.push("exit returned"))),
      Effect.forkChild({ startImmediately: true })
    );

    yield* Deferred.await(started);
    controller.abort();
    yield* Deferred.await(closing);
    yield* Effect.yieldNow;
    yield* Deferred.succeed(closed, undefined);
    const exit = yield* Fiber.join(running);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(events).toEqual(["resources closed", "exit returned"]);
  })
);

it.effect("never starts work whose signal is already aborted", () =>
  Effect.gen(function* () {
    const events: Array<string> = [];

    const exit = yield* exitOnAbort(
      Effect.sync(() => events.push("started")),
      AbortSignal.abort()
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(events).toEqual([]);
  })
);
