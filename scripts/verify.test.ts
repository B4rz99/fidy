import { BunFileSystem } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { Effect, FileSystem, Stream } from "effect";
import { expect } from "vitest";

const script = Bun.fileURLToPath(new URL("./verify.ts", import.meta.url));

const cliTests = "CLI behavior tests";

const serverTests = "Server coverage tests";

const fakeBun = `#!/bin/sh
printf '%s %s\\n' "\${GOMAXPROCS-unset}" "$*" >> "$VERIFY_CALLS"
case "$*" in *apps/cli*) read -r released ;; esac
case "$VERIFY_FAILURES" in *"|$*|"*) exit 1 ;; esac
`;

type Progress = Readonly<{ events: ReadonlyArray<string>; running: ReadonlyArray<string> }>;

const follow = ({ events, running }: Progress, line: string): Progress => {
  const started = /^=== (.+) ===$/u.exec(line)?.[1];
  const ended = /^Timing: (.+): \d+ms$/u.exec(line)?.[1];

  if (started !== undefined) {
    return { events: [...events, `start ${started}`], running: [...running, started] };
  }

  return ended === undefined
    ? { events, running }
    : {
        events: [...events, `end ${ended}`],
        running: running.filter((label) => label !== ended),
      };
};

const idle: Progress = { events: [], running: [] };

const releasesCli = ({ events, running }: Progress): boolean =>
  [cliTests, serverTests].every((label) => events.includes(`start ${label}`)) ||
  (running.length === 1 && events.at(-1) === `start ${cliTests}`);

const verify = Effect.fn(function* (group: string, failures: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-verify-" });
  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.writeFileString(`${root}/bin/bun`, fakeBun, { mode: 0o755 });

  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, script, "--group", group], {
        env: {
          PATH: `${root}/bin:${Bun.env.PATH ?? ""}`,
          VERIFY_CALLS: `${root}/calls`,
          VERIFY_FAILURES: `|${failures.join("|")}|`,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      })
    ),
    (running) => Effect.sync(() => running.kill())
  );

  const { events, peak } = yield* Stream.fromReadableStream({
    evaluate: () => child.stdout,
    onError: () => "stdout failed" as const,
  }).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.scan(() => idle, follow),
    Stream.tap((progress) =>
      releasesCli(progress)
        ? Effect.tryPromise(() => Promise.resolve(child.stdin.end()))
        : Effect.void
    ),
    Stream.runFold(
      () => ({ ...idle, peak: 0 }),
      ({ peak: before }, progress) => ({
        ...progress,
        peak: Math.max(before, progress.running.length),
      })
    )
  );

  return yield* Effect.tryPromise(() =>
    Promise.all([
      child.exited,
      new Response(child.stderr).text(),
      Bun.file(`${root}/calls`).text(),
    ]).then(([exitCode, stderr, calls]) => ({
      exitCode,
      failed: stderr.trim().split("\n").toSorted(),
      calls: calls.trimEnd().split("\n").toSorted(),
      events,
      peak,
    }))
  );
});

const serially = (label: string): ReadonlyArray<string> => [`start ${label}`, `end ${label}`];

layer(BunFileSystem.layer, { concurrent: true })((it) => {
  it.effect("runs the unit suites two at a time and names each one that fails", () =>
    Effect.gen(function* () {
      const cli = "run --cwd apps/cli test --maxWorkers=2";
      const server = "run --cwd apps/server test:coverage --maxWorkers=2";
      const { calls, events, ...outcome } = yield* verify("unit", [cli, server]);

      expect(outcome).toEqual({
        exitCode: 1,
        failed: [`  - ${cliTests}`, `  - ${serverTests}`, "Repository verification failed:"],
        peak: 2,
      });
      expect(calls).toEqual([
        `unset ${cli}`,
        `unset ${server}`,
        "unset run --cwd apps/web test:coverage --maxWorkers=2",
        "unset run test:ci-tools --maxWorkers=2",
        "unset run test:contracts --maxWorkers=2",
      ]);
      expect(
        events
          .filter((event) => event.endsWith(cliTests) || event.endsWith(serverTests))
          .slice(0, 2)
      ).toEqual([`start ${cliTests}`, `start ${serverTests}`]);
    })
  );

  it.effect("runs the static setup and lints alone, then every other check despite failures", () =>
    Effect.gen(function* () {
      const { calls, events, peak, ...outcome } = yield* verify("static", [
        "run lint:rules",
        "run lint:type-aware",
        "run typecheck",
        "run lint:suppressions",
        "run format:check",
      ]);

      expect(outcome).toEqual({
        exitCode: 1,
        failed: [
          "  - Format",
          "  - Lint rule regressions",
          "  - Lint suppressions",
          "  - Project-reference build",
          "  - oxlint type-aware",
          "Repository verification failed:",
        ],
      });
      expect(events.slice(0, 6)).toEqual([
        ...serially("Install dependency graph analyzer"),
        ...serially("Lint rule regressions"),
        ...serially("oxlint type-aware"),
      ]);
      expect(peak).toBeGreaterThan(1);
      expect(calls.filter((call) => !call.startsWith("4 "))).toEqual([
        "1 run lint:type-aware",
        "unset install --frozen-lockfile",
      ]);
      expect(calls).toContain("4 run lint:dependencies");
      expect(calls).toHaveLength(events.length / 2);
    })
  );
});
