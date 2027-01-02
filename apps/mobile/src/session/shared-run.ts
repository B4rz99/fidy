import { Effect, Equal, Fiber, FiberMap, Option, type Scope } from "effect";

export type SharedRun<Key extends object, Value, Failure> = (
  key: Key,
  effect: Effect.Effect<Value, Failure>
) => Effect.Effect<Value, Failure>;

export const sharingRuns = <Key extends object, Value, Failure>(): Effect.Effect<
  SharedRun<Key, Value, Failure>,
  never,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const running = yield* FiberMap.make<Key, Value, Failure>();
    const start = yield* FiberMap.runtime(running)();

    return (key, effect) =>
      Effect.suspend(() =>
        running.pipe(
          FiberMap.getUnsafe(Equal.byReferenceUnsafe(key)),
          Option.getOrElse(() => start(key, effect)),
          Fiber.join
        )
      );
  });
