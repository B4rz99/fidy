import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect } from "effect";
import { afterAll, expect } from "vitest";
import {
  closeSharedNativeRuntimes,
  makeSharedNativeTransactionJourney,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import { native, nativePurgePlatform, userStoreOf } from "~/test-support/user-store.test-fixture";

afterAll(closeSharedNativeRuntimes);

const day = 86_400_000;

const sessionCalls = `INSERT INTO audit_entries(record_type,id,user_id,session_id,operation,outcome,occurred_at_ms)
  WITH RECURSIVE entry(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM entry WHERE n<?1)
  SELECT 'session_call','expired-'||n,user_id,id,'budgets.listBudgets','success',?2-n FROM entry,web_sessions`;

const expiredCount = "SELECT count(*) AS n FROM audit_entries WHERE id GLOB 'expired-*'";

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect(
    "the User alarm alone removes expired audit entries, 64 in one atomic pass, and keeps security evidence",
    () =>
      Effect.gen(function* () {
        const now = (yield* Clock.currentTimeMillis) + 30 * day;
        const db = yield* makeSharedNativeTransactionJourney(nativePurgePlatform);
        const [alice, bob] = db.subjects;
        const store = yield* userStoreOf(db.runtime)(alice.user);

        const exec = (
          ...args: Parameters<typeof db.exec>
        ): Effect.Effect<Awaited<ReturnType<typeof db.exec>>> => native(() => db.exec(...args));

        const alarm = native(() =>
          store.fetch("https://fixture.invalid/user-alarm", {
            method: "POST",
            headers: { "fixture-clock": String(now) },
          })
        ).pipe(Effect.map(({ status }) => status));

        yield* seedNativePAT({
          db,
          userId: alice.user,
          token: `fin_auditpat_${"a".repeat(43)}`,
          scopes: ["read"],
          current: now,
        });
        yield* exec(sessionCalls, 65, now - 365 * day);
        yield* native(() => db.owner(bob.user).exec(sessionCalls, 1, now - 365 * day));
        yield* exec(
          `INSERT INTO audit_entries(record_type,id,user_id,session_id,operation,outcome,occurred_at_ms)
            SELECT 'session_call','ordinary-365-days',user_id,id,'budgets.listBudgets','success',?1 FROM web_sessions
            UNION ALL SELECT 'identity_read','security-400-days',user_id,id,NULL,NULL,?2 FROM web_sessions`,
          now - 365 * day,
          now - 400 * day
        );

        const refusal = yield* Effect.tryPromise({
          try: () => db.exec("DELETE FROM audit_entries WHERE id='expired-65'"),
          catch: String,
        }).pipe(Effect.flip);

        expect(refusal).toContain("audit_retention_required");

        yield* exec(
          "CREATE TRIGGER keep_permit BEFORE DELETE ON audit_retention_permits BEGIN SELECT RAISE(IGNORE); END"
        );
        yield* alarm;
        expect(yield* exec(expiredCount)).toEqual([{ n: 65 }]);
        expect(yield* exec("SELECT user_id FROM audit_retention_permits")).toEqual([]);
        yield* exec("DROP TRIGGER keep_permit");

        yield* exec("ALTER TABLE canonical_request_receipts RENAME TO missing_receipts");
        expect(yield* alarm).toBe(503);
        expect(yield* exec(expiredCount)).toEqual([{ n: 1 }]);
        yield* exec("ALTER TABLE missing_receipts RENAME TO canonical_request_receipts");

        yield* exec(
          `INSERT INTO audit_entries(record_type,id,user_id,pat_id,operation,occurred_at_ms)
            SELECT 'request_admission',value,user_id,pats.id,'budgets.listBudgets',?1+key
            FROM pats,json_each('["admission-93-days","admission-younger"]')`,
          now - 93 * day
        );
        expect(yield* alarm).toBe(204);
        expect(yield* exec("SELECT id FROM audit_entries ORDER BY id")).toEqual([
          { id: "admission-younger" },
          { id: "ordinary-365-days" },
          { id: "security-400-days" },
        ]);
        expect(yield* native(() => db.owner(bob.user).exec(expiredCount))).toEqual([{ n: 1 }]);
      })
  );
});
