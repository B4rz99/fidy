import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterAll, expect, vi } from "vitest";
import {
  type NativeSubject,
  closeSharedNativeRuntimes,
  nativeBrowserWrite,
} from "~/test-support/financial-user-store.test-fixture";
import { native } from "~/test-support/user-store.test-fixture";
import { connect, connectedJourney, tool } from "./connection.test-fixture";

afterAll(closeSharedNativeRuntimes);

const managed = Effect.gen(function* () {
  const db = yield* connectedJourney(["read"]);
  const [owner] = db.subjects;

  return {
    ...db,
    run: (sql: string): Effect.Effect<ReadonlyArray<unknown>> => native(() => db.exec(sql)),
    age: (ms: number): Effect.Effect<ReadonlyArray<unknown>> =>
      native(() =>
        db.exec(
          "UPDATE web_sessions SET created_at_ms=created_at_ms-?1,fresh_until_ms=fresh_until_ms-?1,hard_expires_at_ms=hard_expires_at_ms-?1",
          ms
        )
      ),
    list: native(() =>
      db
        .browser(0, "/web/oauth/connections")
        .then((reply) => reply.json().then((body: unknown) => ({ status: reply.status, body })))
    ),
    revoke: (subject: NativeSubject = owner): Effect.Effect<number> =>
      nativeBrowserWrite(db)(subject, {
        path: "/web/oauth/revoke",
        method: "POST",
        body: { connectionId: db.connection },
      }).pipe(Effect.map(({ status }) => status)),
  };
});

const heldTimers = Effect.acquireRelease(
  Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
  () => Effect.sync(() => vi.useRealTimers())
);

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("lets only a fresh owner revoke, together with its Consent evidence", () =>
    Effect.gen(function* () {
      const db = yield* managed;
      const { access, age, connection, run } = db;
      const names = ["budgets.listBudgets", "categories.listCategories", "quota.getQuota"];

      yield* Effect.forEach(names, (name) => db.call(tool(name)));

      const active = {
        status: 200,
        body: {
          connections: [
            {
              connectionId: connection,
              state: "active",
              recentActivity: names.toReversed().map((operation) => ({ operation })),
            },
          ],
        },
      };

      expect(yield* db.revoke(db.stranger)).toBe(400);
      yield* age(600000);
      expect(yield* db.revoke()).toBe(403);
      expect(yield* db.list).toMatchObject(active);
      yield* age(-600000);
      yield* run(
        "CREATE TRIGGER lost BEFORE INSERT ON consent_history BEGIN SELECT RAISE(ABORT,'lost'); END"
      );
      expect(yield* db.revoke()).toBe(503);
      expect(yield* db.list).toMatchObject(active);
      expect(yield* db.statusFor(access)).toBe(200);
      yield* run("DROP TRIGGER lost");
      expect(yield* db.revoke()).toBe(200);
      expect(
        yield* run(
          "SELECT connection_id FROM consent_history WHERE record_type='oauth_user_revocation'"
        )
      ).toEqual([{ connection_id: connection }]);
      expect(yield* db.statusFor(access)).toBe(401);
      expect((yield* db.refresh(db.refreshToken)).status).toBe(400);

      const other = connect(db, db.holder.user, ["read"]);
      const others = yield* Effect.all([other, other]);

      const all = yield* nativeBrowserWrite(db)(db.holder, {
        path: "/web/oauth/revoke-all",
        method: "POST",
        body: {},
      });

      expect(all.status).toBe(200);
      expect(yield* Effect.forEach(others, (other) => db.statusFor(other.access))).toEqual([
        401, 401,
      ]);
    })
  );

  test.effect(
    "closes eight subscriptions at the expiry they opened with, and one on revocation",
    () =>
      Effect.gen(function* () {
        const db = yield* managed;
        yield* heldTimers;
        yield* db.run("UPDATE oauth_credentials SET expires_at_ms=issued_at_ms+60000");
        const mounted = yield* Effect.forEach(Array.from({ length: 8 }), () => db.listen);
        expect(mounted.map(({ status }) => status)).toEqual(mounted.map(() => 200));
        expect(mounted[0]?.first).toContain("notifications/subscriptions/acknowledged");
        expect((yield* db.listen).status).toBe(503);
        yield* db.run("UPDATE oauth_credentials SET expires_at_ms=issued_at_ms+600000");
        vi.advanceTimersByTime(60000);
        yield* Effect.forEach(mounted, ({ closed }) => closed);
        const later = yield* db.listen;
        expect(later.status).toBe(200);
        expect(yield* db.revoke()).toBe(200);
        yield* later.closed;
      })
  );
});
