import assert from "node:assert/strict";
import test from "node:test";
import { boundaryViolations } from "./boundaries.mts";

const inspect = (edges = [["", ""]]) =>
  boundaryViolations(
    {
      modules: [...new Set(edges.map(([from = ""]) => from))].map((source) => ({
        source,
        dependencies: edges.flatMap(([from, resolved = ""]) =>
          from === source ? [{ resolved }] : []
        ),
      })),
    },
    "/repo/apps/server"
  );

const refused = (name = "", reason = "", edges = [["", ""]]) =>
  edges.map(([from, to]) => ({ name, from, to, reason }));

await test("keeps every internal directory private to its slice", () => {
  const store = "src/budgets/internal/store.ts";

  const foreign = [
    ["src/insights/operations.ts", store],
    ["src/insights/operations.test.ts", store],
    ["src/insights/runtime.ts", "src/budgets/alerts/internal/latch.ts"],
    ["src/insights/contract.ts", "src/budgets/internal/contract.ts"],
    ["src/insights/view.ts", "src/budgets/internal/model.pure.ts"],
    ["src/insights/schema.ts", "src/budgets/internal/declarations.ts"],
    ["src/client.ts", store],
    ["src/api.ts", store],
    ["src/workers/core-worker.ts", store],
    ["scripts/report.ts", store],
    ["tools/contracts/generate.ts", store],
    ["../../scripts/report.ts", store],
  ];

  const own = [
    ["src/budgets/operations.ts", store],
    ["src/budgets/operations.test.ts", store],
    ["src/budgets/operations.ts", "src/budgets/alerts/internal/latch.ts"],
    ["src/budgets/alerts/internal/latch.ts", store],
  ];

  assert.deepEqual(
    inspect([...foreign, ...own]),
    refused(
      "slice-internal-is-private",
      "A slice's internal directories are importable only from that slice; every other production file in the slice is part of its interface.",
      foreign
    )
  );
});

await test("opens every other production file of a slice, whatever it is called", () => {
  const importers = ["src/insights/operations.ts", "tools/contracts/generate.ts", "scripts/run.ts"];

  const published = ["operations", "runtime", "contract", "anything", "alerts/latch"];

  assert.deepEqual(
    inspect(importers.flatMap((from) => published.map((name) => [from, `src/budgets/${name}.ts`]))),
    []
  );
});

await test("lets pure files import only pure files, source JSON and effect", () => {
  const pure = "src/budgets/caps.pure.ts";

  const impure = [
    [pure, "src/budgets/operations.ts"],
    [pure, "src/budgets/declarations.ts"],
    [pure, "contracts/openapi.json"],
    [pure, "../../node_modules/jose/dist/index.js"],
    [pure, "../../node_modules/effect-extras/index.js"],
    [pure, "node:fs"],
  ];

  const allowed = [
    [pure, "src/kernel/money.pure.ts"],
    [pure, "src/budgets/seed.json"],
    [pure, "effect"],
    [pure, "../../node_modules/effect/dist/Option.js"],
    ["src/insights/declarations.ts", pure],
    ["src/insights/operations.ts", pure],
    ["src/workers/core-worker.ts", pure],
    ["src/client.ts", pure],
    ["scripts/report.ts", pure],
  ];

  assert.deepEqual(
    inspect([...impure, ...allowed]),
    refused(
      "pure-imports-only-pure",
      "A *.pure.ts file imports only *.pure.ts files, static JSON data under src/ and the pure parts of effect.",
      impure
    )
  );
});

await test("keeps declarations safe to load in a browser", () => {
  const declarations = "src/budgets/declarations.ts";

  const unsafe = [
    [declarations, "src/budgets/operations.ts"],
    [declarations, "src/budgets/internal/store.ts"],
    [declarations, "cloudflare:workers"],
    ["src/budgets/alerts/declarations.ts", "src/kernel/clock.ts"],
  ];

  const allowed = [
    [declarations, "src/insights/declarations.ts"],
    [declarations, "src/insights/weekly/declarations.ts"],
    [declarations, "src/budgets/caps.pure.ts"],
    [declarations, "src/api.ts"],
    [declarations, "src/budgets/seed.json"],
    [declarations, "../../node_modules/effect/dist/Schema.js"],
  ];

  assert.deepEqual(
    inspect([...unsafe, ...allowed]),
    refused(
      "declarations-import-outside-browser-safe",
      "declarations.ts imports only declarations, *.pure.ts files, static JSON data, the API assembly and effect.",
      unsafe
    )
  );
});

await test("keeps test code out of production", () => {
  const support = [
    "src/budgets/operations.test.ts",
    "src/budgets/store.test-fixture.ts",
    "src/test-support/harness.ts",
  ];

  const production = support.map((to) => ["src/budgets/operations.ts", to]);

  const testing = [
    "src/budgets/caps.test.ts",
    "src/budgets/other.test-fixture.ts",
    "src/test-support/clock.ts",
  ].flatMap((from) => ["src/budgets/runtime.ts", ...support].map((to) => [from, to]));

  assert.deepEqual(
    inspect([...production, ...testing]),
    refused(
      "production-imports-test-code",
      "Test code and fixtures never become production authority, even through an approved application composition.",
      production
    )
  );
});
