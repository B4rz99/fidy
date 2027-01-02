import { Schema } from "effect";
import { expect, it } from "vitest";
import { suppressionsIn } from "./check-lint-suppressions";

const root = new URL("../", import.meta.url).pathname;

const readJson = <A>(schema: Schema.Codec<A, unknown>, path: string): Promise<A> =>
  Bun.file(root + path)
    .json()
    .then(Schema.decodeUnknownSync(schema));

const diagnosticsOptOut = "@effect" + "-diagnostics";

it.each([
  `// ${diagnosticsOptOut}-next-line asyncFunction:off`,
  `/* ${diagnosticsOptOut} globalFetch:off */`,
  `// oxlint${"-disable"}-next-line no-console`,
  `/* eslint${"-disable"} */`,
])("reports %s with its file, line and source", (directive) => {
  expect(
    suppressionsIn({ file: "a.ts", contents: `const a = 1;\r\n  ${directive}\nconst b = 2;\n` })
  ).toStrictEqual([{ file: "a.ts", line: 2, source: directive }]);
});

it("reports the protected diagnostics that a JSON config switches off", () => {
  const protectedDiagnostics = [
    '"asyncFunction": "off",',
    '"globalFetch": "off",',
    '"missingPipeableSignature": "off",',
    '"newPromise":"off",',
    '"strictBooleanExpressions": "off",',
  ];

  const contents = [
    ...protectedDiagnostics,
    '"nodeBuiltinImport": "off",',
    '"newPromise": "error"',
  ].join("\n");

  expect(suppressionsIn({ file: "tsconfig.json", contents })).toStrictEqual(
    protectedDiagnostics.map((source, index) => ({
      file: "tsconfig.json",
      line: index + 1,
      source,
    }))
  );
  expect(suppressionsIn({ file: "config.ts", contents })).toStrictEqual([]);
});

const Severities = Schema.Record(Schema.String, Schema.String);

const Override = Schema.Struct({
  include: Schema.Array(Schema.String),
  options: Schema.Struct({ diagnosticSeverity: Severities }),
});

const TsConfig = Schema.Struct({
  compilerOptions: Schema.Struct({
    plugins: Schema.Tuple([Schema.Struct({ overrides: Schema.Array(Override) })]),
  }),
});

const diagnosticsOff = ({ include, options }: typeof Override.Type): ReadonlyArray<string> =>
  Object.entries(options.diagnosticSeverity).flatMap(([diagnostic, severity]) =>
    severity === "off" ? include.map((file) => `${diagnostic} ${file}`) : []
  );

it("switches Effect diagnostics off only for the reviewed files", () =>
  readJson(TsConfig, "tsconfig.base.json").then(({ compilerOptions }) => {
    const off = compilerOptions.plugins[0].overrides.flatMap(diagnosticsOff);

    expect(off.toSorted()).toStrictEqual([
      "nodeBuiltinImport ./apps/cli/src/credential/internal/local-path.ts",
      "nodeBuiltinImport ./apps/web/cloudflare/production-policy/artifact.ts",
      "nodeBuiltinImport ./apps/web/scripts/build-production.test.ts",
      "nodeBuiltinImport ./apps/web/scripts/check-browser-bundle.test.ts",
      "nodeBuiltinImport ./scripts/document-parsing/check.ts",
      "nodeBuiltinImport ./scripts/document-parsing/extraction-proof.ts",
      "nodeBuiltinImport ./scripts/document-parsing/protected-document-proof.ts",
      "nodeBuiltinImport ./scripts/mcp/native-confirmation-hosts.ts",
      "nodeBuiltinImport ./scripts/mcp/production-journey.ts",
      "nodeBuiltinImport ./scripts/mcp/production-native.test.ts",
      "nodeBuiltinImport ./scripts/mcp/production-native.ts",
      "strictEffectProvide ./apps/cli/src/main.ts",
      "strictEffectProvide ./infra/cloudflare/alchemy.run.ts",
      "strictEffectProvide ./scripts/dev-browser.ts",
      "strictEffectProvide ./scripts/document-parsing/xlsx-work.ts",
      "strictEffectProvide ./scripts/mcp/native-confirmation-hosts.ts",
      "strictEffectProvide ./scripts/mcp/production-catalog.test.ts",
      "strictEffectProvide ./scripts/mcp/production-journey.ts",
      "strictEffectProvide ./scripts/mcp/production-native.test.ts",
      "strictEffectProvide ./scripts/titular-requests/main.ts",
      "strictEffectProvide ./scripts/titular-requests/runtime.test.ts",
    ]);
  }));

const OxlintConfig = Schema.Struct({
  overrides: Schema.Array(
    Schema.Struct({
      files: Schema.Array(Schema.String),
      rules: Schema.Record(Schema.String, Schema.Unknown),
    })
  ),
});

const isOff = (setting: unknown): boolean =>
  ["off", "allow", 0].some((level) => [setting].flat()[0] === level);

const alwaysOn = [
  "typescript/no-unsafe-argument",
  "typescript/no-unsafe-assignment",
  "typescript/no-unsafe-call",
  "typescript/no-unsafe-member-access",
  "typescript/no-unsafe-return",
  "no-await-in-loop",
  "max-depth",
  "max-params",
];

it("keeps the protected oxlint rules on in every override", () =>
  readJson(OxlintConfig, ".oxlintrc.json").then(({ overrides }) => {
    const filesWithout = (rule: string): ReadonlyArray<string> =>
      overrides.flatMap(({ files, rules }) => (isOff(rules[rule]) ? files : []));

    expect(alwaysOn.flatMap(filesWithout)).toStrictEqual([]);
    expect(
      overrides.filter(({ rules }) => Object.hasOwn(rules, "effect-guards/no-nullable-type"))
    ).toStrictEqual([]);

    const withoutComplexity = filesWithout("complexity");
    expect(withoutComplexity).not.toStrictEqual([]);
    expect(
      ["apps/server/tools/contracts/generate.ts", "scripts/oxlint/dictionary-types.js"].filter(
        (file) => withoutComplexity.some((pattern) => new Bun.Glob(pattern).match(file))
      )
    ).toStrictEqual([]);

    expect(
      overrides.filter(({ rules }) => isOff(rules["typescript/explicit-function-return-type"]))
    ).toStrictEqual([
      {
        files: ["apps/web/src/app/routes.ts"],
        rules: {
          "typescript/explicit-function-return-type": "off",
          "effect-guards/require-route-return-type": "error",
        },
      },
    ]);
  }));
