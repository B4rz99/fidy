import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { type Cause, Effect, Exit, type Scope } from "effect";
import { build } from "vite";
import { expect } from "vitest";
import { validateProductionArtifact } from "../cloudflare/production-policy/artifact";
import { entryPreload } from "../entry-preload";
import { releaseMetadata } from "./release-metadata";

type Files = Readonly<Record<string, string>>;

const gitRevision = "0123456789abcdef".repeat(3).slice(0, 40);

const contractDigest = "fedcba9876543210".repeat(4);

const emptyDirectory = Effect.acquireRelease(
  Effect.tryPromise(() => mkdtemp(join(tmpdir(), "fidy-artifact-"))),
  (path) => Effect.tryPromise(() => rm(path, { recursive: true, force: true })).pipe(Effect.orDie)
);

const directoryWith = (files: Files): Effect.Effect<string, Cause.UnknownError, Scope.Scope> =>
  Effect.tap(emptyDirectory, (directory) =>
    Effect.forEach(Object.entries(files), ([path, contents]) =>
      Effect.tryPromise(() => Bun.write(join(directory, path), contents))
    )
  );

it.effect("preloads the shared entry chunk and leaves on-demand workspaces out of the page", () =>
  Effect.gen(function* () {
    const shell = yield* Effect.tryPromise(() =>
      Bun.file(new URL("../index.html", import.meta.url)).text()
    );

    const root = yield* directoryWith({
      "index.html": shell,
      "src/ui/assets/fidy-logo-192.png": "logo",
      "src/main.tsx": 'import("./app/render");\nimport("./app/bound-application");\n',
      "src/app/render.tsx":
        'import { shared } from "../shared";\nglobalThis.name = shared;\nimport("../workspace");\n',
      "src/app/bound-application.tsx":
        'import { shared } from "../shared";\nglobalThis.status = shared;\n',
      "src/shared.ts": 'export const shared = globalThis.name + "shared";\n',
      "src/workspace.ts": 'globalThis.name = "workspace";\n',
    });

    const built = yield* Effect.tryPromise(() =>
      build({
        root,
        configFile: false,
        logLevel: "silent",
        plugins: [entryPreload()],
        build: { write: false, minify: false },
      })
    );

    const files = [built].flat().flatMap((bundle) => ("output" in bundle ? bundle.output : []));

    const chunkOf = (module: string): string =>
      files.find(
        (file) => file.type === "chunk" && file.moduleIds.some((id) => id.endsWith(module))
      )?.fileName ?? `no chunk for ${module}`;

    const [html = ""] = files.flatMap((file) =>
      file.type === "asset" && file.fileName === "index.html" ? [String(file.source)] : []
    );

    const preloads = Array.from(
      html.matchAll(/<link rel="modulepreload"[^>]* href="\/([^"]+)"/gu),
      ([, name]) => name
    );

    const entryChunks = [
      "/src/app/render.tsx",
      "/src/app/bound-application.tsx",
      "/src/shared.ts",
    ].map(chunkOf);

    expect(entryChunks.filter((name) => !preloads.includes(name))).toStrictEqual([]);
    expect(new Set(preloads).size).toBe(preloads.length);
    expect(chunkOf("/src/workspace.ts")).toMatch(/^assets\/workspace-/u);
    expect(html).not.toContain("workspace-");
    const charset = html.search(/<meta charset="utf-8"/iu);
    expect(charset).toBeGreaterThan(0);
    expect(charset).toBeLessThan(Math.min(1024, html.indexOf("modulepreload")));
  })
);

it("identifies a release by its Git revision and contract digest", () => {
  expect(releaseMetadata({ gitRevision, contractDigest })).toStrictEqual({
    gitRevision,
    contractDigest,
  });
});

const invalidRevision = "Git revision must be 40 lowercase hexadecimal characters";

const invalidDigest = "Contract digest must be 64 lowercase hexadecimal characters";

it.each([
  [{ gitRevision: gitRevision.slice(1) }, invalidRevision],
  [{ gitRevision: `${gitRevision}0` }, invalidRevision],
  [{ gitRevision: gitRevision.toUpperCase() }, invalidRevision],
  [{ contractDigest: contractDigest.slice(1) }, invalidDigest],
  [{ contractDigest: `${contractDigest}0` }, invalidDigest],
  [{ contractDigest: contractDigest.toUpperCase() }, invalidDigest],
])("refuses a release identified by %j", (identity, message) => {
  expect(() => releaseMetadata({ gitRevision, contractDigest, ...identity })).toThrow(message);
});

const asset = "assets/index-AbCd1234.js";

const artifact = {
  "index.html": `<script type="module" src="/${asset}"></script>`,
  _headers: "/*\n  X-Frame-Options: DENY\n",
  "deployment-metadata.json": JSON.stringify({ gitRevision, contractDigest }),
  [asset]: "globalThis.name = 1;",
};

const validate = (directory: string): Effect.Effect<Exit.Exit<void, string>> =>
  Effect.tryPromise({
    try: () =>
      validateProductionArtifact({
        directory,
        expectedSha: gitRevision,
        expectedDigest: contractDigest,
      }),
    catch: String,
  }).pipe(Effect.exit);

it.effect.each<Files>([{}, { "robots.txt": "User-agent: *", _redirects: "/a /b 301" }])(
  "accepts a Production artifact of the required files, one hashed asset and %j",
  (files) =>
    Effect.gen(function* () {
      const directory = yield* directoryWith({ ...artifact, ...files });
      expect(yield* validate(directory)).toStrictEqual(Exit.succeed(undefined));
    })
);

const forbidden = (path: string): string => `forbidden production artifact path: ${path}`;

it.effect.each<Readonly<{ files: Files; message: string }>>([
  { files: { "private.txt": "" }, message: forbidden("private.txt") },
  { files: { ".env": "" }, message: forbidden(".env") },
  { files: { "assets/server-AbCd1234.js": "" }, message: forbidden("assets/server-AbCd1234.js") },
  { files: { [`${asset}.map`]: "{}" }, message: forbidden(`${asset}.map`) },
  {
    files: { "assets/plain.js": "" },
    message: "production artifact asset is not content-hashed: assets/plain.js",
  },
  {
    files: { "index.html": '<script src="/assets/gone-AbCd1234.js"></script>' },
    message: "production artifact shell references a missing hashed asset: assets/gone-AbCd1234.js",
  },
  {
    files: { [asset]: 'import "node_modules/effect/dist/sql/SqlClient.js";' },
    message: `forbidden server or Secret material in production artifact: ${asset}`,
  },
])("refuses a Production artifact: $message", ({ files, message }) =>
  Effect.gen(function* () {
    const directory = yield* directoryWith({ ...artifact, ...files });
    expect(yield* validate(directory)).toStrictEqual(Exit.fail(`Error: ${message}`));
  })
);

it.effect("refuses a Production artifact with a link among its assets", () =>
  Effect.gen(function* () {
    const directory = yield* directoryWith(artifact);
    const link = "assets/extra-AbCd1234.js";
    yield* Effect.tryPromise(() => symlink(join(directory, asset), join(directory, link)));
    expect(yield* validate(directory)).toStrictEqual(Exit.fail(`Error: ${forbidden(link)}`));
  })
);
