import { expect, layer } from "@effect/vitest";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";

const script = Bun.fileURLToPath(new URL("./check-pushed-commit-messages.ts", import.meta.url));

const branch = "refs/heads/topic";

const commit = (ref: string, subject: string, parents: string): string => {
  const message = `${subject}\n\n- Detail\n`;

  return `commit ${ref}\ncommitter Fidy <test@fidy.invalid> 0 +0000\ndata ${message.length}\n${message}\n${parents}\n`;
};

const history = (own: string): string =>
  [
    commit("refs/heads/base", "chore(repo): #1 start", ""),
    commit(
      "refs/remotes/origin/trunk",
      "Merge branch 'trunk' into other",
      "from refs/heads/base\n"
    ),
    commit(branch, own, "from refs/heads/base\n"),
    commit(branch, "chore(repo): #1 merge trunk", "merge refs/remotes/origin/trunk\n"),
  ].join("");

layer(BunFileSystem.layer)((it) => {
  it.effect.each([
    { own: "feat(repo): #1 add work", refused: false },
    { own: "unconventional work", refused: true },
  ])("ignores what trunk already has and refuses '$own': $refused", ({ own, refused }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-pushed-messages-" });

      const env = {
        PATH: Bun.env.PATH ?? "",
        HOME: cwd,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      };

      const run = (command: ReadonlyArray<string>, stdin = ""): Bun.SyncSubprocess =>
        Bun.spawnSync([...command], { cwd, env, stdin: new TextEncoder().encode(stdin) });

      const revision = (ref: string): string =>
        String(run(["git", "rev-parse", ref]).stdout).trim();

      run(["git", "init", "--quiet"]);
      run(["git", "fast-import", "--quiet"], history(own));

      const pushed = run(
        [process.execPath, script],
        `${branch} ${revision(branch)} ${branch} ${revision("refs/heads/base")}\n`
      );

      expect(pushed.exitCode).toBe(refused ? 1 : 0);
      expect(String(pushed.stderr).includes(own)).toBe(refused);
    })
  );
});
