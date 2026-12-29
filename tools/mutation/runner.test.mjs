import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Instrumenter } from "@stryker-mutator/instrumenter";
import {
  ExactEquivalentIgnorer,
  equivalentReason,
  loadMutationReport,
  sourceHash,
  verifyEquivalentReport,
} from "./equivalents.mjs";

const tools = fileURLToPath(new URL(".", import.meta.url));

const execute = promisify(execFile);

const projectFiles = {
  "package.json": '{ "private": true, "type": "module" }',
  "vitest.config.js": 'export default { test: { include: ["test/*.test.js"] } };\n',
  "src/amounts.js": `export const double = (amount) => amount * 2;
export const triple = (amount) => amount * 3;
`,
  "src/limit.js": `import { requireThree } from "./require-three.js";
export const limit = requireThree(1 + 2);
`,
  "src/require-three.js": `export const requireThree = (value) => {
  if (value !== 3) throw new Error("limit must be three");
  return value;
};
`,
  "test/amounts.test.js": `import { describe, expect, it } from "vitest";
import { double, triple } from "../src/amounts.js";
describe("amounts", () => {
  describe("double", () => {
    it.each([[2, 4], [3, 6]])("doubles %i", (amount, doubled) => {
      expect(double(amount)).toBe(doubled);
    });
  });
  it("runs triple without checking it", () => { triple(2); });
});
`,
  "test/limit.test.js": `import { expect, it } from "vitest";
import { limit } from "../src/limit.js";
it("loads the limit", () => { expect(limit).toBeGreaterThan(0); });
`,
  "stryker.conf.json": JSON.stringify({
    plugins: ["@stryker-mutator/vitest-runner"],
    testRunner: "vitest",
    coverageAnalysis: "perTest",
    concurrency: 1,
    inPlace: true,
    mutate: ["src/amounts.js", "src/limit.js"],
    reporters: ["json"],
    jsonReporter: { fileName: "mutation.json" },
    logLevel: "error",
  }),
};

await test("detects exactly the mutants that nested, parameterized and initialization tests observe", async (context) => {
  const project = mkdtempSync(join(tmpdir(), "fidy-mutation-"));
  context.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, "src"));
  mkdirSync(join(project, "test"));
  symlinkSync(join(tools, "node_modules"), join(project, "node_modules"));

  for (const [path, source] of Object.entries(projectFiles)) {
    writeFileSync(join(project, path), source);
  }

  await execute(process.execPath, [join(tools, "run.mjs"), "stryker.conf.json"], {
    cwd: project,
  });

  const report = loadMutationReport(join(project, "mutation.json"));

  assert.deepEqual(
    Object.values(report.testFiles ?? {})
      .flatMap(({ tests }) => tests.map(({ name }) => name))
      .sort(),
    [
      "amounts > double > doubles 2",
      "amounts > double > doubles 3",
      "amounts > runs triple without checking it",
      "loads the limit",
    ]
  );

  const mutants = Object.entries(report.files).flatMap(([file, result]) =>
    result.mutants.map((mutant) => ({ file, ...mutant }))
  );

  assert.deepEqual(
    mutants
      .map(({ file, location, replacement, status, static: isStatic }) =>
        [
          `${file}:${location.start.line}`,
          replacement,
          status,
          isStatic ? "static" : "covered",
        ].join(" | ")
      )
      .sort(),
    [
      "src/amounts.js:1 | () => undefined | Killed | static",
      "src/amounts.js:1 | amount / 2 | Killed | covered",
      "src/amounts.js:2 | () => undefined | Survived | static",
      "src/amounts.js:2 | amount / 3 | Survived | covered",
      "src/limit.js:2 | 1 - 2 | Killed | static",
    ]
  );

  const broken = mutants.find(({ file }) => file === "src/limit.js");
  const tested = mutants.filter(({ file }) => file === "src/amounts.js");

  assert.match(broken?.statusReason ?? "", /limit must be three/u);
  assert.ok(tested.every(({ testsCompleted = 0 }) => testsCompleted > 0));
});

const file = "src/late.ts";

const source = "export const late = (day) => day > 3 && day < 9;\n";

const reviewed = ({ original = "", replacement = "", mutatorName = "EqualityOperator" }) => {
  const column = source.indexOf(original) + 1;

  return {
    original,
    replacement,
    mutatorName,
    reason: `No caller can observe ${replacement} here.`,
    location: { start: { line: 1, column }, end: { line: 1, column: column + original.length } },
  };
};

const lower = reviewed({ original: "day > 3", replacement: "day >= 3" });

const both = reviewed({
  original: "day > 3 && day < 9",
  replacement: "day > 3 || day < 9",
  mutatorName: "LogicalOperator",
});

const registryOf = (mutants = [lower]) => ({
  files: { [file]: { sourceSha256: sourceHash(source), mutants } },
});

const instrument = async (content = source) => {
  const quiet = () => {};

  const logger = {
    isTraceEnabled: () => false,
    isDebugEnabled: () => false,
    isInfoEnabled: () => false,
    isWarnEnabled: () => false,
    isErrorEnabled: () => false,
    isFatalEnabled: () => false,
    trace: quiet,
    debug: quiet,
    info: quiet,
    warn: quiet,
    error: quiet,
    fatal: quiet,
  };

  const { mutants } = await new Instrumenter(logger).instrument(
    [{ name: `/project/${file}`, mutate: true, content }],
    { ignorers: [new ExactEquivalentIgnorer(registryOf())], excludedMutations: [], plugins: null }
  );

  return mutants;
};

await test("excludes only the reviewed mutant while its source is unchanged", async () => {
  const [unchanged, changed] = await Promise.all([instrument(), instrument(`${source}\n`)]);
  const ignored = unchanged.filter(({ status }) => status === "Ignored");

  assert.deepEqual(
    ignored.map(({ replacement, statusReason }) => ({ replacement, statusReason })),
    [{ replacement: "day >= 3", statusReason: `Reviewed equivalent: ${lower.reason}` }]
  );
  assert.ok(unchanged.some(({ status, replacement }) => !status && replacement === "day <= 3"));
  assert.equal(changed.length, unchanged.length);
  assert.ok(changed.every(({ status }) => status !== "Ignored"));

  const mutant = { ...lower, id: "1", fileName: `/project/${file}` };
  const { start, end } = lower.location;

  const others = [
    { ...mutant, fileName: "/project/src/later.ts" },
    { ...mutant, mutatorName: "ConditionalExpression" },
    { ...mutant, replacement: "day <= 3" },
    { ...mutant, location: { start: { ...start, line: 2 }, end } },
    { ...mutant, location: { start: { ...start, column: 2 }, end } },
    { ...mutant, location: { start, end: { ...end, line: 2 } } },
    { ...mutant, location: { start, end: { ...end, column: 2 } } },
  ];

  assert.equal(
    equivalentReason(registryOf(), mutant, source),
    `Reviewed equivalent: ${lower.reason}`
  );
  assert.deepEqual(
    others.filter((other) => equivalentReason(registryOf(), other, source) !== undefined),
    []
  );
});

const reportOf = (excluded = [lower], reportSource = source) => ({
  schemaVersion: "2",
  thresholds: { high: 100, low: 100 },
  files: {
    [file]: {
      language: "typescript",
      source: reportSource,
      mutants: excluded.map(({ reason, ...mutant }, index) => ({
        ...mutant,
        id: String(index),
        status: "Ignored",
        statusReason: `Reviewed equivalent: ${reason}`,
      })),
    },
  },
});

await test("accepts a report only when its exclusions match the registry", () => {
  const registry = registryOf([lower, both]);
  const renamed = { ...both, replacement: "day > 3 ?? day < 9" };
  const unexpected = { message: "Unexpected reviewed-equivalent count" };

  verifyEquivalentReport(registry, reportOf([lower, both]));

  assert.throws(() => verifyEquivalentReport(registry, { ...reportOf(), files: {} }), unexpected);
  assert.throws(() => verifyEquivalentReport(registryOf(), reportOf([lower, both])), unexpected);
  assert.throws(() => verifyEquivalentReport(registry, reportOf([lower, both], `${source}\n`)), {
    message: `Stale equivalent source: ${file}`,
  });
  assert.throws(() => verifyEquivalentReport(registry, reportOf([lower, renamed])), {
    message: `Stale equivalent mutant: ${file}:1 ${both.replacement}`,
  });
});
