import { Schema } from "effect";
import { expect, it } from "vitest";
import { medianAdapterTimings, timingRuns } from "./adapter-timings";

type Run = (typeof timingRuns.Type)[number];

type Shard = Run["reports"][number];

const shard = (seconds: Readonly<Record<string, number>>): Shard => ({
  success: true,
  numFailedTests: 0,
  numPendingTests: 0,
  numTodoTests: 0,
  testResults: Object.entries(seconds).map(([file, duration]) => ({
    name: `/home/runner/fidy/apps/server/${file}`,
    status: "passed",
    startTime: 5000,
    endTime: 5000 + duration * 1000,
  })),
});

const run = (runId: string, reports: Run["reports"], changes: Partial<Run> = {}): Run => ({
  runId,
  revision: "abc",
  platform: "linux",
  configuration: "two shards",
  reports,
  ...changes,
});

const ledger = "src/transactions/ledger.adapter.test.ts";

const worker = "tools/cloudflare/worker.test.ts";

const sampled = (runId: string, seconds: number): Run =>
  run(runId, [shard({ [worker]: 1 }), shard({ [ledger]: seconds })]);

const threeRuns = [
  sampled("1", 2),
  run("2", [shard({ [ledger]: 90 }), shard({ [worker]: 1 })]),
  sampled("3", 1.5),
];

const steady = { file: worker, seconds: 1, minimum: 1, maximum: 1 };

it("reports each file's median and keeps noisy samples in run order, whatever the shard order", () => {
  expect(medianAdapterTimings(threeRuns)).toStrictEqual([
    { file: ledger, seconds: 2, samples: [2, 90, 1.5], minimum: 1.5, maximum: 90 },
    { ...steady, samples: [1, 1, 1] },
  ]);
  expect(medianAdapterTimings([...threeRuns, sampled("4", 5)])).toStrictEqual([
    { file: ledger, seconds: 3.5, samples: [2, 90, 1.5, 5], minimum: 1.5, maximum: 90 },
    { ...steady, samples: [1, 1, 1, 1] },
  ]);
});

it("accepts 24 shards when every run has 24", () => {
  const files = Array.from(
    { length: 24 },
    (_, index) => `src/slice/${String(index).padStart(2, "0")}.adapter.test.ts`
  );

  const reports = files.map((file) => shard({ [file]: 3 }));

  expect(medianAdapterTimings(["1", "2", "3"].map((runId) => run(runId, reports)))).toStrictEqual(
    files.map((file) => ({ file, seconds: 3, samples: [3, 3, 3], minimum: 3, maximum: 3 }))
  );
});

const both = shard({ [ledger]: 1, [worker]: 1 });

it.each<readonly [string, ReadonlyArray<Run>, string]>([
  ["two runs", [], "At least three runs are required"],
  [
    "a repeated run ID",
    [sampled("1", 1)],
    "Runs must have distinct IDs (include the attempt for reruns)",
  ],
  [
    "another revision",
    [{ ...sampled("3", 1), revision: "def" }],
    "Runs must use the same revision and configuration",
  ],
  [
    "another configuration",
    [{ ...sampled("3", 1), configuration: "three shards" }],
    "Runs must use the same revision and configuration",
  ],
  ["a zero duration", [sampled("3", 0)], `Invalid timing: ${ledger}`],
  ["a negative duration", [sampled("3", -1)], `Invalid timing: ${ledger}`],
  ["a missing shard", [run("3", [both])], "Each run must contain the same number of shards"],
  [
    "a missing file",
    [run("3", [shard({ [worker]: 1 }), shard({})])],
    "Missing samples: every run must contain the same file set",
  ],
  [
    "a file in two shards",
    [run("3", [both, shard({ [ledger]: 1 })])],
    `File assigned twice: ${ledger}`,
  ],
])("refuses %s", (_, last, reason) => {
  expect(() => medianAdapterTimings([...threeRuns.slice(0, 2), ...last])).toThrow(
    new Error(reason)
  );
});

it("decodes only Linux runs whose reports have no failed, pending or todo tests", () => {
  const decode = Schema.decodeUnknownSync(timingRuns);
  expect(decode(threeRuns)).toStrictEqual(threeRuns);
  expect(() => decode([{ ...sampled("1", 1), platform: "darwin" }])).toThrow('[0]["platform"]');

  for (const count of ["numFailedTests", "numPendingTests", "numTodoTests"]) {
    expect(() => decode([{ ...sampled("1", 1), reports: [{ ...both, [count]: 1 }] }])).toThrow(
      `[0]["reports"][0]["${count}"]`
    );
  }
});
