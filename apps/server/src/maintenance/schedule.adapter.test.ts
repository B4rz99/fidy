import { it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Option } from "effect";
import { expect } from "vitest";
import type { TelemetryWorkRecord } from "~/observability/declarations";
import { makeWorkerTelemetry, observeWorkerExecution } from "~/runtime/telemetry/telemetry";
import { executeDueSchedule, executeSchedule } from "./maintenance";
import { type ScheduledActivity, ScheduledWorkFailed } from "./maintenance-contract";

const release = "0123456789abcdef0123456789abcdef01234567";

const failed = Exit.fail(new ScheduledWorkFailed({ cause: Option.none() }));

const observed = <E>(
  records: TelemetryWorkRecord[],
  activities: ReadonlyArray<ScheduledActivity<E>>
): Effect.Effect<void, ScheduledWorkFailed> =>
  executeSchedule(activities).pipe(
    observeWorkerExecution({
      environment: { RELEASE_GIT_SHA: release },
      telemetry: makeWorkerTelemetry((record) => records.push(record)),
      operation: "worker.core.scheduled",
    })
  );

const declared = [
  "audit.retention",
  "async.health",
  "ingestion.mediaRetention",
  "dashboard.projectionRepair",
  "emailReplacement.dispatch",
  "billing.cancellation.dispatch",
] as const;

it.effect.each([
  { minute: 1, due: ["async.health"] },
  { minute: 5, due: ["async.health", "emailReplacement.dispatch"] },
  {
    minute: 15,
    due: [
      "async.health",
      "dashboard.projectionRepair",
      "emailReplacement.dispatch",
      "billing.cancellation.dispatch",
    ],
  },
  { minute: 60, due: declared.slice(1) },
  { minute: 1_439, due: ["async.health"] },
  { minute: 1_440, due: declared },
])("runs only the activities due at minute $minute, in declaration order", ({ minute, due }) =>
  Effect.gen(function* () {
    const ran: string[] = [];

    yield* executeDueSchedule({
      nowEpochMs: minute * 60_000 + 5_000,
      activities: declared.map((operation) => ({
        operation,
        work: Effect.sync(() => ran.push(operation)),
      })),
    });
    expect(ran).toEqual(due);
  })
);

it.effect("reports each failed activity without private detail and still runs the later ones", () =>
  Effect.gen(function* () {
    const logs: unknown[] = [];
    const records: TelemetryWorkRecord[] = [];
    let later = 0;

    const logger = Logger.make(({ message, cause }) => {
      logs.push({ message, reasons: cause.reasons.length });
    });

    const exit = yield* observed(records, [
      { operation: "async.health", work: Effect.fail("private failure") },
      { operation: "consent.sweep", work: Effect.die(new Error("private defect")) },
      { operation: "audit.retention", work: Effect.sync(() => (later += 1)) },
    ]).pipe(Effect.exit, Effect.provideService(Logger.CurrentLoggers, new Set([logger])));

    expect(exit).toStrictEqual(failed);
    expect(later).toBe(1);
    expect(logs).toEqual(
      ["async.health", "consent.sweep"].map((operation) => ({
        message: [{ component: "scheduled-work", operation, outcome: "failed" }],
        reasons: 0,
      }))
    );
    expect(records).toEqual([
      {
        release,
        operation: "worker.core.scheduled",
        provider: "cloudflare-workers",
        outcome: "failed",
        attempt: 1,
        latencyMilliseconds: 0,
        traceId: records[0]?.traceId,
        spanId: records[0]?.spanId,
      },
    ]);
    expect(records[0]?.traceId).toMatch(/^[0-9a-f]{32}$/u);
    expect(records[0]?.spanId).toMatch(/^[0-9a-f]{16}$/u);
  })
);

it.effect("cleans up the interrupted activity and starts no later one", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const records: TelemetryWorkRecord[] = [];
    const started = yield* Deferred.make<void>();

    const interruptedDuring = (
      work: Effect.Effect<void>
    ): Effect.Effect<void, ScheduledWorkFailed> =>
      observed(records, [
        {
          operation: "async.health",
          work: Effect.ensuring(
            work,
            Effect.sync(() => events.push("cleaned"))
          ),
        },
        { operation: "audit.retention", work: Effect.sync(() => events.push("later")) },
      ]);

    const running = yield* Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      interruptedDuring,
      Effect.forkChild
    );

    yield* Deferred.await(started);
    yield* Fiber.interrupt(running);
    const itself = yield* Effect.interrupt.pipe(interruptedDuring, Effect.exit);

    expect(Exit.isFailure(itself) && Cause.hasInterruptsOnly(itself.cause)).toBe(true);
    expect(events).toEqual(["cleaned", "cleaned"]);
    expect(records.map(({ outcome }) => outcome)).toEqual(["interrupted", "interrupted"]);
  })
);

it.effect("succeeds on the next run of a schedule that failed once", () =>
  Effect.gen(function* () {
    let runs = 0;

    const schedule = executeSchedule([
      {
        operation: "async.health",
        work: Effect.suspend(() => (++runs === 1 ? Effect.fail("offline") : Effect.void)),
      },
    ]);

    expect(yield* Effect.exit(schedule)).toStrictEqual(failed);
    expect(yield* Effect.exit(schedule)).toStrictEqual(Exit.void);
  })
);
