import { BunFileSystem } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { type Cause, Effect, FileSystem } from "effect";
import { expect } from "vitest";

const script = Bun.fileURLToPath(new URL("./check-pushed-secrets.ts", import.meta.url));

const absent = "0".repeat("da39a3ee5e6b4b0d3255bfef95601890afd80709".length);

const gitleaks = `#!/bin/sh
for argument; do
  case "$argument" in --log-opts=*) options=\${argument#--log-opts=} ;; esac
done
found=$(git log --format=%s -S GITLEAKS_SECRET $options | sort -u)
[ -z "$found" ] || { printf 'gitleaks: %s\\n' "$found"; exit 1; }
`;

const trufflehog = `#!/bin/sh
for argument; do
  case "$argument" in
    --since-commit=*) since=\${argument#--since-commit=} ;;
    --branch=*) branch=\${argument#--branch=} ;;
    --fail) status=183 ;;
  esac
done
found=$(git -C "\${2#file://}" log --format=%s -S TRUFFLEHOG_SECRET "$since..$branch" | sort -u)
[ -z "$found" ] || { printf 'trufflehog: %s\\n' "$found"; exit "\${status:-0}"; }
`;

type Outcome = Readonly<{ exitCode: number; stdout: string; stderr: string }>;

type Commit = Readonly<{
  ref: string;
  subject: string;
  parents: string;
  change: string;
}>;

const write = (path: string, content: string): string =>
  `M 100644 inline ${path}\ndata ${content.length}\n${content}\n`;

const importStream = (commits: ReadonlyArray<Commit>): string =>
  commits
    .map(
      ({ ref, subject, parents, change }) =>
        `commit ${ref}\ncommitter Fidy <test@fidy.invalid> 0 +0000\ndata ${subject.length}\n${subject}\n${parents}${change}\n`
    )
    .join("");

const trunk = "refs/remotes/origin/trunk";

const sideBranch = (name: string, secret: string): ReadonlyArray<Commit> => [
  {
    ref: `refs/heads/${name}-side`,
    subject: "add secret",
    parents: `from ${trunk}\n`,
    change: write("side.txt", secret),
  },
  {
    ref: `refs/heads/${name}-side`,
    subject: "remove secret",
    parents: "",
    change: "D side.txt\n",
  },
  {
    ref: `refs/heads/${name}`,
    subject: "work",
    parents: `from ${trunk}\n`,
    change: write("work.txt", "work"),
  },
  {
    ref: `refs/heads/${name}`,
    subject: "merge side branch",
    parents: `merge refs/heads/${name}-side\n`,
    change: "",
  },
];

const history: ReadonlyArray<Commit> = [
  { ref: trunk, subject: "root", parents: "", change: write("root.txt", "root") },
  ...sideBranch("gitleaks-secret", "GITLEAKS_SECRET"),
  ...sideBranch("trufflehog-secret", "TRUFFLEHOG_SECRET"),
  ...sideBranch("clean", "nothing private"),
  {
    ref: "refs/heads/merge-secret",
    subject: "merge that adds a secret",
    parents: "from refs/heads/clean\nmerge refs/heads/clean-side\n",
    change: write("merge.txt", "GITLEAKS_SECRET"),
  },
];

const run = (
  command: ReadonlyArray<string>,
  options: Readonly<{ cwd: string; stdin: string; path: string }>
): Promise<Outcome> => {
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env: {
      PATH: options.path,
      HOME: options.cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdin: new Blob([options.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });

  return Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
};

const pushRepository = Effect.fn(function* (commits: ReadonlyArray<Commit>) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-pushed-secrets-" });
  const path = `${root}/scanners:${Bun.env.PATH ?? ""}`;

  const git = (stdin: string, ...args: ReadonlyArray<string>): Promise<string> =>
    run(["git", ...args], { cwd: root, stdin, path }).then(({ exitCode, stdout, stderr }) => {
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });

      return stdout.trim();
    });

  yield* fs.makeDirectory(`${root}/scanners`);
  yield* fs.writeFileString(`${root}/scanners/gitleaks`, gitleaks, { mode: 0o755 });
  yield* fs.writeFileString(`${root}/scanners/trufflehog`, trufflehog, { mode: 0o755 });
  yield* Effect.tryPromise(() =>
    git("", "init", "--quiet").then(() => git(importStream(commits), "fast-import", "--quiet"))
  );

  return {
    revision: (ref: string): Effect.Effect<string, Cause.UnknownError> =>
      Effect.tryPromise(() => git("", "rev-parse", ref)),
    push: (localSha: string, remoteSha: string): Effect.Effect<Outcome, Cause.UnknownError> =>
      Effect.tryPromise(() =>
        run([process.execPath, script], {
          cwd: root,
          stdin: `refs/heads/topic ${localSha} refs/heads/topic ${remoteSha}\n`,
          path,
        })
      ),
  };
});

layer(BunFileSystem.layer)((it) => {
  it.effect("scans every commit a push adds, and only passes a history without secrets", () =>
    Effect.gen(function* () {
      const { push, revision } = yield* pushRepository(history);

      const outcomes = yield* Effect.all(
        {
          gitleaksSide: Effect.flatMap(revision("gitleaks-secret"), (tip) => push(tip, absent)),
          trufflehogSide: Effect.flatMap(revision("trufflehog-secret"), (tip) => push(tip, absent)),
          merge: Effect.all([revision("merge-secret"), revision(trunk)]).pipe(
            Effect.flatMap(([tip, remote]) => push(tip, remote))
          ),
          clean: Effect.flatMap(revision("clean"), (tip) => push(tip, absent)),
        },
        { concurrency: 2 }
      );

      expect(outcomes).toEqual({
        gitleaksSide: {
          exitCode: 1,
          stdout: "gitleaks: add secret\nremove secret\n",
          stderr: "",
        },
        trufflehogSide: {
          exitCode: 183,
          stdout: "trufflehog: add secret\nremove secret\n",
          stderr: "",
        },
        merge: { exitCode: 1, stdout: "gitleaks: merge that adds a secret\n", stderr: "" },
        clean: { exitCode: 0, stdout: "", stderr: "" },
      });
    })
  );

  it.effect("passes a push that only deletes a remote branch without a comparison branch", () =>
    Effect.gen(function* () {
      const { push, revision } = yield* pushRepository([
        {
          ref: "refs/heads/main",
          subject: "root",
          parents: "",

          change: write("root.txt", "GITLEAKS_SECRET"),
        },
      ]);

      expect(yield* push(absent, yield* revision("refs/heads/main"))).toEqual({
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
    })
  );
});
