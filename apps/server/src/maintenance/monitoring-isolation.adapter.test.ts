import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Exit, Option } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { InProcessNamespace } from "~/test-support/in-process-objects.test-fixture";
import { recording } from "~/test-support/recording.test-fixture";
import {
  maintenanceOf,
  native,
  nativeHealthPlatform,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import core, { Erasure, Maintenance, UserStore } from "~/workers/core-worker";
import { ScheduledWorkFailed, maintenanceName, ownerCheckUrl } from "./maintenance-contract";
import { watchdogOwners } from "./watchdog.test-fixture";

const alice = "10000000-0000-4000-8000-000000000051";

const bob = "10000000-0000-4000-8000-000000000052";

const delivery = "30000000-0000-4000-8000-000000000001";

const question = "30000000-0000-4000-8000-000000000002";

const grant = "30000000-0000-4000-8000-000000000003";

const generation = "22530000-0000-4000-8000-000000000001";

const sampledDelivery = `proactivity-${alice}-${delivery}`;

const sampledQuestion = `weekly-${alice}-weekly-question-${question}`;

const secret =
  /10000000-0000-4000-8000|30000000-0000-4000-8000|private-report-body|CO\.privatecontact/u;

const pendingMs = 120_000;

const now = 60_000_000;

const succeeded = Exit.void;

const failed = Exit.fail(new ScheduledWorkFailed({ cause: Option.none() }));

type Statement = readonly [sql: string, ...bindings: ReadonlyArray<string | number>];

const pendingWork = (user: string, created: number): ReadonlyArray<Statement> => [
  [
    "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,lifetime_registered) VALUES(?,'CO','es-CO','America/Bogota',1,1)",
    user,
  ],
  ["INSERT INTO proactive_grants VALUES(?,'manual-entry-reminder',?,'{}',NULL)", user, grant],
  [
    "INSERT INTO insight_events(user_id,id,schedule_id,revision,scheduled_ms,event_json) VALUES(?,?,'schedule',1,1,json_object('id',?,'scheduleId','schedule','scheduleVersion',1))",
    user,
    delivery,
    delivery,
  ],
  [
    "INSERT INTO reminder_deliveries(id,user_id,grant_id,correlation,portfolio,bsuid,endpoint,deadline_ms,offer_ms,body,digest,created_ms) VALUES(?,?,?,'correlation','portfolio','CO.privatecontact','endpoint',?,?,'private-report-body','digest',?)",
    delivery,
    user,
    grant,
    2 * created,
    2 * created,
    created - 1,
  ],
  [
    "INSERT INTO reminder_disclosures(id,user_id,portfolio,bsuid,endpoint,request_message,created_ms,expires_ms,attempt_ms,correlation,disclosure,body,digest,kind) VALUES(?,?,'portfolio','CO.privatecontact','endpoint','message',?,?,?,'question','disclosure','private-report-body','digest','weekly-summary')",
    question,
    user,
    created,
    2 * created,
    2 * created,
  ],
];

const dueUser = (user: string, due: number): ReadonlyArray<Statement> => [
  ["INSERT INTO lifetime_registry(user_id,recovery_seeded) VALUES(?,1)", user],
  ["INSERT INTO user_recovery VALUES(?,?,?,0)", user, generation, due],
];

const seedWork = <Result>(
  at: number,
  run: (
    className: "Maintenance" | "UserStore",
    name: string,
    statement: Statement
  ) => Effect.Effect<Result>
): Effect.Effect<void> =>
  Effect.forEach(
    [
      { user: alice, due: at - 2 },
      { user: bob, due: at - 1 },
    ],
    ({ user, due }) =>
      Effect.all([
        ...pendingWork(user, at - pendingMs).map((statement) => run("UserStore", user, statement)),
        ...dueUser(user, due).map((statement) => run("Maintenance", maintenanceName, statement)),
      ]),
    { discard: true }
  );

type Scenario = Readonly<{
  category: boolean;
  weekly: boolean;
  missing: ReadonlyArray<"WEEKLY_DELIVERY_QUEUE" | "WEEKLY_DELIVERY_WORKFLOW">;
  stalled: boolean;
}>;

type Environment = Parameters<typeof core.scheduled>[1] &
  ConstructorParameters<typeof UserStore>[1];

const isDeployed = (environment: Partial<Environment>): environment is Environment =>
  environment.CF_VERSION_METADATA !== undefined;

const flag = (enabled: boolean): string => (enabled ? "enabled" : "disabled");

const monitored = Effect.fnUntraced(function* (scenario: Scenario) {
  const sampled: string[] = [];
  const canary = recording<unknown>();
  const metrics = vi.fn(() => Promise.resolve({ backlogCount: 3, backlogBytes: 60 }));
  const { owner } = watchdogOwners(() => "idle");
  const bindings: Partial<Environment> = {};

  const environment = (): Environment => {
    if (!isDeployed(bindings)) throw new Error("The Core Worker has no release");

    return bindings;
  };

  const users = new InProcessNamespace(UserStore, environment);
  const maintenances = new InProcessNamespace(Maintenance, environment);
  const maintenance = maintenances.getByName(maintenanceName);

  Object.assign(bindings, {
    BROWSER_ORIGIN: "https://app.fidyapp.com",
    CF_VERSION_METADATA: { id: generation },
    SQLITE_STORE_CAPACITY_BYTES: "1000000000",
    RELEASE_GIT_SHA: "0123456789abcdef0123456789abcdef01234567",
    ASYNC_HEALTH_ENABLED: "enabled",
    PROACTIVITY_ENABLED: flag(scenario.category),
    WEEKLY_SUMMARY_ENABLED: flag(scenario.weekly),
    USER_STORE: users,
    MAINTENANCE: maintenances,
    ERASURE: new InProcessNamespace(Erasure, environment),
    DIRECTORY: owner,
    PRICING: owner,
    WEEKLY_DELIVERY_QUEUE: { metrics },
    WEEKLY_DELIVERY_WORKFLOW: {
      get: (id: string) => {
        sampled.push(id);

        return Promise.resolve({ status: () => Promise.resolve({ status: "running" }) });
      },
    },
    OPERATIONAL_CANARY_QUEUE: {
      send: (message: unknown) => {
        canary.push(message);

        return scenario.stalled ? Promise.withResolvers<void>().promise : Promise.resolve();
      },
    },
  });

  for (const binding of scenario.missing) Reflect.deleteProperty(bindings, binding);

  yield* native(() => maintenance.fetch(ownerCheckUrl));
  yield* Effect.forEach([alice, bob], (user) =>
    native(() => users.getByName(user).fetch("https://user.invalid/open"))
  );
  yield* seedWork(now, (className, name, [sql, ...values]) =>
    Effect.sync(() => {
      const owner = className === "UserStore" ? users.getByName(name) : maintenance;
      owner.storage.sql.exec(sql, ...values);
    })
  );

  const finished = core
    .scheduled({ scheduledTime: now, cron: "* * * * *", noRetry: () => undefined }, environment())
    .then(
      () => succeeded,
      (cause: unknown) => Exit.fail(cause)
    );

  if (scenario.stalled) {
    yield* native(() => canary.atLeast(1));
    yield* native(() => vi.advanceTimersByTimeAsync(2_000));
  }

  const exit = yield* native(() => finished);
  yield* native(() => users.getByName(alice).settled());

  return { exit, sampled, metrics, canary, maintenance };
});

const both = [sampledDelivery, sampledQuestion];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
});

afterEach(() => {
  vi.useRealTimers();
});

const on = { category: true, weekly: true, missing: [], stalled: false } as const;

const off = { ...on, category: false, weekly: false } as const;

const queue = "WEEKLY_DELIVERY_QUEUE" as const;

const workflow = "WEEKLY_DELIVERY_WORKFLOW" as const;

it.effect.each([
  { when: "only reminders are on", change: { ...on, weekly: false }, sampled: [sampledDelivery] },
  { when: "only weekly is on", change: { ...on, category: false }, sampled: [sampledQuestion] },
  { when: "both are on", change: on, sampled: both },
  { when: "both are off", change: off, sampled: [], reads: 0 },
  {
    when: "both are off without bindings",
    change: { ...off, missing: [queue, workflow] },
    sampled: [],
    reads: 0,
  },
  {
    when: "the Queue is missing",
    change: { ...on, missing: [queue] },
    sampled: both,
    reads: 0,
    exit: failed,
    bindings: "unavailable",
  },
  {
    when: "the Workflow is missing",
    change: { ...on, missing: [workflow] },
    sampled: [],
    exit: failed,
    bindings: "unavailable",
  },
  { when: "the canary stalls", change: { ...on, stalled: true }, sampled: both, exit: failed },
])(
  "samples one User and keeps the watchdog independent when $when",
  ({ change, sampled, reads = 1, exit = succeeded, bindings = "healthy" }) =>
    Effect.gen(function* () {
      const lines: string[] = [];

      const capture = (...values: ReadonlyArray<unknown>): void => {
        lines.push(JSON.stringify(values));
      };

      vi.spyOn(console, "log").mockImplementation(capture);
      vi.spyOn(console, "error").mockImplementation(capture);
      const run = yield* monitored(change);
      const logs = lines.join("\n");
      const enabled = change.category || change.weekly;

      expect(run.exit).toStrictEqual(exit);
      expect(run.sampled).toEqual(sampled);
      expect(run.metrics).toHaveBeenCalledTimes(reads);
      expect(run.canary.items).toEqual([{ version: 1, sentAtMs: now }]);
      expect(
        run.maintenance.storage.sql
          .exec("SELECT scheduled,attempted,observed FROM watchdog_progress")
          .toArray()
      ).toEqual([{ scheduled: now, attempted: 5, observed: 5 }]);
      expect(logs).toContain(`operation=requiredBindings state=${bindings}`);
      expect(/operation=proactivity state=(\w+)/u.exec(logs)?.[1]).toBe(
        enabled ? "attention" : undefined
      );
      expect(logs.includes("operation=proactivityQueue")).toBe(enabled);
      expect(logs).not.toMatch(secret);
    })
);

const nativeSampling = Effect.gen(function* () {
  vi.useRealTimers();
  const logs: string[] = [];

  const runtime = yield* (yield* nativeHealthPlatform)(undefined, logs, {
    ASYNC_HEALTH_ENABLED: "enabled",
    WEEKLY_SUMMARY_ENABLED: "enabled",
  });

  const store = yield* userStoreOf(runtime)(alice);
  const maintenance = yield* maintenanceOf(runtime)(maintenanceName);
  yield* native(() => maintenance.fetch(ownerCheckUrl));
  yield* native(() => store.fetch("https://user.invalid/open"));

  const [clock] = yield* native(() =>
    runtime
      .unsafeGetDurableObjectStorage("core", "Maintenance", { name: maintenanceName })
      .then((storage) => storage.exec("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER) AS now"))
  );

  const live = Number(clock?.now);
  yield* userStoreOf(runtime)(bob).pipe(
    Effect.flatMap((other) => native(() => other.fetch("https://user.invalid/open")))
  );
  yield* seedWork(live, (className, name, statement) =>
    native(() =>
      runtime
        .unsafeGetDurableObjectStorage("core", className, { name })
        .then((storage) => storage.exec(...statement))
    )
  );

  const worker = yield* native(() => runtime.getWorker("core"));

  const { outcome } = yield* native(() =>
    worker.scheduled({
      cron: "* * * * *",
      scheduledTime: DateTime.toDate(DateTime.makeUnsafe(live)),
    })
  );

  expect(outcome).toBe("ok");

  const sampled = yield* native(() =>
    store.fetch("https://fixture.invalid/sampled-workflows?atLeast=2").then((reply) => reply.json())
  );

  expect(sampled).toEqual(both);
  expect(logs.join("\n")).toContain("operation=requiredBindings state=healthy");
  expect(logs.join("\n")).toContain("operation=ownerInspections state=complete");
  expect(logs.join("\n")).not.toMatch(secret);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "samples the due User's Workflow through the deployed bindings",
    () => nativeSampling
  );
});
