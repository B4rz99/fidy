import { expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  TelemetryAttempt,
  TelemetryGitRevision,
  type TelemetryService,
  type TelemetryWorkOptions,
  type TelemetryWorkRecord,
  type TelemetryWorkSuccess,
} from "./declarations";
import { DisabledTelemetryResource, makeTelemetryService } from "./operations";

const options: TelemetryWorkOptions<unknown> = {
  descriptor: {
    release: TelemetryGitRevision.make("0123456789abcdef0123456789abcdef01234567"),
    operation: "provider.request",
    provider: Option.some("wompi"),
    attempt: TelemetryAttempt.make(2),
  },
  projectSuccess: () => ({ outcome: "rejected", statusClass: Option.some("4xx") }),
};

const serviceExporting = (exportWork: (record: TelemetryWorkRecord) => void): TelemetryService =>
  makeTelemetryService({ ...DisabledTelemetryResource.adapter, exportWork });

it.effect("exports exactly the closed facts of observed work and returns its result", () =>
  Effect.gen(function* () {
    const records: Array<TelemetryWorkRecord> = [];
    const telemetry = serviceExporting((record) => records.push(record));

    yield* TestClock.adjust("1 second");

    const fiber = yield* Effect.forkChild(
      telemetry.observeWork(options, Effect.as(Effect.sleep("250 millis"), "private result"))
    );

    yield* TestClock.adjust("250 millis");

    expect(yield* Fiber.join(fiber)).toBe("private result");
    expect(records).toStrictEqual([
      {
        release: "0123456789abcdef0123456789abcdef01234567",
        operation: "provider.request",
        provider: "wompi",
        statusClass: "4xx",
        outcome: "rejected",
        attempt: 2,
        latencyMilliseconds: 250,
      },
    ]);
  })
);

it.effect.each<readonly [string, string, Cause.Cause<string | Cause.TimeoutError>]>([
  ["a failure", "failed", Cause.fail("private")],
  ["an interruption", "interrupted", Cause.interrupt(1)],
  ["a timeout error", "failed", Cause.fail(new Cause.TimeoutError())],
  [
    "a failure mixed with an interruption",
    "failed",
    Cause.combine(Cause.fail("private"), Cause.interrupt(1)),
  ],
])("keeps the exit of %s and exports it once as %s", ([, outcome, cause]) =>
  Effect.gen(function* () {
    const outcomes: Array<string> = [];
    const telemetry = serviceExporting((record) => outcomes.push(record.outcome));
    const exit = yield* Effect.exit(telemetry.observeWork(options, Effect.failCause(cause)));

    expect(exit).toStrictEqual(Exit.failCause(cause));
    expect(outcomes).toEqual([outcome]);
  })
);

it.effect.each([
  Exit.succeed("done"),
  Cause.fail("refused").pipe(Cause.combine(Cause.die("broken")), Exit.failCause),
])("calls a throwing exporter once and keeps %s", (exit) =>
  Effect.gen(function* () {
    let calls = 0;

    const telemetry = serviceExporting(() => {
      calls += 1;
      throw new Error("exporter");
    });

    expect(yield* Effect.exit(telemetry.observeWork(options, exit))).toStrictEqual(exit);
    expect(calls).toBe(1);
  })
);

it.effect.each<readonly [string, TelemetryWorkOptions<unknown>["projectSuccess"]]>([
  [
    "leaves the closed outcomes",
    (): TelemetryWorkSuccess =>
      Object.assign(options.projectSuccess("done"), { outcome: "private outcome" }),
  ],
  [
    "throws",
    (): never => {
      throw new Error("projection");
    },
  ],
])("runs the work once and exports nothing when its projection %s", ([, projectSuccess]) =>
  Effect.gen(function* () {
    const records: Array<TelemetryWorkRecord> = [];
    let runs = 0;
    const telemetry = serviceExporting((record) => records.push(record));
    const work = Effect.sync(() => (runs += 1));

    expect(yield* telemetry.observeWork({ ...options, projectSuccess }, work)).toBe(1);
    expect(runs).toBe(1);
    expect(records).toEqual([]);
  })
);
