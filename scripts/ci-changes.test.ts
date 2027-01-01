import { BunFileSystem } from "@effect/platform-bun";
import { expect, it, layer } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import {
  selectChecks,
  selectMobileChecks,
  selectNativeChecks,
  selectNativeHarness,
  selectStackPlans,
} from "./ci-changes";

type Paths = ReadonlyArray<string>;

type Selector = (paths: Paths) => boolean;

const documents = Array.from({ length: 350 }, (_, index) => `.agents/notes/${index}.md`);

it.each<readonly [string, Selector, Readonly<{ runs: Paths; skips: Paths }>]>([
  [
    "native CLI checks",
    selectNativeChecks,
    {
      runs: [
        "apps/cli/src/main.ts",
        "apps/server/src/api.ts",
        "scripts/cli-release/package.ts",
        "scripts/cli-release/NOTICES.md",
        "scripts/install-bun.sh",
        ".github/actions/bun-install/action.yml",
        ".github/workflows/cli-release.yml",
        "bun.lock",
        "package.json",
        "apps/web/package.json",
        "tsconfig.base.json",
        "patches/effect.patch",
        "unknown/file.ts",
      ],
      skips: [
        "apps/web/src/main.tsx",
        "apps/site/src/pages/index.astro",
        "apps/docs/src/content/start.mdx",
        "infra/cloudflare/alchemy.run.ts",
        "apps/server/src/tokens/scopes.test.ts",
        "apps/server/src/tokens/store.adapter.test.ts",
        "tools/mutation/run.mjs",
        "tools/mcp-inspector/bun.lock",
        "README.md",
        "docs/adr/0070-privacy.md",
        ".oxlintrc.json",
        "dependency-policy.json",
        ".fluidattacks/sast.yaml",
        ".gitleaks.toml",
      ],
    },
  ],
  [
    "the Android emulator",
    selectMobileChecks,
    {
      runs: [
        "apps/mobile/src/app/index.tsx",
        "apps/mobile/app.config.ts",
        "apps/mobile/.maestro/login.yaml",
        "apps/server/src/api.ts",
        "apps/server/src/client.ts",
        "apps/server/src/declarations.ts",
        "apps/server/src/budgets/declarations.ts",
        "apps/server/src/kernel/money.pure.ts",
        "scripts/android-dev-client.ts",
        "scripts/dev-app-api.ts",
        "scripts/dev-browser-api.ts",
        ".github/actions/android-dev-client/action.yml",
        ".github/actions/bun-install/action.yml",
        ".github/actions/bun-runtime/action.yml",
        ".github/workflows/android-emulator.yml",
        "bun.lock",
        "package.json",
        "patches/effect.patch",
      ],
      skips: [
        "apps/mobile/README.md",
        "apps/mobile/test/remote-mode.test.ts",
        "apps/server/src/budgets/store.ts",
        "apps/server/src/kernel/money.pure.test.ts",
        "apps/server/src/agent/provider.test-fixture.ts",
        "apps/web/src/main.tsx",
        ".github/actions/configure-alchemy-cloudflare-profile/action.yml",
        ".github/workflows/ci.yml",
        "README.md",
      ],
    },
  ],
  [
    "the native harness",
    selectNativeHarness,
    {
      runs: [
        "apps/cli/test/process.test-fixture.ts",
        "scripts/cli-release/test-native.ts",
        ".github/actions/bun-install/action.yml",
        ".github/workflows/ci.yml",
      ],
      skips: [
        "apps/cli/src/main.ts",
        "apps/server/src/api.ts",
        "scripts/cli-release/package.ts",
        ".github/workflows/cli-release.yml",
        "apps/cli/test/README.md",
      ],
    },
  ],
])("selects %s for its own inputs only", (_, select, { runs, skips }) => {
  expect([...runs, ...skips].filter((path) => select([path]))).toStrictEqual(runs);
  expect(select([])).toBe(false);
  expect(select(skips)).toBe(false);
  expect(select([...documents, ...runs.slice(0, 1)])).toBe(true);
});

type Job = keyof ReturnType<typeof selectChecks>;

const planOf = (jobs: ReadonlyArray<Job>): ReturnType<typeof selectChecks> => ({
  builds: jobs.includes("builds"),
  unit: jobs.includes("unit"),
  "cloudflare-adapters": jobs.includes("cloudflare-adapters"),
  "cloudflare-infra": jobs.includes("cloudflare-infra"),
  "security-sast": jobs.includes("security-sast"),
  "security-sca": jobs.includes("security-sca"),
});

const clientJobs = ["builds", "unit", "cloudflare-infra", "security-sast"] as const;

const serverJobs = [...clientJobs, "cloudflare-adapters"] as const;

it.each<Readonly<{ change: string; jobs: ReadonlyArray<Job>; paths: Paths }>>([
  {
    change: "prose, agent guidance and settings without a job",
    jobs: [],
    paths: [
      "README.md",
      "docs/adr/0070-privacy.md",
      ".agents/skills/tdd/SKILL.md",
      ".claude/notes.md",
      ".patterns/INDEX.md",
      "apps/server/ARCHITECTURE.md",
      ".oxlintrc.ui.json",
      ".oxfmtrc.json",
      "lefthook.yml",
      "scripts/comment-baseline.txt",
      ".gitleaks.toml",
      ".trufflehog-exclude-paths.txt",
      ".fluidattacks/secrets.yaml",
    ],
  },
  {
    change: "web, site and mobile source",
    jobs: clientJobs,
    paths: [
      "apps/web/src/main.tsx",
      "apps/site/src/pages/index.astro",
      "apps/mobile/src/app/index.tsx",
    ],
  },
  {
    change: "server source, server fixtures and infrastructure",
    jobs: serverJobs,
    paths: [
      "apps/server/src/api.ts",
      "apps/server/src/agent/provider.test-fixture.ts",
      "apps/server/tools/fixtures/answer.md",
      "infra/cloudflare/alchemy.run.ts",
    ],
  },
  {
    change: "CLI source",
    jobs: ["builds", "unit", "security-sast"],
    paths: ["apps/cli/src/main.ts"],
  },
  {
    change: "docs content",
    jobs: ["builds", "security-sast"],
    paths: ["apps/docs/src/content/start.mdx"],
  },
  {
    change: "standalone tools",
    jobs: ["security-sast", "security-sca"],
    paths: [
      "tools/mutation/run.mjs",
      "tools/mutation/package.json",
      "tools/mcp-inspector/transport-fixture.mjs",
      "tools/mcp-inspector/bun.lock",
    ],
  },
  {
    change: "server unit tests",
    jobs: ["unit", "security-sast"],
    paths: ["apps/server/src/tokens/scopes.test.ts"],
  },
  {
    change: "server adapter tests",
    jobs: ["cloudflare-adapters", "security-sast"],
    paths: ["apps/server/src/tokens/store.adapter.test.ts"],
  },
  {
    change: "lint and dependency policy",
    jobs: ["unit"],
    paths: [".oxlintrc.json", "dependency-policy.json"],
  },
  { change: "the SCA policy", jobs: ["security-sca"], paths: [".fluidattacks/sca.yaml"] },
  { change: "the SAST policy", jobs: ["security-sast"], paths: [".fluidattacks/sast.yaml"] },
  {
    change: "dependency inputs, shared configuration and unknown owners",
    jobs: [...serverJobs, "security-sca"],
    paths: [
      "package.json",
      "apps/web/package.json",
      "bun.lock",
      "tools/astro/package-lock.json",
      "tools/astro/pnpm-lock.yaml",
      ".agents/skills/shadcn/package.json",
      ".agents/tools/requirements-dev.txt",
      "apps/mobile/android/build.gradle",
      "apps/mobile/android/gradle.lockfile",
      "tools/scanner/packages.lock.json",
      "tools/scanner/scanner.csproj",
      "bunfig.toml",
      "tsconfig.base.json",
      "scripts/verify.ts",
      ".github/workflows/ci.yml",
      "docs/evidence.json",
      "unknown/file.ts",
    ],
  },
])("plans the checks for $change", ({ jobs, paths }) => {
  expect(paths.map((path) => [path, selectChecks([path])])).toStrictEqual(
    paths.map((path) => [path, planOf(jobs)])
  );
});

it("plans no check for no paths and joins the checks of several", () => {
  expect(selectChecks([])).toStrictEqual(planOf([]));
  expect(selectChecks(["apps/docs/astro.config.ts", ".fluidattacks/sca.yaml"])).toStrictEqual(
    planOf(["builds", "security-sast", "security-sca"])
  );
});

type Stack = keyof ReturnType<typeof selectStackPlans>;

it.each<Readonly<{ stacks: ReadonlyArray<Stack>; paths: Paths }>>([
  { stacks: ["site"], paths: ["apps/site/src/pages/index.astro"] },
  { stacks: ["app", "site"], paths: ["apps/server/src/api.ts"] },
  { stacks: ["docs"], paths: ["apps/docs/src/content/start.mdx"] },
  { stacks: ["app"], paths: ["apps/web/src/main.tsx"] },
  {
    stacks: ["app", "site", "docs"],
    paths: ["bun.lock", "apps/web/package.json", "apps/server/package.json"],
  },
  {
    stacks: [],
    paths: [
      "README.md",
      "apps/server/ARCHITECTURE.md",
      "apps/cli/src/main.ts",
      "apps/server/src/tokens/scopes.test.ts",
      "apps/server/src/agent/provider.test-fixture.ts",
      "apps/web/test/app/routes.test.tsx",
      "apps/site/test/pages.test.ts",
      "tools/mutation/package.json",
    ],
  },
])("plans the deployment of $stacks for $paths", ({ stacks, paths }) => {
  const plan = {
    app: stacks.includes("app"),
    site: stacks.includes("site"),
    docs: stacks.includes("docs"),
  };

  expect(paths.map((path) => [path, selectStackPlans([path])])).toStrictEqual(
    paths.map((path) => [path, plan])
  );
});

const run = (
  command: ReadonlyArray<string>,
  options: Readonly<{ cwd: string; env: Readonly<Record<string, string>>; stdin: string }>
): Effect.Effect<Readonly<{ exitCode: number; stdout: string; stderr: string }>> =>
  Effect.tryPromise(() => {
    const child = Bun.spawn([...command], {
      cwd: options.cwd,
      env: { PATH: Bun.env.PATH, ...options.env },
      stdin: new Blob([options.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });

    return Promise.all([child.exited, child.stdout.text(), child.stderr.text()]).then(
      ([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr })
    );
  }).pipe(Effect.orDie);

const commit = (branch: string, changes: ReadonlyArray<string>): string =>
  [
    `commit refs/heads/${branch}`,
    "committer Fidy <fidy@example.com> 0 +0000",
    "data 0",
    ...changes,
    "",
  ].join("\n");

const added = (path: string): string => `M 100644 inline ${path}\ndata 5\nsame\n`;

const history = [
  commit("fork", [added("apps/cli/src/moved.ts")]),
  commit("base", ["from refs/heads/fork", added("infra/cloudflare/only-on-base.ts")]),
  commit("head", [
    "from refs/heads/fork",
    ...documents.map(added),
    "R apps/cli/src/moved.ts apps/docs/src/moved.ts",
  ]),
].join("");

layer(BunFileSystem.layer)((it) => {
  it.effect("writes the plan of everything the branch changed since its merge base", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-ci-changes-" });

      const setup = yield* run(
        [
          "sh",
          "-c",
          "git init --quiet --bare && git fast-import --quiet && git rev-parse base head",
        ],
        { cwd, env: {}, stdin: history }
      );

      expect(setup).toMatchObject({ exitCode: 0, stderr: "" });
      const [base = "", head = ""] = setup.stdout.split("\n");

      const select = (baseSha: string, output: string): ReturnType<typeof run> =>
        run([process.execPath, new URL("ci-changes.ts", import.meta.url).pathname], {
          cwd,
          env: { PR_BASE_SHA: baseSha, PR_HEAD_SHA: head, GITHUB_OUTPUT: `${cwd}/${output}` },
          stdin: "",
        });

      const [planned, unknown] = yield* Effect.all(
        [select(base, "planned"), select("0".repeat(39) + "1", "unknown")],
        { concurrency: 2 }
      );

      expect(planned).toMatchObject({ exitCode: 0, stderr: "" });
      expect(yield* fs.readFileString(`${cwd}/planned`)).toBe(
        [
          "builds=true",
          "unit=true",
          "cloudflare-adapters=false",
          "cloudflare-infra=false",
          "security-sast=true",
          "security-sca=false",
          "cli-native=true",
          "cli-native-harness=false",
          "mobile-android=false",
          'plan-stacks=["docs"]',
          "source-partitions=2",
          "source-sca-partition=3",
          "",
        ].join("\n")
      );
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain("Cannot determine the PR diff");
      expect(yield* fs.exists(`${cwd}/unknown`)).toBe(false);
    })
  );
});

it.each([
  "apps/server/src/transactions/native-history-channels.adapter.test.ts",
  "apps/server/src/transactions/declarations.ts",
  "apps/server/src/canonical-policy/declarations.ts",
  "apps/server/src/canonical-catalog/declarations.ts",
  "apps/server/tools/cloudflare/test-shards.ts",
  "apps/server/tools/cloudflare/vitest.config.ts",
  "scripts/transaction-isolation.ts",
  "scripts/transaction-isolation.test.ts",
  "scripts/merge-gate.ts",
  "scripts/ci-changes.ts",
  "apps/server/src/test-support/financial-user-store.test-fixture.ts",
  "apps/server/tools/cloudflare/test-sequencer.ts",
  ".github/workflows/ci.yml",
])("requires adapter evidence for %s", (path) => {
  expect(selectChecks([path])["cloudflare-adapters"]).toBe(true);
});
