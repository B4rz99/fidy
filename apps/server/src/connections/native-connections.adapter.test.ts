import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, Fiber, Schema } from "effect";
import { expect } from "vitest";
import {
  alice,
  grantProcessingForJourney,
  makeNativeTransactionJourney,
} from "~/test-support/financial-user-store.test-fixture";
import {
  advanceTimers,
  durableObjectOf,
  native,
  nativeConnectionPlatform,
  scheduledTimers,
  settledRows,
  userStoreOf,
  virtualTimersDeployment,
  workflowReaches,
} from "~/test-support/user-store.test-fixture";
import {
  askBank,
  connectionSteps,
  synchronize,
  tellBank,
  workOf,
} from "./connection-steps.test-fixture";

const cleanupDeadlineMs = 45_000;

const cleanupRetryMs = 300_000;

const facts = `SELECT (SELECT count(*) FROM transactions) AS transactions,
  (SELECT count(*) FROM audit_entries WHERE record_type='connection_synchronization') AS audits,
  (SELECT group_concat(state) FROM connection_synchronizations) AS jobs,
  (SELECT cursor FROM connection_refresh) AS cursor`;

const open = Effect.fn(function* (deployment: Readonly<Record<string, string>> = {}) {
  const journey = yield* makeNativeTransactionJourney(
    undefined,
    nativeConnectionPlatform,
    deployment
  );

  yield* grantProcessingForJourney(journey);

  const { runtime } = journey;

  const bank = yield* durableObjectOf(runtime)({
    binding: "CONNECTION_FIXTURE",
    worker: "core",
    name: "provider",
  });

  const store = yield* userStoreOf(runtime)(alice.user);

  const rows = (
    ...args: Parameters<typeof journey.exec>
  ): Effect.Effect<Awaited<ReturnType<typeof journey.exec>>> => native(() => journey.exec(...args));

  const job = Effect.gen(function* () {
    const [row] = yield* rows("SELECT id FROM connection_synchronizations");

    return yield* Schema.decodeUnknownEffect(Schema.String)(row?.id);
  });

  return { runtime, bank, store, rows, job, ...connectionSteps({ journey, bank }) };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("reads the bank once from the callback's own alarm and duplicate messages", () =>
    Effect.gen(function* () {
      const { runtime, bank, rows, job, authorize, store } = yield* open();
      expect((yield* authorize({ code: "fixture" })).status).toBe(303);
      expect((yield* askBank(bank, "?calls=1")).calls).toBe(1);
      const jobId = yield* job;
      const body = workOf(jobId);

      const queue = yield* native(() =>
        runtime.getQueueProducer("CONNECTION_SYNCHRONIZATION_QUEUE", "core")
      );

      yield* native(() => queue.sendBatch([{ body }, { body }]));
      yield* tellBank(bank, "release");
      yield* workflowReaches(runtime)({
        binding: "CONNECTION_SYNCHRONIZATION_WORKFLOW",
        id: jobId,
        status: "complete",
      });
      expect(yield* synchronize({ store, jobId })).toBe(204);
      expect((yield* askBank(bank)).calls).toBe(1);
      expect(yield* rows(facts)).toStrictEqual([
        { transactions: 1, audits: 1, jobs: "complete", cursor: "page-1" },
      ]);
    })
  );

  test.effect(
    "releases a revocation that hangs until the alarm deadline and retries it later",
    () =>
      Effect.gen(function* () {
        const { bank, rows, authorize, store } = yield* open(virtualTimersDeployment);
        yield* tellBank(bank, "hold-cleanup");
        yield* authorize({ code: "reject-held" });
        const startedAt = yield* Clock.currentTimeMillis;

        const alarm = yield* native(() =>
          store.fetch("https://fixture.invalid/connection-recovery", { method: "POST", body: "" })
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* askBank(bank, "?revocationRequests=1");
        yield* scheduledTimers(store)({
          count: 1,
          minDelay: cleanupDeadlineMs,
          maxDelay: cleanupDeadlineMs,
        });
        yield* advanceTimers(store)(cleanupDeadlineMs - 1);
        expect(
          yield* rows("SELECT cleanup_claim IS NULL AS released FROM connection_grants")
        ).toStrictEqual([{ released: 0 }]);
        yield* advanceTimers(store)(1);
        yield* Fiber.join(alarm);

        const [grant] = yield* settledRows(
          store,
          "SELECT cleaned_at_ms AS cleanedAt,envelope IS NOT NULL AS held,cleanup_after_ms AS retryAt FROM connection_grants WHERE cleanup_claim IS NULL"
        );

        expect(grant).toMatchObject({ cleanedAt: null, held: 1 });
        expect(Number(grant?.retryAt)).toBeGreaterThanOrEqual(startedAt + cleanupRetryMs);
      })
  );

  test.effect("lets only the read that replaced an expired lease commit its page", () =>
    Effect.gen(function* () {
      const { bank, rows, job, authorize, store } = yield* open();
      yield* rows(
        "CREATE TRIGGER unoffered AFTER INSERT ON connection_synchronizations BEGIN UPDATE connection_synchronizations SET offer_at_ms=expires_at_ms WHERE id=NEW.id; END"
      );
      yield* authorize({ code: "fixture" });
      const work = synchronize({ store, jobId: yield* job });
      const inBackground = work.pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* inBackground;
      const second = yield* inBackground;
      expect(yield* Effect.raceFirst(Fiber.join(first), Fiber.join(second))).toBe(503);
      expect((yield* askBank(bank, "?calls=1")).calls).toBe(1);

      yield* rows("UPDATE connection_synchronizations SET claim_until_ms=1");
      const replacement = yield* inBackground;
      expect((yield* askBank(bank, "?calls=2")).calls).toBe(2);
      expect(yield* work).toBe(503);
      yield* tellBank(bank, "release");
      expect(yield* Fiber.join(replacement)).toBe(204);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect((yield* askBank(bank)).calls).toBe(2);
      expect(yield* rows(facts)).toStrictEqual([
        { transactions: 1, audits: 1, jobs: "complete", cursor: "page-2" },
      ]);
    })
  );
});
