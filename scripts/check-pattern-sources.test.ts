import { BunFileSystem } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";

type Files = Readonly<Record<string, string>>;

const script = Bun.fileURLToPath(new URL("./check-pattern-sources.ts", import.meta.url));

const names = ["effect", "alchemy", "react", "dnd-kit"];

const reviewedPatch = "reviewed patch\n";

const source = (name: string): readonly [string, unknown] => [
  name,
  {
    repository: `https://example.com/${name}`,
    verifiedOn: "2026-01-31",
    snapshot: {
      manifest: `.repos/${name}/package.json`,
      version: "1.0.0",
      revision: "abc",
      revisionKind: "upstream-commit",
      provenance: "subtree",
      status: "historical",
    },
    packages: [{ name, manifest: "apps/web/package.json", version: "2.0.0" }],
    sourcePaths: [`.repos/${name}/index.ts`],
    patches:
      name === "alchemy"
        ? [
            {
              path: "patches/alchemy.patch",
              sha256: new Bun.CryptoHasher("sha256").update(reviewedPatch).digest("hex"),
            },
          ]
        : [],
  },
];

const pins = (react: string): string =>
  JSON.stringify({
    dependencies: { effect: "2.0.0", alchemy: "2.0.0", react },
    devDependencies: { "dnd-kit": "2.0.0" },
  });

const reviewed = {
  ...Object.fromEntries(
    names.flatMap((name) => [
      [`.repos/${name}/package.json`, '{"version":"1.0.0"}'],
      [`.repos/${name}/index.ts`, "export {};\n"],
    ])
  ),
  "package.json": '{"patchedDependencies":{"alchemy@2.0.0":"patches/alchemy.patch"}}',
  "apps/web/package.json": pins("2.0.0"),
  "patches/alchemy.patch": reviewedPatch,
  ".patterns/sources.json": JSON.stringify(Object.fromEntries(names.map(source))),
  ".patterns/INDEX.md": "[react](react.md)\n",
  ".patterns/react.md":
    "[index](INDEX.md#areas) [here](#hooks) [app](../apps/web/package.json) [docs](https://react.dev)\n",
};

const withoutEffectSource = Object.fromEntries(
  Object.entries(reviewed).filter(([path]) => path !== ".repos/effect/index.ts")
);

const drifted = {
  ...withoutEffectSource,
  ".repos/react/package.json": '{"version":"1.0.1"}',
  "apps/web/package.json": pins("2.1.0"),
  "patches/alchemy.patch": "changed patch\n",
  ".patterns/react.md": "[index](INDEX.md) [gone](gone.md#hooks)\n",
  ".patterns/unlisted.md": "Not in the index.\n",
};

const checkSources = Effect.fn(function* (files: Files) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-pattern-sources-" });

  return yield* Effect.tryPromise(() =>
    Promise.all(
      Object.entries(files).map(([path, content]) => Bun.write(`${root}/${path}`, content))
    ).then(() => {
      const child = Bun.spawn([process.execPath, script, "--root", root], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

      return Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
    })
  );
});

layer(BunFileSystem.layer, { concurrent: true })((it) => {
  it.effect("accepts historical snapshots that differ from the application versions", () =>
    Effect.gen(function* () {
      expect(yield* checkSources(reviewed)).toEqual({
        exitCode: 0,
        stdout: "Pattern sources: four snapshots, selected pins, patches and local links agree.\n",
        stderr: "",
      });
    })
  );

  it.effect("names every drifted pin, snapshot, patch, source path and pattern page", () =>
    Effect.gen(function* () {
      const { exitCode, stdout, stderr } = yield* checkSources(drifted);
      const [heading, ...findings] = stderr.trimEnd().split("\n");

      expect({ exitCode, stdout, heading }).toEqual({
        exitCode: 1,
        stdout: "",
        heading: "Pattern source check failed:",
      });
      expect(findings.toSorted()).toEqual([
        "- alchemy: patch content changed: patches/alchemy.patch",
        "- effect: missing source path .repos/effect/index.ts",
        "- react.md: broken local link gone.md",
        "- react: react changed from 2.0.0 to 2.1.0",
        "- react: snapshot version changed; review .repos/react/package.json",
        "- unlisted.md: missing INDEX.md entry",
      ]);
    })
  );
});
