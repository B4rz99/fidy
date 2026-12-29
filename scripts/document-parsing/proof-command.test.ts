import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, vi } from "vitest";
import { readProofOutput, runProofCommand, stopProofProcess } from "./proof-command";

const outputMarker = "output-marker";

const terminated: unknown = expect.objectContaining({ signalCode: "SIGTERM" });

afterEach(() => {
  vi.restoreAllMocks();
});

it.effect("returns the output of a command that exits with a failure", () =>
  Effect.gen(function* () {
    const script = "printf 'año'; printf 'aviso' >&2; exit 3";

    expect(yield* runProofCommand(["sh", "-c", script])).toEqual({
      stdout: "año",
      stderr: "aviso",
      exitCode: 3,
    });
  })
);

it.effect("reads 1 MiB of output", () =>
  Effect.gen(function* () {
    const largest = "x".repeat(1_048_576);
    expect(yield* readProofOutput(new Blob([largest]).stream())).toBe(largest);
  })
);

it.effect("stops a command that writes more than 1 MiB without showing its output", () =>
  Effect.gen(function* () {
    const spawn = vi.spyOn(Bun, "spawn");
    const script = `yes ${outputMarker} | head -c 1048577; exec sleep 60`;
    const failure = yield* Effect.flip(runProofCommand(["sh", "-c", script]));

    expect(failure).toMatchObject({ name: "ProofCommandFailed", reason: "output" });
    expect(Bun.inspect(failure, { depth: 20 })).not.toContain(outputMarker);
    expect(spawn).toHaveReturnedWith(terminated);
  })
);

it.effect("terminates an interrupted command before the interruption ends", () =>
  Effect.gen(function* () {
    const spawn = vi.spyOn(Bun, "spawn");

    const running = yield* runProofCommand(["sleep", "60"]).pipe(
      Effect.forkChild({ startImmediately: true })
    );

    yield* Fiber.interrupt(running);

    expect(spawn).toHaveReturnedWith(terminated);
  })
);

it.effect("kills a process that ignores SIGTERM after 2 seconds", () =>
  Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.spawn(["sh", "-c", "trap '' TERM; echo ready; exec sleep 60"], { stdout: "pipe" })
      ),
      (spawned) => Effect.sync(() => spawned.kill("SIGKILL"))
    );

    yield* Effect.tryPromise(() => child.stdout.getReader().read());
    const stopping = yield* Effect.forkChild(stopProofProcess(child));
    yield* TestClock.adjust("1999 millis");
    expect([child.signalCode, stopping.pollUnsafe()]).toEqual([null, undefined]);
    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(stopping);

    expect(child.signalCode).toBe("SIGKILL");
  })
);
