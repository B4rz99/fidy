import { it } from "@effect/vitest";
import { type Cause, Effect, Logger, Option } from "effect";
import { expect } from "vitest";
import type {
  AlertSignal,
  CoreRejectionBoundary,
  OperationalSeverity,
  PendingSignal,
} from "./operational-health-contract";
import {
  completeCanary,
  observeNativePending,
  operationalSeverity,
  receiveCanary,
  sendCanary,
} from "./operational-health";
import { coreRejectionObserver } from "./operational-health-runtime";

const pending = (changes: Partial<PendingSignal> = {}): PendingSignal => ({
  component: "async-health",
  operation: "browserPairing",
  state: "attention",
  sampledRejectedEmailWork: 0,
  rejectionSampleLimited: false,
  sampledPending: 1,
  sampleLimited: false,
  oldestPendingAgeMilliseconds: 0,
  expiredUndelivered: 0,
  failedWorkflows: 0,
  unavailableWorkflows: 0,
  ...changes,
});

const backlog = (operation: "deadLetters" | "statementQueue", count: number): AlertSignal => ({
  component: "async-health",
  operation,
  state: count > 0 ? "attention" : "healthy",
  backlogCount: count,
  backlogBytes: count,
});

const overdue = (age: number): AlertSignal => ({
  component: "async-health",
  operation: "retention",
  state: "attention",
  sampledOverdue: 1,
  sampleLimited: false,
  oldestOverdueAgeMilliseconds: age,
});

const severities: ReadonlyArray<readonly [string, AlertSignal, OperationalSeverity]> = [
  ["work ten minutes old", pending({ oldestPendingAgeMilliseconds: 600_000 }), "critical"],
  [
    "work just under ten minutes old",
    pending({ oldestPendingAgeMilliseconds: 599_999 }),
    "warning",
  ],
  ["work two minutes old", pending({ oldestPendingAgeMilliseconds: 120_000 }), "warning"],
  ["work just under two minutes old", pending({ oldestPendingAgeMilliseconds: 119_999 }), "none"],
  ["expired undelivered work", pending({ expiredUndelivered: 1 }), "critical"],
  ["a failed Workflow", pending({ failedWorkflows: 1 }), "critical"],
  ["an unavailable Workflow", pending({ unavailableWorkflows: 1 }), "warning"],
  ["one rejected email", pending({ sampledRejectedEmailWork: 1 }), "none"],
  ["four rejected emails", pending({ sampledRejectedEmailWork: 4 }), "none"],
  ["five rejected emails", pending({ sampledRejectedEmailWork: 5 }), "warning"],
  [
    "an unavailable measurement",
    { component: "async-health", operation: "billing", state: "unavailable" },
    "warning",
  ],
  ["one dead letter", backlog("deadLetters", 1), "critical"],
  ["no dead letters", backlog("deadLetters", 0), "none"],
  ["99 waiting messages", backlog("statementQueue", 99), "none"],
  ["100 waiting messages", backlog("statementQueue", 100), "warning"],
  ["150 waiting messages", backlog("statementQueue", 150), "warning"],
  ["1,000 waiting messages", backlog("statementQueue", 1000), "critical"],
  ["statement bytes a day overdue", overdue(86_400_000), "critical"],
  ["statement bytes just under a day overdue", overdue(86_399_999), "warning"],
  ["statement bytes just under an hour overdue", overdue(3_599_999), "none"],
];

it.each(severities)("rates %s", (_name, signal, severity) => {
  expect(operationalSeverity(signal)).toBe(severity);
});

type Entry = Readonly<{ message: unknown; level: string; reasons: number }>;

const recordingLogger = (entries: Array<Entry>): Logger.Logger<unknown, void> =>
  Logger.make(({ message, logLevel, cause }) => {
    entries.push({ message, level: logLevel, reasons: cause.reasons.length });
  });

it.effect.each([
  ["errored", "critical", 1, 0],
  ["unknown", "warning", 0, 1],
  ["running", "warning", 0, 0],
] as const)(
  "reports two-minute-old work whose Workflow is %s as %s",
  ([status, severity, failedWorkflows, unavailableWorkflows]) =>
    Effect.gen(function* () {
      const entries: Array<Entry> = [];

      const workflow = Option.some({
        get: () => Promise.resolve({ status: () => Promise.resolve({ status }) }),
      });

      yield* observeNativePending(
        [{ id: "proactivity-user-stale", created: 1_000, deadline: Option.none() }],
        workflow,
        121_000
      ).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([recordingLogger(entries)])));

      expect(entries).toEqual([
        {
          level: "Warn",
          reasons: 0,
          message: [
            expect.objectContaining({
              operation: "proactivity",
              state: "attention",
              severity,
              failedWorkflows,
              unavailableWorkflows,
            }),
          ],
        },
      ]);
    })
);

const now = 1_000_000;

it.each([
  ["without a version", { sentAtMs: now }],
  ["with a fractional time", { version: 1, sentAtMs: now - 0.5 }],
  ["from the future", { version: 1, sentAtMs: now + 1 }],
  ["more than ten minutes old", { version: 1, sentAtMs: now - 600_001 }],
])("refuses a canary %s before creating a Workflow and on completion", (_name, payload) => {
  const created: Array<unknown> = [];

  const workflow = {
    create: (input: unknown): Promise<void> => {
      created.push(input);

      return Promise.resolve();
    },
    get: (): Promise<never> => Promise.reject(new Error("No Workflow")),
  };

  return Promise.all([
    expect(receiveCanary({ workflow, payload, now })).rejects.toThrow("Invalid operational canary"),
    expect(completeCanary({ payload, now })).rejects.toThrow("Invalid operational canary"),
  ]).then(() => {
    expect(created).toEqual([]);
  });
});

it.effect.each([
  [now, "operational-canary-3"],
  [now - 600_000, "operational-canary-1"],
] as const)("accepts a canary sent at %i as %s and completes it", ([sentAtMs, id]) =>
  Effect.gen(function* () {
    const created: Array<unknown> = [];
    const payload = { version: 1, sentAtMs };

    const workflow = {
      create: (input: unknown): Promise<void> => {
        created.push(input);

        return Promise.resolve();
      },
      get: (): Promise<never> => Promise.reject(new Error("No Workflow")),
    };

    yield* Effect.tryPromise(() => receiveCanary({ workflow, payload, now }));
    yield* Effect.tryPromise(() => completeCanary({ payload, now }));
    expect(created).toEqual([{ id, params: payload }]);
  })
);

it.effect("publishes one canary in the first minute of each five-minute period", () =>
  Effect.gen(function* () {
    const sent: Array<unknown> = [];
    const metrics = { backlogCount: 0, backlogBytes: 0 };

    const queue: Pick<Queue, "send"> = {
      send: (body) => {
        sent.push(body);

        return Promise.resolve({ metadata: { metrics } });
      },
    };

    const tick = (at: number): Effect.Effect<void, Cause.UnknownError> =>
      Effect.tryPromise(() => sendCanary({ queue, now: at, signal: new AbortController().signal }));

    yield* Effect.forEach([359_999, 360_000, 420_000, 480_000, 599_999, 600_000], tick);
    expect(sent).toEqual([
      { version: 1, sentAtMs: 300_000 },
      { version: 1, sentAtMs: 600_000 },
    ]);
  })
);

const minute = 60_000;

type Observing = Readonly<{
  entries: Array<Entry>;
  refuse: (count: number, status: number, at?: number) => Effect.Effect<void>;
}>;

const observing = (boundary: CoreRejectionBoundary = "http"): Observing => {
  const observe = coreRejectionObserver();
  const entries: Array<Entry> = [];

  return {
    entries,
    refuse: (count, status, at = minute) =>
      Effect.forEach(Array.from({ length: count }), () => observe({ status, boundary, now: at }), {
        discard: true,
      }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([recordingLogger(entries)]))),
  };
};

it.effect.each([
  ["http", [401, 403], [200, 400, 404, 422, 429, 500]],
  ["providerCallback", [401, 403, 400, 422], [200, 303, 404, 429, 500]],
  ["mcp", [400, 401, 403, 404, 429, 499], [200, 303, 500, 503]],
] as const)("counts only the refusals of the %s boundary", ([boundary, counted, ignored]) =>
  Effect.gen(function* () {
    yield* Effect.forEach(counted, (status) =>
      Effect.gen(function* () {
        const { entries, refuse } = observing(boundary);
        yield* refuse(100, status);
        expect({ status, warnings: entries.length }).toEqual({ status, warnings: 1 });
      })
    );
    yield* Effect.forEach(ignored, (status) =>
      Effect.gen(function* () {
        const { entries, refuse } = observing(boundary);
        yield* refuse(100, status);
        expect({ status, warnings: entries.length }).toEqual({ status, warnings: 0 });
      })
    );
  })
);

it.effect("warns once a minute at the hundredth refusal and starts each observer at zero", () =>
  Effect.gen(function* () {
    const { entries, refuse } = observing();
    yield* refuse(60, 401);
    yield* refuse(39, 403, 2 * minute - 1);
    expect(entries).toEqual([]);
    yield* observing().refuse(1, 401);
    yield* refuse(1, 401, 0);
    expect(entries).toEqual([]);
    yield* refuse(1, 401);
    expect(entries).toEqual([
      {
        level: "Warn",
        reasons: 0,
        message: [
          {
            component: "core-rejections",
            operation: "coreRejectionBursts",
            state: "attention",
            message:
              "fidy.operational component=core-rejections operation=coreRejectionBursts state=attention severity=warning",
          },
        ],
      },
    ]);
    yield* refuse(200, 401);
    expect(entries).toHaveLength(1);
    yield* refuse(99, 401, 2 * minute);
    yield* refuse(100, 401, minute);
    expect(entries).toHaveLength(1);
    yield* refuse(1, 401, 2 * minute);
    expect(entries).toHaveLength(2);
  })
);

it.effect("survives a logger that throws and warns again in a later minute", () =>
  Effect.gen(function* () {
    const observe = coreRejectionObserver();
    let attempts = 0;

    const throwing = Logger.make(() => {
      attempts += 1;
      throw new Error("Logger unavailable");
    });

    const burst = (at: number): Effect.Effect<void> =>
      Effect.forEach(
        Array.from({ length: 100 }),
        () => observe({ status: 401, boundary: "http", now: at }),
        { discard: true }
      ).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([throwing])));

    yield* burst(minute);
    expect(attempts).toBe(1);
    yield* burst(2 * minute);
    expect(attempts).toBe(2);
  })
);
