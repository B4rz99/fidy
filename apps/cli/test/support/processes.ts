import { Effect, Layer } from "effect";
import { ChildProcessSpawner } from "effect/process";

export const refusingSpawner = ChildProcessSpawner.make(() => Effect.die("unexpected process"));

export const processFree = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, refusingSpawner);
