import { it } from "@effect/vitest";
import { Config, Duration, Effect } from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { localMiniflare } from "~/test-support/local-runtime";
import {
  type SettledOwner,
  durableObjectOf,
  native,
  settledCount,
  settledRows,
  workerManifest,
} from "~/test-support/user-store.test-fixture";

const work = { type: "queue", maxBatchSize: 10, maxBatchTimeout: 0, retryDelay: 0 } as const;

const recoveryRuntime = Effect.fnUntraced(function* () {
  const manifest = yield* workerManifest("./queue/recovery-worker.fixture.ts");

  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      localMiniflare({
        workers: [
          {
            config: {
              type: "worker",
              name: "recovery",
              compatibilityDate: "2026-09-08",
              compatibilityFlags: ["nodejs_compat"],
              manifest,
              exports: { QueueRecorder: { type: "durable-object", storage: "sqlite" } },
              env: {
                OWNER: { type: "durable-object", worker: "recovery", exportName: "QueueRecorder" },
                WORK: { type: "queue", name: "recovery-work" },
              },
              triggers: [
                { ...work, name: "recovery-work", maxRetries: 3, deadLetterQueue: "recovery-dead" },
                { ...work, name: "recovery-dead" },
              ],
            },
          },
        ],
      })
    ),
    (runtime) => native(() => runtime.dispose())
  );
});

const percentile = (ordered: ReadonlyArray<number>, share: number): number =>
  ordered[Math.ceil(ordered.length * share) - 1] ?? 0;

const measured = Effect.runSync(
  Config.String("INFRA_PERFORMANCE_MEASURE").pipe(Config.withDefault("0"), Effect.orDie)
);

const backlogs = measured === "1" ? [10, 100, 1000] : [100];

const suffixed = (prefix: string, index: number): string =>
  `${prefix}0000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const offerOf = (userId: string, backlog: number): string => JSON.stringify({ userId, backlog });

type Recovery = Readonly<{
  backlog: number;
  blocked: string;
  owner: SettledOwner;
  offer: Effect.Effect<number>;
}>;

const recoveryOf = Effect.fnUntraced(function* (runtime: Miniflare, backlog: number) {
  const userId = suffixed("1", backlog);
  const address = { binding: "OWNER", worker: "recovery", name: userId };
  const body = offerOf(userId, backlog);

  const offer = native(() =>
    runtime.dispatchFetch("https://fixture.invalid/offer", { method: "POST", body })
  ).pipe(Effect.map(({ status }) => status));

  return {
    backlog,
    blocked: suffixed("2", backlog / 2),
    owner: yield* durableObjectOf(runtime)(address),
    offer,
  } satisfies Recovery;
});

const handedOff = ({ owner, blocked }: Recovery): ReturnType<typeof settledRows> =>
  settledRows(
    owner,
    "SELECT count(*) AS total,count(DISTINCT id) AS identities,sum(id LIKE ?) AS blocked FROM handoffs",
    `%${blocked}`
  );

const deadLetterFailingBatch = Effect.fnUntraced(function* (recovery: Recovery) {
  const { backlog, blocked, owner, offer } = recovery;
  expect(yield* offer).toBe(202);
  const dead = yield* settledCount(10)(owner, "SELECT id FROM dead_letters");
  const sql = "SELECT id,attempt FROM deliveries";
  const deliveries = yield* settledCount(backlog + 30)(owner, sql);
  expect(dead).toContainEqual({ id: blocked });
  expect(new Set(dead.map(({ id }) => id)).size).toBe(10);

  expect(deliveries.filter(({ id }) => id === blocked)).toEqual(
    [1, 2, 3, 4].map((attempt) => ({ id: blocked, attempt }))
  );
  expect(yield* handedOff(recovery)).toEqual([
    { total: backlog - 1, identities: backlog - 1, blocked: 0 },
  ]);

  return `deliveries=${deliveries.length} deadLetters=${dead.length}`;
});

const replay = Effect.fnUntraced(function* (recovery: Recovery) {
  const { backlog, blocked, owner, offer } = recovery;
  expect(yield* offer).toBe(202);
  yield* settledCount(2 * backlog + 30)(owner, "SELECT id FROM deliveries");
  yield* settledRows(owner, "SELECT 1 FROM handoffs WHERE id LIKE ?", `%${blocked}`);
  expect(yield* handedOff(recovery)).toEqual([{ total: backlog, identities: backlog, blocked: 1 }]);
});

const report = Effect.fnUntraced(function* ({ owner, backlog }: Recovery, outcome: string) {
  const rows = yield* settledRows(
    owner,
    "SELECT h.completed_at_ms-s.queued_at_ms AS ms FROM handoffs h JOIN statements s ON h.id LIKE '%'||s.id ORDER BY ms"
  );

  const latencies = rows.map(({ ms }) => Number(ms));
  const [p50, p95, p99] = [0.5, 0.95, 0.99].map((share) => percentile(latencies, share));
  const line = `INFRA_QUEUE scenario=blocked-workflow backlog=${backlog} ${outcome} p50Ms=${p50} p95Ms=${p95} p99Ms=${p99}\n`;
  yield* native(() => Bun.write(Bun.stdout, line));
});

it.live("dead-letters a failing batch and hands off every statement exactly once", () =>
  Effect.gen(function* () {
    const runtime = yield* recoveryRuntime();

    yield* Effect.forEach(
      backlogs,
      Effect.fnUntraced(function* (backlog) {
        const recovery = yield* recoveryOf(runtime, backlog);
        const [elapsed, outcome] = yield* Effect.timed(deadLetterFailingBatch(recovery));

        if (measured === "1") {
          yield* report(recovery, `${outcome} elapsedMs=${Math.round(Duration.toMillis(elapsed))}`);
        }

        yield* replay(recovery);
      })
    );
  }).pipe(Effect.scoped)
);
