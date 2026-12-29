import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { RuleTester } from "oxlint/plugins-dev";
import effectGuards from "./effect-guards.js";
import effectRecovery from "./effect-recovery.js";
import testGuards from "./test-guards.js";
import testTimeouts from "./test-timeouts.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));

const routes = join(repository, "apps/web/src/app/routes.ts");

const elsewhere = join(repository, "apps/web/src/app/router.ts");

const tester = new RuleTester({
  languageOptions: { sourceType: "module", parserOptions: { lang: "ts" } },
});

const reporting = (messageId = "", codes = [""]) =>
  codes.map((code) => ({ code, errors: [{ messageId }] }));

const inFile = (filename = "", codes = [""]) => codes.map((code) => ({ code, filename }));

const fromEffect = (code = "") => `import { Effect, Option } from "effect"; ${code}`;

tester.run("no-catch-succeed-none", effectRecovery.rules["no-catch-succeed-none"], {
  valid: [
    ...[
      "Effect.orElseSucceed(Option.none);",
      "Effect.catch(() => Effect.succeed(0));",
      "Effect.catch(() => { return Effect.succeedNone; });",
      "Effect.catch((error) => Effect.succeedNone);",
      "Effect.catch(async () => Effect.succeedNone);",
      "Other.catch(() => Effect.succeedNone);",
      "Effect.catch(() => Other.succeedNone);",
      "const run = (Effect) => Effect.catch(() => Effect.succeedNone);",
      'const name = "catch"; Effect[name](() => Effect.succeedNone);',
    ].map(fromEffect),
    'import { Effect } from "./effect"; Effect.catch(() => Effect.succeedNone);',
    "Effect.catch(() => Effect.succeedNone);",
    'import type { Effect } from "effect"; Effect.catch(() => Effect.succeedNone);',
    'import { type Effect } from "effect"; Effect.catch(() => Effect.succeedNone);',
  ],
  invalid: reporting("catchSucceedNone", [
    fromEffect("Effect.catch(() => Effect.succeedNone);"),
    fromEffect("Effect.catch(task, () => Effect.succeedNone);"),
    fromEffect('Effect["catch"](() => Effect["succeedNone"]);'),
    'import { Effect as Fx } from "effect"; Fx.catch(() => Fx.succeedNone);',
    'import * as Fx from "effect/Effect"; Fx.catch(() => Fx.succeedNone);',
    'import { catch as recover, succeedNone } from "effect/Effect"; recover(() => succeedNone);',
  ]),
});

tester.run("no-tsx-tests", testGuards.rules["no-tsx-tests"], {
  valid: ["view.test.ts", "view.spec.ts", "view.tsx"].flatMap((name) => inFile(name, ["go();"])),
  invalid: ["go();", ""].map((code) => ({
    code,
    filename: "view.test.tsx",
    errors: [{ messageId: "tsxTest" }],
  })),
});

tester.run("no-custom-timeouts", testTimeouts.rules["no-custom-timeouts"], {
  valid: [
    'import { it } from "vitest"; it("adds", () => {});',
    'import { it } from "@effect/vitest"; it.effect.prop("adds", { amount }, () => program, { fastCheck: { numRuns: 20 } });',
    'import { it } from "vitest"; it.each([1000, 2000])("adds %s", () => {});',
    'import { it } from "vitest"; it("adds", () => { const test = fixture(); test.records.splice(1, 1); });',
    'import { it } from "vitest"; it("adds", (test) => { spawn("bun", { timeout: 1000 }); });',
    'import { it } from "vitest"; it.each(days)("adds %s", ({ day }) => { day.slice(0, 7); });',
    'import { it } from "vitest"; it.each(days)("adds %s", (day) => { day.slice(0, 7); });',
    'import { it } from "vitest"; it("adds", (test) => { test.task.name.slice(0, 7); });',
  ],
  invalid: reporting("customTimeout", [
    'import { it } from "vitest"; it("adds", () => {}, 30000);',
    'import { it as scenario } from "vitest"; scenario("adds", () => {}, 30_000);',
    'import { it } from "@effect/vitest"; it.live("adds", () => program, 30_000);',
    'import { it } from "@effect/vitest"; it.layer(ledger)((test) => { test.effect("adds", () => program, 30_000); });',
    'import { layer } from "@effect/vitest"; layer(ledger, { timeout: "30 seconds" })((it) => {});',
    'import { layer } from "@effect/vitest"; layer(ledger)("ledger", (test) => { test.effect("adds", () => program, 30_000); });',
    'import { it } from "vitest"; it.each([1, 2])("adds %s", () => {}, 30_000);',
    'import { describe } from "vitest"; describe("ledger", { timeout }, () => {});',
    'import { beforeAll } from "vitest"; beforeAll(() => {}, 30_000);',
  ]),
});

tester.run("no-module-mocks", testGuards.rules["no-module-mocks"], {
  valid: [
    'import { vi } from "vitest"; vi.fn(); vi.mocked(load); vi.spyOn(store, "load");',
    'import { mock } from "bun:test"; mock(() => 1);',
    'const run = (vi) => vi.mock("./store");',
    'const vi = { mock: (path) => path }; vi.mock("./store");',
    'import { vi } from "./vi"; vi.mock("./store");',
    'import { Layer } from "effect"; Layer.mock(Store, {});',
    'const vi = vi; vi.mock("./store");',
  ],
  invalid: reporting("moduleMock", [
    'import { vi } from "vitest"; vi.mock("./store");',
    'import { vi } from "vitest"; vi.doMock("./store");',
    'import { vitest } from "vitest"; vitest.mock("./store");',
    'import { vitest } from "vitest"; vitest.doMock("./store");',
    'import { jest } from "@jest/globals"; jest.mock("./store");',
    'import { jest } from "@jest/globals"; jest.doMock("./store");',
    'import { jest } from "@jest/globals"; jest.setMock("./store", {});',
    'import { jest } from "@jest/globals"; jest.unstable_mockModule("./store", make);',
    'import { mock } from "bun:test"; mock.module("./store", make);',
    'import { mock } from "node:test"; mock.module("./store", {});',
    'import { vi as double } from "vitest"; double.mock("./store");',
    'import * as runner from "vitest"; runner.vi.mock("./store");',
    'import { vi } from "vitest"; const double = vi; double.mock("./store");',
    'import { vi } from "vitest"; const { mock } = vi; mock("./store");',
    'import { vi } from "vitest"; const { mock: replace } = vi; replace("./store");',
    'import { vi } from "vitest"; vi["mock"]("./store");',
    'const { vi } = require("vitest"); vi.mock("./store");',
    'const { vi } = await import("vitest"); vi.mock("./store");',
    'vi.mock("./store");',
    'jest.mock("./store");',
  ]),
});

tester.run("no-react-test-tools", testGuards.rules["no-react-test-tools"], {
  valid: [
    "@playwright/test",
    "react-dom/client",
    "@effect/vitest",
    "@effect/atom-react",
    "./react-test-renderer",
    "./enzyme",
    "enzyme-notes",
  ].map((source) => `import "${source}"; export * from "${source}"; require("${source}");`),
  invalid: reporting("reactTestTool", [
    'import { render } from "@testing-library/react";',
    'import "@testing-library/jest-dom";',
    'import { create } from "react-test-renderer";',
    'import { act } from "react-dom/test-utils";',
    'import { mount } from "enzyme";',
    'import { render } from "@vitest/browser-react";',
    'import { render } from "@vitest/browser-react/pure";',
    'export { render } from "@testing-library/react";',
    'export * from "enzyme";',
    'await import("enzyme");',
    'require("enzyme");',
  ]),
});

const register = 'declare module "@tanstack/react-router" { interface Register { router: 1 } }';

tester.run("no-ordinary-interface", effectGuards.rules["no-ordinary-interface"], {
  valid: [...inFile(routes, [register]), "type Register = { router: 1 };"],
  invalid: [
    ...inFile(routes, [
      `${register} ${register}`,
      register.replace("Register", "Registry"),
      register.replace("react-router", "react-table"),
      "declare namespace Router { interface Register { router: 1 } }",
      "interface Register { router: 1 }",
    ]),
    ...inFile(elsewhere, [register]),
  ].map((example) => ({
    ...example,
    errors: [{ message: /aliases cannot be reopened by declaration merging/u }],
  })),
});

const factory = "export const createWebRouter = () => 1;";

tester.run("require-route-return-type", effectGuards.rules["require-route-return-type"], {
  valid: inFile(routes, [
    factory,
    "const path = (): string => '/'; function home(): string { return '/'; }",
    "const paths = routes.map((route) => route.path);",
  ]),
  invalid: [
    ...inFile(routes, [
      `${factory} ${factory}`,
      "export const createRouter = () => 1;",
      "export const createRouter = function () { return 1; };",
      "export function createWebRouter() { return 1; }",
      "const createWebRouter = () => 1;",
      "export const outer = (): void => { const createWebRouter = () => 1; };",
    ]),
    ...inFile(elsewhere, [factory]),
  ].map((example) => ({
    ...example,
    languageOptions: { parserOptions: { ignoreNonFatalErrors: true } },
    errors: [{ messageId: "routeReturnType" }],
  })),
});

tester.run("no-effect-promise", effectGuards.rules["no-effect-promise"], {
  valid: [fromEffect("Effect.tryPromise({ try: load, catch: toFailure });")],
  invalid: [
    {
      code: fromEffect("Effect.promise(load);"),
      errors: [{ message: /Effect\.tryPromise\(\{ try, catch \}\).*Cause\.UnknownError/u }],
    },
  ],
});

tester.run("no-type-cast", effectGuards.rules["no-type-cast"], {
  valid: ["Schema.decodeUnknownSync(Money)(value);"],
  invalid: [
    {
      code: "Function.cast(value);",
      errors: [{ message: /the owning Schema\. A custom guard must actually check/u }],
    },
  ],
});

tester.run("no-react-use-effect", effectGuards.rules["no-react-use-effect"], {
  valid: ['import { useState } from "react"; useState(0);'],
  invalid: [
    'import { useEffect } from "react";',
    'import * as React from "react"; React.useEffect(run);',
  ].map((code) => ({
    code,
    errors: [{ message: /event handlers.*narrow adapter.*explicit file-scoped exception/u }],
  })),
});

tester.run("no-nullable-type", effectGuards.rules["no-nullable-type"], {
  valid: ["type Row = { note: Option.Option<string> };"],
  invalid: [
    {
      code: "type Row = { note?: string };",
      errors: [{ message: /`Option\.Option<T>`.*discriminated union of valid states/u }],
    },
    {
      code: "type Note = string | null;",
      errors: [
        {
          message: /`Option\.Option<T>`.*`Option\.fromNullable`.*`Schema\.OptionFromNullOr\(S\)`/u,
        },
      ],
    },
  ],
});

const components = `import { cn } from "@/ui/class-names";
import { Alert } from "@/ui/components/alert";
import { Badge } from "@/ui/components/badge";
import { Button } from "@/ui/components/button";
import { CardContent } from "@/ui/components/card";
import { TableRow } from "@/ui/components/table";
`;

const view = (elements = [""]) =>
  `${components}
export const Probe = ({ tone }: Readonly<{ tone: string }>): React.JSX.Element => (
  <>
${elements.join("\n")}
  </>
);
`;

const restyled = [
  '<Alert className="bg-primary" />',
  '<Alert className="active:bg-primary" />',
  '<Button className="bg-primary">Guardar</Button>',
  '<Button className="p-4">Guardar</Button>',
  '<Button className="disabled:opacity-50">Guardar</Button>',
  '<Button className="hover:bg-primary">Guardar</Button>',
  '<Badge className="text-primary">Pro</Badge>',
  '<Badge className="px-4">Pro</Badge>',
  '<TableRow className="bg-muted" />',
  '<TableRow className="focus-visible:bg-muted" />',
];

const misdesigned = [
  ['<div className="bg-[#88CC20]" />', "shadcn(no-arbitrary-values)"],
  ['<div className={cn("bg-[#88CC20]")} />', "shadcn(no-arbitrary-values)"],
  ['<div className="bg-blue-500" />', "shadcn(no-raw-colors)"],
  ['<div style={{ color: "red" }} />', "shadcn(no-inline-styles)"],
  ['<div className="rounded-fidy-typo" />', "shadcn(no-unknown-classes)"],
  ["<Button className={tone}>Guardar</Button>", "shadcn(require-static-classes)"],
];

const probePath = (name = "") => `apps/web/src/.lint-${process.pid}-${name}`;

const cleanPath = probePath("clean.tsx");

const probes = [
  {
    name: "design.tsx",
    source: view([...restyled, ...misdesigned.map(([element = ""]) => element)]),
    expected: [
      ...restyled.map((element) => `shadcn(no-restyle) ${element}`),
      ...misdesigned.map(([element, rule]) => `${rule} ${element}`),
    ],
  },
  {
    name: "guards.test.tsx",
    source: `import { render } from "@testing-library/react";
import { Effect } from "effect";
vi.mock("./store");
export const recovered = Effect.catch(() => Effect.succeedNone);
`,
    expected: [
      "effect-recovery(no-catch-succeed-none) export const recovered = Effect.catch(() => Effect.succeedNone);",
      'test-guards(no-module-mocks) vi.mock("./store");',
      'test-guards(no-react-test-tools) import { render } from "@testing-library/react";',
      'test-guards(no-tsx-tests) import { render } from "@testing-library/react";',
    ],
  },
  {
    name: "interface.ts",
    source: "export interface Probe {\n  readonly id: string;\n}\n",
    expected: ["effect-guards(no-ordinary-interface) export interface Probe {"],
  },
  {
    name: "clean.tsx",
    source: view([
      '<Alert variant="destructive" />',
      '<Badge variant="success">Pro</Badge>',
      '<Button variant="outline" size="sm">Guardar</Button>',
      '<Button className="w-full">Guardar</Button>',
      '<TableRow interaction="clickable" />',
      '<div className="rounded-lg bg-card text-muted-foreground" />',
      '<CardContent className="flex flex-col gap-4">{tone}</CardContent>',
    ]).replace(/import \{ cn \}.*\n/u, ""),
    expected: [],
  },
].map((probe) => ({ ...probe, path: probePath(probe.name) }));

const run = async (command = "", args = [""]) => {
  const child = spawn(command, args, { cwd: repository });

  const [stdout, stderr] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);

  return { status: child.exitCode, stdout, stderr };
};

const guardWorkspace = mkdtempSync(join(tmpdir(), "fidy-lint-guards-"));

const removeFixtures = () => {
  rmSync(guardWorkspace, { recursive: true, force: true });

  for (const { path } of probes) rmSync(join(repository, path), { force: true });
};

process.once("exit", removeFixtures);

for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(1));

for (const { path, source } of probes) writeFileSync(join(repository, path), source);

const guardScript = "apps/server/scripts/check-lint-guards.ts";

for (const directory of [
  "apps/server/scripts",
  "apps/server/src",
  "apps/web/src",
  "infra/cloudflare",
]) {
  mkdirSync(join(guardWorkspace, directory), { recursive: true });
}

cpSync(join(repository, guardScript), join(guardWorkspace, guardScript));

symlinkSync(join(repository, "node_modules"), join(guardWorkspace, "node_modules"));

writeFileSync(
  join(guardWorkspace, "apps/web/src/capability.ts"),
  'export const walk = Symbol.iterator;\n\nexport const key = Symbol("key");\n'
);

const [lint, guard] = await Promise.all([
  run(join(repository, "node_modules/.bin/oxlint"), [
    "--config",
    ".oxlintrc.json",
    "--format=unix",
    ...probes.map(({ path }) => path),
  ]),
  run("bun", [join(guardWorkspace, guardScript)]),
]);

const findings = Array.from(
  lint.stdout.matchAll(/^(\S+):(\d+):\d+: .*? \[(?:Error|Warning)\/([^\]]+)\]$/gmsu),
  ([, path = "", line = "", rule = ""]) => ({ path, line: Number(line), rule })
);

const guardPlugins = /^(?:effect-guards|effect-recovery|shadcn|test-guards)\(/u;

assert.equal(lint.status, 1, lint.stderr);

for (const { path, source, expected } of probes) {
  const lines = source.split("\n");

  assert.deepEqual(
    findings
      .flatMap((finding) =>
        finding.path === path && guardPlugins.test(finding.rule)
          ? [`${finding.rule} ${lines[finding.line - 1]}`]
          : []
      )
      .sort(),
    expected.toSorted()
  );
}

assert.deepEqual(
  findings.filter(({ path }) => path === cleanPath),
  []
);

assert.equal(guard.status, 1);

assert.match(
  guard.stderr,
  /^error: apps\/web\/src\/capability\.ts:3: .*closure-backed behavior.*scalar schema before Schema\.brand.*a brand alone adds no runtime checks.*Symbol\.iterator remain allowed\.$/mu
);
