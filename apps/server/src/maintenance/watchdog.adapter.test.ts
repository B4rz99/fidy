import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { DateTime, Effect, Option, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { afterEach, beforeEach, expect, vi } from "vitest";
import {
  InProcessNamespace,
  type InProcessObject,
} from "~/test-support/in-process-objects.test-fixture";
import {
  maintenanceOf,
  native,
  nativeFleetPlatform,
  settledCount,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";
import type { SharedBindings } from "~/storage-bootstrap/storage-bootstrap-contract";
import { Directory, Erasure, Maintenance, Pricing, UserStore } from "~/workers/core-worker";
import {
  fenceLifetimeUrl,
  maintenanceName,
  ownerCheckUrl,
  registerLifetimeUrl,
  retireLifetimeUrl,
  watchdogUrl,
} from "./maintenance-contract";
import { watchdogOwners } from "./watchdog.test-fixture";

const alice = "10000000-0000-4000-8000-000000000051";

const bob = "10000000-0000-4000-8000-000000000052";

const hung = "10000000-0000-4000-8000-00000000ffff";

const reference = "20000000-0000-4000-8000-000000000001";

const otherReference = "20000000-0000-4000-8000-000000000002";

const generation = "22530000-0000-4000-8000-000000000001";

const minuteMs = 60_000;

const now = 1_000 * minuteMs;

const accepted = 204;

const refused = 409;

type FleetEnvironment = ConstructorParameters<typeof UserStore>[1] &
  ConstructorParameters<typeof Directory>[1] &
  ConstructorParameters<typeof Pricing>[1];

const suppliesFleet = (environment: Partial<FleetEnvironment>): environment is FleetEnvironment =>
  environment.CF_VERSION_METADATA !== undefined;

type Owner = Pick<InProcessObject<FleetEnvironment>, "fetch" | "storage" | "runAlarm">;

type Fleet = Readonly<Record<"directory" | "pricing" | "erasure" | "maintenance" | "alice", Owner>>;

const fleet = (ceiling: string = "1000000000", owners: SharedBindings = {}): Fleet => {
  const bindings: Partial<FleetEnvironment> = {
    CF_VERSION_METADATA: { id: generation },
    SQLITE_STORE_CAPACITY_BYTES: ceiling,
    BROWSER_ORIGIN: "https://app.fidyapp.com",
  };

  const environment = (): FleetEnvironment => {
    if (!suppliesFleet(bindings)) throw new Error("The fleet has no release");

    return bindings;
  };

  const users = new InProcessNamespace(UserStore, environment);
  const directories = new InProcessNamespace(Directory, environment);
  const prices = new InProcessNamespace(Pricing, environment);
  const erasures = new InProcessNamespace(Erasure, environment);
  const maintenances = new InProcessNamespace(Maintenance, environment);

  Object.assign(
    bindings,
    { USER_STORE: users, DIRECTORY: directories, PRICING: prices, ERASURE: erasures },
    { MAINTENANCE: maintenances },
    owners
  );

  return {
    alice: users.getByName(alice),
    directory: directories.getByName("directory-v1"),
    pricing: prices.getByName("pricing"),
    erasure: erasures.getByName("erasure-registry-v1"),
    maintenance: maintenances.getByName(maintenanceName),
  };
};

const post = (
  owner: Owner,
  url: string,
  init: Readonly<Pick<RequestInit, "headers" | "body">> = {}
): Effect.Effect<Response> => native(() => owner.fetch(url, { method: "POST", ...init }));

const rows = (
  owner: Owner,
  query: string,
  ...bindings: ReadonlyArray<string | number>
): ReadonlyArray<Record<string, SqlStorageValue>> =>
  owner.storage.sql.exec(query, ...bindings).toArray();

const tick = Effect.fnUntraced(function* (
  maintenance: Owner,
  at: number,
  inspection: string = "1"
) {
  vi.setSystemTime(at);

  const response = yield* post(maintenance, watchdogUrl, {
    headers: { "x-maintenance-scheduled-at": String(at), "fidy-native-inspection": inspection },
  });

  expect(response.status).toBe(accepted);

  return rows(maintenance, tickCounts)[0];
});

const tickCounts = "SELECT attempted,observed,repaired,failed,unknown FROM watchdog_progress";

const capturedLogs = (): (() => string) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

  return () => {
    const lines = JSON.stringify(log.mock.calls);
    log.mockClear();

    return lines;
  };
};

const insertCase =
  "INSERT INTO erasure_cases(user_id,reference,requested_at_ms,state,next_check_ms) VALUES(?,?,1,?,1)";

const insertUser =
  "INSERT INTO users(id,service_market,locale,time_zone,created_at_ms,lifetime_registered) VALUES(?,'CO','es-CO','America/Bogota',1,?)";

const registerLifetime = (
  { maintenance }: Fleet,
  user: string,
  issuedAt: number
): Effect.Effect<number> =>
  post(maintenance, registerLifetimeUrl, {
    headers: { "fidy-user-id": user, "fidy-registration-issued-ms": String(issuedAt) },
  }).pipe(Effect.map(({ status }) => status));

const changeLifetime = (
  { maintenance }: Fleet,
  url: string,
  { user = alice, erasure = reference }: Readonly<Partial<Record<"user" | "erasure", string>>> = {}
): Effect.Effect<number> =>
  post(maintenance, url, {
    headers: { "fidy-user-id": user, "fidy-erasure-reference": erasure },
  }).pipe(Effect.map(({ status }) => status));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
});

afterEach(() => {
  vi.useRealTimers();
});

it.effect("arms the earliest retained deadline once when an owner is checked", () =>
  Effect.gen(function* () {
    const { directory, pricing, erasure } = fleet();
    yield* post(directory, ownerCheckUrl);
    rows(directory, "INSERT INTO unresolved_source_buckets VALUES('source',?)", now + 5);
    rows(directory, "INSERT INTO unresolved_source_buckets VALUES('later',?)", now + 9);

    const repaired = Effect.map(post(directory, ownerCheckUrl), ({ headers }) =>
      headers.get("fidy-alarm-repaired")
    );

    expect([yield* repaired, yield* repaired]).toEqual(["1", "0"]);
    expect(directory.storage.alarm).toEqual(Option.some(now + 5));

    const renewal = {
      userId: alice,
      operationId: generation,
      admission: { kind: "renewal", previousPaidAttemptId: reference },
      inputsDigest: "a".repeat(64),
      billingPeriod: "monthly",
      deadlineMs: now + minuteMs,
    };

    const registered = yield* post(pricing, "https://pricing.internal/register", {
      headers: { "content-type": "application/json" },
      body: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(renewal),
    });

    expect(yield* native(() => registered.json())).toMatchObject(renewal);
    expect((yield* post(pricing, ownerCheckUrl)).headers.get("fidy-alarm-repaired")).toBe("0");
    expect(pricing.storage.alarm).toEqual(Option.some(now + minuteMs));
    expect((yield* post(erasure, ownerCheckUrl)).status).toBe(accepted);
  })
);

it.effect("grades coverage by the age of the earliest due User that is not retired", () =>
  Effect.gen(function* () {
    const logs = capturedLogs();
    const { owner } = watchdogOwners((name) => (name.startsWith("1") ? "failed" : "idle"));

    const { maintenance } = fleet(undefined, {
      USER_STORE: owner,
      DIRECTORY: owner,
      PRICING: owner,
      ERASURE: owner,
    });

    yield* post(maintenance, ownerCheckUrl);
    rows(maintenance, "INSERT INTO lifetime_registry VALUES(?,NULL,0,1,0,1)", alice);
    rows(maintenance, "INSERT INTO lifetime_registry VALUES(?,NULL,0,1,0,1)", bob);
    rows(maintenance, "INSERT INTO lifetime_registry VALUES(?,?,1,1,0,1)", hung, reference);
    rows(maintenance, "INSERT INTO user_recovery VALUES(?,?,1,0)", hung, generation);

    const severities = yield* Effect.forEach(
      [299_999, 300_000, 599_999, 600_000],
      Effect.fnUntraced(function* (age, index) {
        const at = now + index * minuteMs;
        rows(maintenance, "DELETE FROM user_recovery WHERE user_id<>?", hung);
        rows(maintenance, "INSERT INTO user_recovery VALUES(?,?,?,0)", alice, generation, at - 1);
        rows(maintenance, "INSERT INTO user_recovery VALUES(?,?,?,0)", bob, generation, at - age);
        yield* tick(maintenance, at);
        const lines = logs();
        expect(lines).not.toMatch(/1000000|inspection-coverage/u);

        return /component=watchdog operation=coverage state=wrapped severity=(\w+)/u.exec(
          lines
        )?.[1];
      })
    );

    expect(severities).toEqual(["none", "warning", "warning", "critical"]);

    rows(maintenance, "DELETE FROM user_recovery WHERE user_id<>?", hung);
    rows(maintenance, "UPDATE lifetime_registry SET recovery_seeded=0 WHERE user_id=?", alice);
    rows(maintenance, "UPDATE lifetime_registry SET observed_ms=? WHERE user_id=?", now, alice);
    yield* tick(maintenance, now + 5 * minuteMs);
    expect(logs()).toContain("operation=coverage state=wrapped severity=warning");
  })
);

it.effect("reports a store without capacity and a complete inspection of every owner", () =>
  Effect.gen(function* () {
    const logs = capturedLogs();
    const { owner } = watchdogOwners(() => "failed");
    const { maintenance } = fleet("1", { USER_STORE: owner });
    yield* tick(maintenance, now);
    const lines = logs();
    expect(lines).toContain(
      "component=sqlite operation=directory state=restricted severity=critical"
    );
    expect(lines).toContain(
      "component=inspection-coverage operation=ownerInspections state=complete"
    );
    yield* tick(maintenance, now + minuteMs, "0");
    expect(logs()).not.toContain("inspection-coverage");

    rows(maintenance, "INSERT INTO lifetime_registry VALUES(?,NULL,0,1,0,1)", alice);
    rows(maintenance, "INSERT INTO user_recovery VALUES(?,?,?,0)", alice, generation, now);
    expect(yield* tick(maintenance, now + 2 * minuteMs)).toMatchObject({ observed: 2, failed: 1 });
    expect(logs()).not.toContain("inspection-coverage");
  })
);

it.effect("checks an idle Directory again only two minutes after its retained deadline", () =>
  Effect.gen(function* () {
    const { directory, maintenance } = fleet();
    const wake = now + 10 * minuteMs;
    const due = "SELECT due_ms FROM directory_recovery";
    expect(yield* tick(maintenance, now)).toMatchObject({ attempted: 3, observed: 3 });
    expect(rows(maintenance, due)).toEqual([{ due_ms: null }]);

    rows(directory, "INSERT INTO unresolved_source_buckets VALUES('source',?)", wake);
    yield* post(directory, "https://directory.invalid/unknown");
    expect(rows(maintenance, due)).toEqual([{ due_ms: wake + 120_000 }]);

    yield* native(() => directory.storage.deleteAlarm());
    expect(yield* tick(maintenance, wake + 119_999)).toMatchObject({ attempted: 2, repaired: 0 });
    expect(directory.storage.alarm).toEqual(Option.none());
    expect(yield* tick(maintenance, wake + 120_000)).toMatchObject({ attempted: 3, repaired: 1 });
    expect(directory.storage.alarm).toEqual(Option.some(wake + 120_000));

    yield* native(() => directory.runAlarm());
    expect(rows(directory, "SELECT * FROM unresolved_source_buckets")).toEqual([]);
    expect(rows(maintenance, due)).toEqual([{ due_ms: null }]);
  })
);

it.effect("registers a User repeatedly but only within a minute of the request", () =>
  Effect.gen(function* () {
    const owners = fleet();
    expect(yield* registerLifetime(owners, alice, now - minuteMs)).toBe(refused);
    expect(yield* registerLifetime(owners, alice, now + 1)).toBe(refused);
    expect(yield* registerLifetime(owners, alice, now - minuteMs + 1)).toBe(accepted);
    expect(yield* registerLifetime(owners, alice, now)).toBe(accepted);
    expect(rows(owners.maintenance, "SELECT user_id,retired FROM lifetime_registry")).toEqual([
      { user_id: alice, retired: 0 },
    ]);
  })
);

it.effect("fences and retires a lifetime only for the exact case that Erasure holds", () =>
  Effect.gen(function* () {
    const owners = fleet();
    const { erasure, maintenance } = owners;
    yield* registerLifetime(owners, alice, now);
    yield* registerLifetime(owners, bob, now);
    rows(maintenance, "INSERT INTO user_recovery VALUES(?,?,1,0)", alice, generation);
    rows(maintenance, "INSERT INTO user_recovery VALUES(?,?,1,0)", bob, generation);
    expect(yield* changeLifetime(owners, fenceLifetimeUrl)).toBe(refused);

    rows(erasure, insertCase, alice, reference, "Complete");
    expect(yield* changeLifetime(owners, retireLifetimeUrl)).toBe(refused);
    rows(erasure, "UPDATE erasure_cases SET state='ExternalPending'");
    expect(yield* changeLifetime(owners, fenceLifetimeUrl, { user: bob })).toBe(refused);
    expect(yield* changeLifetime(owners, fenceLifetimeUrl)).toBe(accepted);
    expect(yield* changeLifetime(owners, fenceLifetimeUrl)).toBe(accepted);
    expect(yield* registerLifetime(owners, alice, now)).toBe(refused);
    expect(yield* changeLifetime(owners, retireLifetimeUrl)).toBe(refused);

    rows(erasure, "UPDATE erasure_cases SET state='Complete',reference=?", otherReference);
    expect(yield* changeLifetime(owners, fenceLifetimeUrl, { erasure: otherReference })).toBe(
      refused
    );
    expect(yield* changeLifetime(owners, retireLifetimeUrl, { erasure: otherReference })).toBe(
      refused
    );
    rows(erasure, "UPDATE erasure_cases SET reference=?", reference);
    expect(yield* changeLifetime(owners, retireLifetimeUrl, { user: bob })).toBe(refused);
    expect(rows(maintenance, "SELECT user_id FROM user_recovery")).toHaveLength(2);

    expect(yield* changeLifetime(owners, retireLifetimeUrl)).toBe(accepted);
    expect(yield* changeLifetime(owners, retireLifetimeUrl)).toBe(accepted);
    expect(yield* registerLifetime(owners, alice, now)).toBe(refused);
    expect(rows(maintenance, "SELECT user_id FROM user_recovery")).toEqual([{ user_id: bob }]);
    expect(
      rows(
        maintenance,
        "SELECT user_id,erasure_reference,retired FROM lifetime_registry ORDER BY user_id"
      )
    ).toEqual([
      { user_id: alice, erasure_reference: reference, retired: 1 },
      { user_id: bob, erasure_reference: null, retired: 0 },
    ]);
  })
);

it.effect("creates no User for an unauthenticated read and registers none under erasure", () =>
  Effect.gen(function* () {
    const owners = fleet();
    const store = owners.alice;
    yield* registerLifetime(owners, alice, now);
    const read = yield* native(() => store.fetch("https://api.fidyapp.com/transactions"));
    expect(read.status).toBe(401);
    expect(rows(store, "SELECT id FROM users")).toEqual([]);

    rows(store, insertUser, alice, 0);
    rows(
      store,
      "INSERT INTO erasure_requests(id,user_id,state) VALUES(?,?,'Draining')",
      reference,
      alice
    );
    const check = yield* post(store, ownerCheckUrl);
    expect(check.status).toBe(503);
    expect(check.headers.has("fidy-alarm-repaired")).toBe(false);
    expect(rows(store, "SELECT lifetime_registered FROM users")).toEqual([
      { lifetime_registered: 0 },
    ]);
  })
);

type Exec = Awaited<ReturnType<Miniflare["unsafeGetDurableObjectStorage"]>>["exec"];

const nativeStorage =
  (runtime: Miniflare) =>
  (className: string, name: string) =>
  (...args: Parameters<Exec>): Effect.Effect<Awaited<ReturnType<Exec>>> =>
    native(() =>
      runtime
        .unsafeGetDurableObjectStorage("core", className, { name })
        .then((storage) => storage.exec(...args))
    );

const receipts = "SELECT 1 FROM canonical_request_receipts";

const expiredReceipt =
  "INSERT INTO canonical_request_receipts VALUES (?,?,'transactions.createTransaction',?,0,200,NULL)";

const fullCounts =
  "SELECT attempted,observed,repaired,failed,unknown,shared_observed,wraps FROM watchdog_progress";

const nativeRecovery = Effect.gen(function* () {
  vi.useRealTimers();
  const runtime = yield* (yield* nativeFleetPlatform)();
  const maintenance = yield* maintenanceOf(runtime)(maintenanceName);
  const registry = nativeStorage(runtime)("Maintenance", maintenanceName);
  const [clock] = yield* registry("SELECT CAST(unixepoch('subsec')*1000 AS INTEGER) AS now");
  const live = Number(clock?.now);
  const nextMinute = registry.bind(null, "UPDATE watchdog_progress SET minute=-1");

  const seed = Effect.fnUntraced(function* (user: string) {
    const store = yield* userStoreOf(runtime)(user);
    yield* native(() => store.fetch("https://fixture.invalid/open"));
    yield* nativeStorage(runtime)("UserStore", user)(insertUser, user, 1);
    yield* registry("INSERT INTO lifetime_registry(user_id,registered_ms) VALUES(?,?)", user, live);

    return store;
  });

  const deliver = (owner: typeof maintenance, scheduled: number): Effect.Effect<number> =>
    native(() =>
      owner
        .fetch(watchdogUrl, {
          method: "POST",
          headers: { "x-maintenance-scheduled-at": String(scheduled) },
        })
        .then(({ status }) => status)
    );

  yield* native(() => maintenance.fetch("https://fixture.invalid/active-requests"));
  const aliceStore = yield* seed(alice);
  yield* nativeStorage(runtime)("UserStore", alice)(
    expiredReceipt,
    alice,
    "a".repeat(64),
    "b".repeat(64)
  );
  expect(
    yield* Effect.all([deliver(maintenance, live), deliver(maintenance, live + 1)], {
      concurrency: 2,
    })
  ).toEqual([accepted, accepted]);
  expect(yield* registry(fullCounts)).toEqual([
    { attempted: 4, observed: 4, repaired: 1, failed: 0, unknown: 0, shared_observed: 2, wraps: 1 },
  ]);
  yield* settledCount(0)(aliceStore, receipts);

  const bobStore = yield* seed(bob);
  yield* seed(hung);
  yield* nextMinute();
  yield* deliver(maintenance, live + 2);
  expect(yield* registry(fullCounts)).toEqual([
    { attempted: 4, observed: 3, repaired: 0, failed: 0, unknown: 1, shared_observed: 2, wraps: 2 },
  ]);

  const active = yield* native(() =>
    maintenance.fetch("https://fixture.invalid/active-requests").then((reply) => reply.json())
  );

  expect(active).toBe(0);
  yield* registry("DELETE FROM lifetime_registry WHERE user_id=?", hung);
  yield* registry("UPDATE lifetime_registry SET recovery_seeded=0 WHERE user_id=?", bob);
  yield* Effect.exit(
    Effect.tryPromise(() => bobStore.fetch("https://fixture.invalid/commit-then-crash"))
  );
  expect(yield* registry("SELECT user_id,uncertain FROM user_recovery")).toEqual([
    { user_id: bob, uncertain: 1 },
  ]);
  yield* registry(
    "UPDATE lifetime_registry SET erasure_reference=? WHERE user_id=?",
    reference,
    alice
  );

  yield* native(() =>
    runtime.unsafeEvictDurableObject("core", "Maintenance", { name: maintenanceName })
  );

  const core = yield* native(() => runtime.getWorker("core"));

  const cron = nextMinute().pipe(
    Effect.andThen(
      native(() =>
        core.scheduled({
          cron: "* * * * *",
          scheduledTime: DateTime.toDate(DateTime.makeUnsafe(live + 60 * minuteMs)),
        })
      )
    ),
    Effect.map(({ outcome }) => outcome)
  );

  expect([yield* cron, yield* cron]).toEqual(["ok", "ok"]);
  expect(yield* registry(fullCounts)).toEqual([
    { attempted: 3, observed: 3, repaired: 1, failed: 0, unknown: 0, shared_observed: 2, wraps: 3 },
  ]);
  yield* settledCount(0)(yield* userStoreOf(runtime)(bob), receipts);

  const restarted = yield* maintenanceOf(runtime)(maintenanceName);

  const registrations = yield* Effect.forEach([alice, bob], (user) =>
    native(() =>
      restarted.fetch(registerLifetimeUrl, {
        method: "POST",
        headers: { "fidy-user-id": user, "fidy-registration-issued-ms": String(live) },
      })
    ).pipe(Effect.map(({ status }) => status))
  );

  expect(registrations).toEqual([refused, accepted]);
  expect(
    yield* registry("SELECT recovery_seeded FROM lifetime_registry WHERE user_id=?", bob)
  ).toEqual([{ recovery_seeded: 1 }]);
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "repairs lost alarms once across concurrent ticks, a hung User, a crash and an eviction",
    () => nativeRecovery
  );
});
