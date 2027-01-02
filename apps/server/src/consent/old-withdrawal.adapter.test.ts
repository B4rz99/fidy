import { it } from "@effect/vitest";
import { Clock, Effect, Option, Predicate } from "effect";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { maintenanceStoreHistory } from "~/maintenance/maintenance";
import { maintenanceName, watchdogUrl } from "~/maintenance/maintenance-contract";
import {
  type InProcessPlatform,
  inProcessPlatform,
} from "~/test-support/in-process-platform.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import {
  appBearerAs,
  appFixtureUsers,
  fixtureGrantId,
  prepareFixtureUser,
} from "~/web-session/app-login.test-fixture";
import { sendAs } from "~/web-session/browser-session.test-fixture";

const startedAt = Date.parse("2026-10-14T15:00:00.000Z");

const minuteMs = 60_000;

const dayMs = 86_400_000;

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: startedAt }));

afterEach(() => vi.useRealTimers());

const inspectAt = Effect.fnUntraced(function* ({ objects }: InProcessPlatform, at: number) {
  vi.setSystemTime(at);
  yield* native(() =>
    objects.Maintenance.getByName(maintenanceName).fetch(watchdogUrl, {
      method: "POST",
      headers: { "x-maintenance-scheduled-at": String(at), "fidy-native-inspection": "1" },
    })
  );
});

const tickAt = (platform: InProcessPlatform, at: number): Effect.Effect<void> =>
  Effect.andThen(inspectAt(platform, at), platform.runDueAlarms);

const migrateMaintenance = (registry: SqlStorage, migratedAt: number): void =>
  maintenanceStoreHistory.steps
    .find(({ id }) => id === "withdrawal-erasure-inspection")
    ?.statements.map((statement) => (Predicate.isString(statement) ? statement : statement.sql))
    .forEach((statement) =>
      registry.exec(statement.replaceAll("unixepoch()*1000", String(migratedAt)))
    );

it.live.each([
  { user: "an idle User", hasAlarm: false, opensFirst: false },
  { user: "a User whose next alarm is a year away", hasAlarm: true, opensFirst: false },
  { user: "a User who opens Fidy before the inspection", hasAlarm: true, opensFirst: true },
])("erases $user whose withdrawal is older than the 30-day rule", ({ hasAlarm, opensFirst }) =>
  Effect.gen(function* () {
    const platform = yield* inProcessPlatform;
    const { runtime, objects } = platform;
    const { alice } = appFixtureUsers;
    yield* prepareFixtureUser(runtime, alice);
    const headers = { authorization: `Bearer ${yield* appBearerAs(runtime, alice)}` };
    expect((yield* sendAs(runtime, "/user", { headers })).status).toBe(200);
    const user = objects.UserStore.getByName(alice.userId).storage;

    if (hasAlarm) {
      user.sql.exec(
        "INSERT INTO audit_entries(record_type,id,user_id,session_id,operation,outcome,occurred_at_ms) SELECT 'credential_call','80000000-0000-4000-8000-000000000009',user_id,id,'consent.withdraw','accepted',? FROM web_sessions LIMIT 1",
        startedAt
      );
      yield* native(() => user.setAlarm(startedAt + minuteMs));
    }

    yield* Effect.forEach(
      [3, 10, 60, 1500, 3000],
      (minutes) => tickAt(platform, startedAt + minutes * minuteMs),
      { discard: true }
    );

    const migratedAt = yield* Clock.currentTimeMillis;
    user.sql.exec(
      "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms,grant_record_id,erasure_from_ms) VALUES('80000000-0000-4000-8000-000000000001',?,'processing_withdrawal',?,?,?)",
      alice.userId,
      migratedAt - 5 * dayMs,
      fixtureGrantId,
      migratedAt
    );
    expect(Option.isSome(user.alarm)).toBe(hasAlarm);
    migrateMaintenance(objects.Maintenance.getByName(maintenanceName).storage.sql, migratedAt);

    const opened = yield* Effect.forEach(opensFirst ? ["/web/consent"] : [], (path) =>
      sendAs(runtime, path, { headers })
    );

    expect(opened.every(({ status }) => status === 200)).toBe(true);

    const erasures = (): ReadonlyArray<unknown> =>
      user.sql.exec("SELECT requested_at_ms AS at FROM erasure_requests").toArray();

    yield* inspectAt(platform, migratedAt + 10 * minuteMs);
    expect(Option.exists(user.alarm, (at) => at <= migratedAt + 30 * dayMs)).toBe(true);

    yield* platform.runDueAlarms;
    expect(user.alarm).toEqual(Option.some(migratedAt + 30 * dayMs));

    yield* tickAt(platform, migratedAt + 30 * dayMs - 1);
    expect(erasures()).toEqual([]);

    yield* tickAt(platform, migratedAt + 30 * dayMs);
    expect(erasures()).toEqual([{ at: migratedAt + 30 * dayMs }]);
  })
);
