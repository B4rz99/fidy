import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { type Cause, Effect, type Scope } from "effect";
import { afterEach, expect, vi } from "vitest";
import { decodeBuildMetafile } from "./build-metafile";
import { checkBrowserBundle } from "./check-browser-bundle";

type Files = Readonly<Record<string, string>>;

const webRoot = Bun.fileURLToPath(new URL("..", import.meta.url));

const workspaceRoot = Bun.fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");

afterEach(() => vi.restoreAllMocks());

const lines = (...source: ReadonlyArray<string>): string => `${source.join("\n")}\n`;

const code = lines('export const open = () => import("./workspace");');

const main = lines(
  'import { open } from "@/features/dashboard/code";',
  'import { open as review } from "@/features/needs-review/code";',
  "open().then(review);"
);

const splitApplication = {
  "node_modules/recharts/index.js": lines("export const chart = 1;"),
  "src/features/dashboard/workspace.ts": lines('export { chart } from "recharts";'),
  "src/features/dashboard/code.ts": code,
  "src/features/needs-review/workspace.ts": lines("export const review = 2;"),
  "src/features/needs-review/code.ts": code,
  "src/main.tsx": main,
};

const fixtureRoot = Effect.acquireRelease(
  Effect.tryPromise(() => mkdtemp(join(webRoot, ".bundle-test-"))),
  (root) => Effect.tryPromise(() => rm(root, { recursive: true, force: true })).pipe(Effect.orDie)
);

const checkFixture = (
  files: Files
): Effect.Effect<void, Cause.UnknownError | string, Scope.Scope> =>
  Effect.gen(function* () {
    const root = yield* fixtureRoot;
    yield* Effect.forEach(Object.entries({ ...splitApplication, ...files }), ([path, source]) =>
      Effect.tryPromise(() => Bun.write(join(root, path), source))
    );
    yield* Effect.tryPromise({
      try: () =>
        checkBrowserBundle({
          entrypoint: "src/main.tsx",
          outdir: join(root, "dist"),
          webRoot: root,
          workspaceRoot,
        }),
      catch: String,
    });
  });

it.each([[null], [[]], [{ inputs: null }], [{ inputs: [] }], ["{ inputs"], ['{ "inputs": [] }']])(
  "refuses %j as the module graph of a browser build",
  (metafile) => {
    expect(() => decodeBuildMetafile(metafile)).toThrow("module graph");
  }
);

it.effect("accepts workspaces that load on demand, whatever their own tests import", () =>
  Effect.gen(function* () {
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    yield* checkFixture({
      "src/features/dashboard/workspace.test.ts": 'import { readFileSync } from "node:fs";\n',
    });
    expect(output).toHaveBeenCalledWith("web browser graph clean: 6 bundled modules\n");
  })
);

const readsFiles = lines('import type { Stats } from "node:fs";', 'globalThis.name = "report";');

type Refusal = Readonly<{ graph: string; files: Files; reported: ReadonlyArray<string> }>;

const transportTypes = (path: string): Refusal => ({
  graph: `transport types from ${path}`,
  files: { "src/transport/native.ts": `import type { Server } from "${path}";\n` },
  reported: [
    `src/transport/native.ts imports server code outside the canonical transport seam: ${path}`,
  ],
});

it.effect.each<Refusal>([
  {
    graph: "workspaces that the public entry reaches statically",
    files: {
      "src/main.tsx": lines(
        'import { chart } from "@/features/dashboard/workspace";',
        'import { review } from "@/features/needs-review/workspace";',
        "globalThis.name = String(chart + review);"
      ),
    },
    reported: [
      "Workspace modules entered the public/auth initial chunk",
      "/features/dashboard/workspace.ts",
      "/features/needs-review/workspace.ts",
      "/node_modules/recharts/index.js",
    ],
  },
  {
    graph: "the SQL modules of the installed Effect package",
    files: {
      "src/main.tsx": `${main}export { SqlClient } from "effect/sql";\n`,
    },
    reported: ["Browser-incompatible runtime modules", "/effect/dist/sql/"],
  },
  {
    graph: "a feature file that reads files",
    files: { "src/features/budgets/report.ts": readsFiles },
    reported: [
      "Browser-incompatible runtime modules",
      "src/features/budgets/report.ts imports node:fs",
    ],
  },
  {
    graph: "an imported test file that reads files",
    files: {
      "src/main.tsx": `${main}import "./features/budgets/report.test";\n`,
      "src/features/budgets/report.test.ts": readsFiles,
    },
    reported: [
      "Browser-incompatible runtime modules",
      "src/features/budgets/report.test.ts imports node:fs",
    ],
  },
  transportTypes("../../../../server/src/shell/clock"),
  transportTypes("../../../../server/src/categories/contract"),
])("refuses a browser bundle with $graph", ({ files, reported }) =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(checkFixture(files));

    expect(reported.filter((part) => !String(failure).includes(part))).toStrictEqual([]);
  })
);
