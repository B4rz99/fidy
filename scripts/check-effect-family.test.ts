import { BunFileSystem } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";

const script = Bun.fileURLToPath(new URL("./check-effect-family.ts", import.meta.url));

type Selections = Readonly<Record<string, string>>;

type Section = "dependencies" | "devDependencies" | "overrides";

type Manifest = Readonly<Partial<Record<Section, Selections>>>;

type Repository = Readonly<{
  manifests: Readonly<Record<string, Manifest>>;
  workspaces: Readonly<Record<string, Manifest>>;
  packages: Selections;
  lockedOverrides: Readonly<Record<string, string | Selections>>;
}>;

const repositoryFiles = (repository: Repository): ReadonlyArray<readonly [string, string]> => [
  ...Object.entries(repository.manifests).map(
    ([path, manifest]) => [path, JSON.stringify(manifest)] as const
  ),
  [
    "bun.lock",
    JSON.stringify({
      workspaces: repository.workspaces,
      overrides: repository.lockedOverrides,
      packages: Object.fromEntries(
        Object.entries(repository.packages).map(([key, resolved]) => [key, [resolved, "", {}]])
      ),
    }),
  ],
];

const checkFamily = Effect.fn(function* (repository: Repository) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-effect-family-" });

  return yield* Effect.tryPromise(() =>
    Promise.all(
      repositoryFiles(repository).map(([path, content]) => Bun.write(`${root}/${path}`, content))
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
      ]).then(([exitCode, stdout, stderr]) => ({
        exitCode,
        stdout,
        stderr: stderr.replaceAll(root, "<root>"),
      }));
    })
  );
});

const agreeing = (version: string): Repository => {
  const root: Manifest = {
    dependencies: { effect: version, "@effect/platform-bun": version },
    devDependencies: { "@effect/vitest": version, "@effect/language-service": "0.60.0" },
    overrides: { effect: version, "@effect/platform-node-shared": version, vite: "7.1.0" },
  };

  const server: Manifest = { dependencies: { "@effect/sql-d1": version } };

  return {
    manifests: { "package.json": root, "apps/server/package.json": server },
    workspaces: { "": root, "apps/server": server },
    packages: {
      effect: `effect@${version}`,
      "@effect/language-service": "@effect/language-service@0.60.0",
      "@effect/platform-bun": `@effect/platform-bun@${version}`,
      "@effect/platform-node-shared": `@effect/platform-node-shared@${version}`,
      "@effect/sql-d1": `@effect/sql-d1@${version}`,
    },
    lockedOverrides: {
      effect: version,
      "@effect/sql-sqlite-do@^4.0.0": { ".": version },
      vite: "7.1.0",
      "esbuild@^0.25.0": { ".": "0.27.0" },
    },
  };
};

const selecting = (version: string): Repository => ({
  ...agreeing("4.2.1"),
  manifests: {
    "package.json": { dependencies: { effect: version } },
    "apps/server/package.json": {},
  },
});

const selected = "4.0.0-rc.2";

const conflicting: Repository = {
  manifests: {
    "package.json": {
      dependencies: { effect: selected, "@effect/platform-bun": `^${selected}` },
      devDependencies: { "@effect/vitest": "4.0.0-beta.9" },
      overrides: {
        effect: "4.0.0-rc.1",
        "@effect/platform-node": `^${selected}`,
        "@effect/platform-node-shared": selected,
        "@effect/sql-sqlite-do@^4.0.0": "4.0.1",
      },
    },
    "apps/server/package.json": {
      dependencies: {
        "@effect/sql-d1": "4.0.0-rc.3",
        "@effect/ai-openai": "4.0.1",
        "@effect/ai-anthropic": "5.0.0",
      },
    },
  },
  workspaces: { "": { dependencies: { effect: "4.0.0-rc.1" } }, "apps/server": {} },
  packages: {
    effect: `effect@${selected}`,
    "effect@3.19.0": "effect@3.19.0",
    "@effect/platform-browser": `@effect/platform-browser@${selected}`,
    "@effect/platform-node": `@effect/platform-node@${selected}`,
    "@effect/platform-node-shared": "@effect/platform-node-shared@4.0.0-rc.3",
    "@effect/sql-sqlite-do": `@effect/sql-sqlite-do@${selected}`,
  },
  lockedOverrides: {
    "@effect/ai-google": "4.0.0",
    "@effect/sql-pg@^4.0.0": { ".": "4.1.0" },
  },
};

layer(BunFileSystem.layer, { concurrent: true })((it) => {
  it.effect.each(["4.0.0-beta.12", "4.2.1"])("accepts one exact family at %s", (version) =>
    Effect.gen(function* () {
      expect(yield* checkFamily(agreeing(version))).toEqual({
        exitCode: 0,
        stdout: `Effect dependency family: ${version}; 4 direct and 4 locked packages agree.\n`,
        stderr: "",
      });
    })
  );

  it.effect.each(["^4.2.1", "5.0.0"])("refuses to select Effect %s", (version) =>
    Effect.gen(function* () {
      expect(yield* checkFamily(selecting(version))).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: `Effect dependency family check failed:\n- effect: ${version} (<root>/package.json)\n`,
      });
    })
  );

  it.effect("names every package, lockfile entry and override outside the selected version", () =>
    Effect.gen(function* () {
      const { exitCode, stdout, stderr } = yield* checkFamily(conflicting);

      expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
      expect(stderr.split("\n")).toEqual([
        "Effect dependency family check failed; selected 4.0.0-rc.2:",
        "- @effect/platform-bun: ^4.0.0-rc.2 (<root>/package.json)",
        "- @effect/vitest: 4.0.0-beta.9 (<root>/package.json)",
        "- @effect/sql-d1: 4.0.0-rc.3 (<root>/apps/server/package.json)",
        "- @effect/ai-openai: 4.0.1 (<root>/apps/server/package.json)",
        "- @effect/ai-anthropic: 5.0.0 (<root>/apps/server/package.json)",
        "- effect: 3.19.0 (bun.lock)",
        "- @effect/platform-node-shared: 4.0.0-rc.3 (bun.lock)",
        "- effect: 4.0.0-rc.1 (bun.lock workspace .)",
        "- effect override: 4.0.0-rc.1 (<root>/package.json)",
        "- @effect/platform-node override: ^4.0.0-rc.2 (<root>/package.json)",
        "- @effect/sql-sqlite-do@^4.0.0 override: 4.0.1 (<root>/package.json)",
        "- @effect/ai-google override: 4.0.0 (bun.lock overrides)",
        "- @effect/sql-pg@^4.0.0 override: 4.1.0 (bun.lock overrides)",
        "- @effect/platform-browser override: missing (package.json)",
        "- @effect/platform-node override: ^4.0.0-rc.2 (package.json)",
        "",
      ]);
    })
  );
});
