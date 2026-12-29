import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspectGraph } from "./inspect.mts";

const repository = fileURLToPath(new URL("../../", import.meta.url));

const root = mkdtempSync(join(tmpdir(), "fidy-depcruise-"));

process.once("exit", () => rmSync(root, { recursive: true, force: true }));

const write = (path = "", content = "") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

const statement = (specifier = "") => {
  const [kind, target] = specifier.split(" ");

  if (kind === "type") return `import type { Shape } from "${target}";`;

  if (kind === "lazy") return `export const load = () => import("${target}");`;

  return `import "${specifier}";`;
};

const configurations = [
  ".dependency-cruiser.mjs",
  "tsconfig.json",
  "tsconfig.app.json",
  "tsconfig.dependencies.json",
];

const effectModules = ["index", "http/index", "http/HttpClient", "ai/index", "ai/LanguageModel"];

const copyConfiguration = (workspace = "", application = "") => {
  for (const path of [
    "tsconfig.base.json",
    "node_modules/effect/package.json",
    ...configurations.map((name) => `apps/${application}/${name}`),
  ]) {
    if (existsSync(join(repository, path))) {
      cpSync(join(repository, path), join(root, workspace, path));
    }
  }
};

const createApplication = (workspace = "", application = "", files = [[""]]) => {
  const directory = join(root, workspace, "apps", application);
  const modules = join(root, workspace, "node_modules");

  copyConfiguration(workspace, application);

  for (const path of effectModules) write(join(modules, `effect/dist/${path}.js`));
  write(join(modules, "expo/package.json"), '{ "name": "expo", "main": "index.js" }');
  write(join(modules, "expo/index.js"));
  mkdirSync(join(directory, "src"), { recursive: true });

  for (const [path, ...imports] of files) {
    write(join(directory, path ?? ""), ["export {};", ...imports.map(statement)].join("\n"));
  }

  return directory;
};

const errorsIn = (output = "") =>
  output
    .split("\n")
    .flatMap((line) => (line.startsWith("error ") ? [line.slice("error ".length)] : []))
    .sort();

const inspect = async (directory = "", roots = ["src"]) => {
  const { status, output } = await inspectGraph({ directory, roots });

  return { status, errors: errorsIn(output) };
};

const clean = { status: 0, errors: [""].slice(1) };

const runCommand = async (directory = "") => {
  const child = spawn(process.execPath, [join(repository, "tools/depcruise/run.mjs")], {
    cwd: directory,
  });

  const [stdout, stderr] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);

  return { status: child.exitCode, stdout, errors: errorsIn(stderr) };
};

const feature = [
  ["src/features/budgets/feature.tsx", "./view"],
  ["src/features/budgets/code.ts", "lazy ./view"],
  ["src/features/budgets/view.tsx"],
];

const webRuns = Promise.all([
  runCommand(
    createApplication("allowed-web", "web", [
      ...feature,
      ["src/app/routes.ts", "@/features/budgets/feature", "@/features/budgets/code"],
    ])
  ),
  runCommand(
    createApplication("refused-web", "web", [
      ...feature,
      ["src/app/routes.ts", "@/features/budgets/view"],
    ])
  ),
]);

await test("server: accepts the imports each rule allows", async () => {
  const server = createApplication("allowed", "server", [
    ["src/budgets/caps.pure.ts", "type ./group.pure", "~/kernel/money.pure", "effect"],
    ["src/budgets/group.pure.ts"],
    ["src/kernel/money.pure.ts"],
    ["src/budgets/declarations.ts", "./caps.pure", "~/insights/declarations"],
    ["src/insights/declarations.ts", "effect"],
    ["src/api.ts", "~/budgets/declarations"],
    ["src/client.ts", "./api", "~/budgets/declarations", "~/budgets/caps.pure"],
    ["src/budgets/operations.ts", "~/budgets/internal/store", "~/insights/operations"],
    ["src/budgets/internal/store.ts"],
    ["src/insights/operations.ts"],
    ["src/budgets/operations.test.ts", "./operations", "./worker.test-fixture", "~/workers/core"],
    ["src/budgets/worker.test-fixture.ts", "~/workers/core"],
    ["src/workers/core.ts", "./email", "~/budgets/operations", "cloudflare:workers"],
    ["src/workers/email.ts"],
    ["src/whatsapp/operations.ts", "type effect/http/HttpClient"],
    ["src/memory/operations.ts", "type effect/ai/LanguageModel"],
  ]);

  assert.deepEqual(await inspect(server), clean);
});

await test("server: names the rule and both files of every refused import", async () => {
  const server = createApplication("refused", "server", [
    ["src/budgets/internal/store.ts"],
    ["src/budgets/operations.ts"],
    ["src/budgets/operations.test.ts"],
    ["src/insights/operations.ts", "~/budgets/internal/store"],
    ["src/budgets/caps.pure.ts", "./operations"],
    ["src/budgets/files.pure.ts", "node:fs"],
    ["src/budgets/declarations.ts", "./operations"],
    ["src/api.ts", "~/budgets/operations"],
    ["src/client.ts", "~/budgets/operations"],
    ["src/insights/runtime.ts", "~/client"],
    ["src/insights/boot.ts", "~/workers/core", "~/workers/support/limits"],
    ["src/workers/core.ts"],
    ["src/workers/support/limits.ts"],
    ["src/insights/preview.ts", "~/budgets/operations.test"],
    ["src/recurring/plan.ts", "./series"],
    ["src/recurring/series.ts", "./plan"],
    ["src/whatsapp/operations.ts", "effect/http", "effect/http/HttpClient"],
    ["src/memory/operations.ts", "effect/ai", "effect/ai/LanguageModel"],
  ]);

  assert.deepEqual(await inspect(server), {
    status: 1,
    errors: [
      "api-assembly-imports-beyond-operations: src/api.ts → src/budgets/operations.ts",
      "browser-publication-target: src/client.ts → src/budgets/operations.ts",
      "cycle: src/recurring/plan.ts → src/recurring/series.ts → src/recurring/plan.ts",
      "declarations-import-outside-browser-safe: src/budgets/declarations.ts → src/budgets/operations.ts",
      "hosted-inference-orchestration-imports-provider: src/memory/operations.ts → node_modules/effect/dist/ai/LanguageModel.js",
      "hosted-inference-orchestration-imports-provider: src/memory/operations.ts → node_modules/effect/dist/ai/index.js",
      "native-composition-root-backedge: src/insights/boot.ts → src/workers/core.ts",
      "native-composition-root-backedge: src/insights/boot.ts → src/workers/support/limits.ts",
      "production-imports-test-code: src/insights/preview.ts → src/budgets/operations.test.ts",
      "provider-callers-import-raw-http: src/whatsapp/operations.ts → node_modules/effect/dist/http/HttpClient.js",
      "provider-callers-import-raw-http: src/whatsapp/operations.ts → node_modules/effect/dist/http/index.js",
      "pure-imports-no-platform: src/budgets/files.pure.ts → fs",
      "pure-imports-only-pure: src/budgets/caps.pure.ts → src/budgets/operations.ts",
      "pure-imports-only-pure: src/budgets/files.pure.ts → fs",
      "server-imports-browser-publication: src/insights/runtime.ts → src/client.ts",
      "slice-internal-is-private: src/insights/operations.ts → src/budgets/internal/store.ts",
    ],
  });
});

await test("refuses an empty, an incomplete and an unresolved graph", async () => {
  await assert.rejects(inspect(createApplication("empty", "server", [["scripts/run.ts"]])), {
    message:
      "dependency-cruiser cruised 0 modules; install tools/depcruise with its classic TypeScript compiler API",
  });

  const omitted = createApplication("omitted", "mobile", [["src/runtime.ts"], ["dist/bundle.ts"]]);

  await assert.rejects(inspect(omitted, ["src", "dist"]), {
    message: "dependency-cruiser omitted source inputs: dist/bundle.ts",
  });

  const unresolved = { message: "unresolved-dependency: src/runtime.ts → ./gone" };
  const files = [["src/runtime.ts", "./gone"]];

  await assert.rejects(inspect(createApplication("unresolved", "server", files)), unresolved);
  await assert.rejects(inspect(createApplication("unresolved", "mobile", files)), unresolved);
});

await test("web: the command lets the application reach only a feature's public files", async () => {
  const [allowed, refused] = await webRuns;

  assert.deepEqual(allowed, {
    status: 0,
    stdout: "module graph clean: 4 modules, 4 dependencies.\n",
    errors: [],
  });
  assert.deepEqual(refused, {
    status: 1,
    stdout: "",
    errors: [
      "application-imports-feature-private: src/app/routes.ts → src/features/budgets/view.tsx",
    ],
  });
});

const mobileRoots = ["src", "cli", "test"];

await test("mobile: accepts the imports each rule allows", async () => {
  createApplication("allowed-mobile", "server", [["src/client.ts"]]);

  const mobile = createApplication("allowed-mobile", "mobile", [
    ["src/ui/haptics.adapter.ts", "expo"],
    ["src/ui/format.ts"],
    ["src/ui/button.tsx", "./format", "expo"],
    ["src/native/entry.ts", "@/ui/haptics.adapter"],
    ["src/native/development-bridge.ts", "@/bridge/remote"],
    ["src/bridge/remote.ts"],
    ["src/session/store.ts", "@/transport/http"],
    ["src/session/approval.fixture.ts"],
    ["src/transport/http.ts", "~/client"],
    ["src/features/budgets/view.tsx", "@/session/store", "@/features/ledger/model"],
    ["src/features/ledger/model.ts"],
    ["src/commands/catalog.ts"],
    ["src/runtime.ts", "@/session/approval.fixture"],
    ["src/app/(tabs)/index.tsx", "@/app/(tabs)/settings", "@/ui/button"],
    ["src/app/(tabs)/settings.tsx"],
    ["cli/main.ts", "@/commands/catalog"],
    ["test/runtime.test.ts", "@/runtime"],
  ]);

  assert.deepEqual(await inspect(mobile, mobileRoots), clean);
});

await test("mobile: names the rule and both files of every refused import", async () => {
  createApplication("refused-mobile", "server", [["src/budgets/operations.ts"]]);

  const mobile = createApplication("refused-mobile", "mobile", [
    ["src/ui/button.tsx"],
    ["src/ui/haptics.adapter.ts"],
    ["src/ui/clock.ts", "expo"],
    ["src/ui/format.ts", "./button"],
    ["src/ui/screen.tsx", "./haptics.adapter"],
    ["src/native/entry.ts", "@/bridge/remote"],
    ["src/native/secrets.ts"],
    ["src/bridge/remote.ts"],
    ["src/commands/catalog.ts", "@/native/secrets"],
    ["src/session/approval.fixture.ts"],
    ["src/session/bearer.ts"],
    ["src/session/expiry.ts", "@/session/bearer"],
    ["src/session/store.ts", "../commands/list"],
    ["src/commands/list.ts"],
    ["src/transport/http.ts", "@/session/bearer"],
    ["src/transport/ledger.ts", "@/features/ledger/model"],
    ["src/transport/budgets.ts", "~/budgets/operations"],
    ["src/features/ledger/model.ts"],
    ["src/features/ledger/store.ts"],
    ["src/features/budgets/view.tsx", "@/features/ledger/store"],
    ["src/features/budgets/first.ts", "./second"],
    ["src/features/budgets/second.ts", "./first"],
    ["src/app/index.tsx", "@/session/approval.fixture"],
    ["src/app/(tabs)/index.tsx", "./settings"],
    ["src/app/(tabs)/settings.tsx"],
    ["src/runtime.ts", "../cli/main", "../test/server"],
    ["cli/main.ts"],
    ["test/server.ts"],
  ]);

  assert.deepEqual(await inspect(mobile, mobileRoots), {
    status: 1,
    errors: [
      "app-consumes-server-publication: src/transport/budgets.ts → ../server/src/budgets/operations.ts",
      "app-never-imports-the-cli: src/runtime.ts → cli/main.ts",
      "behavior-runs-headlessly: src/ui/clock.ts → node_modules/expo/index.js",
      "bridge-only-in-development: src/native/entry.ts → src/bridge/remote.ts",
      "cross-directory-import-is-aliased: src/app/(tabs)/index.tsx → src/app/(tabs)/settings.tsx",
      "cross-directory-import-is-aliased: src/session/store.ts → src/commands/list.ts",
      "features-are-sealed: src/features/budgets/view.tsx → src/features/ledger/store.ts",
      "fixture-approval-stays-out-of-the-app: src/app/index.tsx → src/session/approval.fixture.ts",
      "headless-avoids-native: src/commands/catalog.ts → src/native/secrets.ts",
      "headless-avoids-tsx: src/ui/format.ts → src/ui/button.tsx",
      "native-adapters-are-native-only: src/ui/screen.tsx → src/ui/haptics.adapter.ts",
      "no-cycles: src/features/budgets/first.ts → src/features/budgets/second.ts → src/features/budgets/first.ts",
      "production-never-imports-tests: src/runtime.ts → test/server.ts",
      "same-directory-import-is-relative: src/session/expiry.ts → src/session/bearer.ts",
      "shared-owners-never-import-features: src/session/store.ts → src/commands/list.ts",
      "shared-owners-never-import-features: src/transport/ledger.ts → src/features/ledger/model.ts",
      "transport-sits-beneath-session: src/transport/http.ts → src/session/bearer.ts",
    ],
  });
});
