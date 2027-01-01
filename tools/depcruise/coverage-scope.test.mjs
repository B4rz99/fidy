import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { files } from "../../apps/server/coverage-scope.generated.mjs";
import { UNIT_COVERAGE_INCLUDE } from "../../apps/server/source-scope.mjs";

const server = new URL("../../apps/server/", import.meta.url);

const maximumEntries = 99;

const coveredElsewhere =
  /\.pure\.ts$|\/declarations\.ts$|\.(?:test|spec|fixture|test-fixture)\.ts$|^src\/test-support\//u;

const isCoverable = (path = "") =>
  path.startsWith("src/") && !coveredElsewhere.test(path) && existsSync(new URL(path, server));

await test("keeps the coverage manifest to at most 99 existing production files", () => {
  assert.ok(files.length > 0 && files.length <= maximumEntries);
  assert.deepEqual(files, [...new Set(files)].sort());
  assert.deepEqual(
    files.filter((path) => !isCoverable(path) || !UNIT_COVERAGE_INCLUDE.includes(path)),
    []
  );
});
