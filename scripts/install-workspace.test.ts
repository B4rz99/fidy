import { BunFileSystem } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { type Cause, Effect, FileSystem } from "effect";
import { expect } from "vitest";

const script = Bun.file(new URL("./install-workspace.sh", import.meta.url));

const authorizedLock = "authorized lockfile\n";

const authorizedDigest = new Bun.CryptoHasher("sha256").update(authorizedLock).digest("hex");

const fakeBun = `#!/bin/sh
printf '%s ' "$@"
`;

const fakeDate = `#!/bin/sh
[ "$*" = '-u +%Y-%m-%d' ] && echo "$FAKE_TODAY"
`;

const frozen = "install --frozen-lockfile ";

const undelayed = "--minimum-release-age=0 ";

const workspace = Effect.fn(function* (lock: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-install-workspace-" });

  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.writeFileString(`${root}/bin/bun`, fakeBun, { mode: 0o755 });
  yield* fs.writeFileString(`${root}/bin/date`, fakeDate, { mode: 0o755 });
  yield* Effect.tryPromise(() =>
    script
      .text()
      .then((text) =>
        Promise.all([
          Bun.write(
            `${root}/scripts/install-workspace.sh`,
            text.replace(/'[0-9a-f]{64}'/u, `'${authorizedDigest}'`)
          ),
          Bun.write(`${root}/bun.lock`, lock),
        ])
      )
  );

  return (
    today: string,
    args: ReadonlyArray<string>
  ): Effect.Effect<Readonly<{ exitCode: number; installed: string }>, Cause.UnknownError> =>
    Effect.tryPromise(() => {
      const child = Bun.spawn(["bash", `${root}/scripts/install-workspace.sh`, ...args], {
        env: { PATH: `${root}/bin:${Bun.env.PATH ?? ""}`, FAKE_TODAY: today },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });

      return Promise.all([child.exited, new Response(child.stdout).text()]).then(
        ([exitCode, installed]) => ({ exitCode, installed })
      );
    });
});

layer(BunFileSystem.layer, { concurrent: true })((it) => {
  it.effect("waives the release delay only for the authorized lockfile before 2026-10-10", () =>
    Effect.gen(function* () {
      const authorized = yield* workspace(authorizedLock);
      const changed = yield* workspace("changed lockfile\n");

      expect(
        yield* Effect.all([
          authorized("2026-10-09", []),
          authorized("2026-10-10", []),
          changed("2026-10-09", []),
        ])
      ).toEqual([
        { exitCode: 0, installed: `${frozen}${undelayed}` },
        { exitCode: 0, installed: frozen },
        { exitCode: 0, installed: frozen },
      ]);
    })
  );

  it.effect("installs the packages each option selects and refuses any other argument", () =>
    Effect.gen(function* () {
      const install = yield* workspace(authorizedLock);

      const outcomes = yield* Effect.forEach(
        ["--ignore-scripts", "--cli-release", "--server-tests", "--unit-tests", "--production"],
        (option) => install("2026-10-09", [option])
      );

      expect(outcomes).toEqual([
        { exitCode: 0, installed: `${frozen}--ignore-scripts ${undelayed}` },
        {
          exitCode: 0,
          installed: `${frozen}--production --ignore-scripts --filter @fidy/cli ${undelayed}`,
        },
        { exitCode: 0, installed: `${frozen}--filter @fidy/server ${undelayed}` },
        {
          exitCode: 0,
          installed: `${frozen}--filter @fidy/server --filter @fidy/cli --filter @fidy/web ${undelayed}`,
        },
        { exitCode: 2, installed: "" },
      ]);
    })
  );
});
