import { BunFileSystem } from "@effect/platform-bun";
import { expect, it, layer } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { partitionSourceFiles, sourceScanPlan } from "./partition-source-scan";

const files = [
  { path: "a.ts", bytes: 9 },
  { path: "b.ts", bytes: 7 },
  { path: "c.ts", bytes: 6 },
  { path: "d.ts", bytes: 5 },
  { path: "e.ts", bytes: 5 },
  { path: "empty.ts", bytes: 0 },
];

it("divides every file once, balanced by size and whatever the input order", () => {
  const partitions = [
    ["a.ts", "d.ts", "empty.ts"],
    ["b.ts", "c.ts", "e.ts"],
  ];

  expect(partitionSourceFiles({ files, count: 2 })).toStrictEqual(partitions);
  expect(partitionSourceFiles({ files: files.toReversed(), count: 2 })).toStrictEqual(partitions);
  expect(partitionSourceFiles({ files, count: 1 })).toStrictEqual([files.map(({ path }) => path)]);
});

it.each([0, -1, 1.5])("refuses %d partitions", (count) => {
  expect(() => partitionSourceFiles({ files, count })).toThrow(
    new Error("Invalid source partition count")
  );
});

it("refuses a file that is listed twice", () => {
  expect(() => partitionSourceFiles({ files: [...files, ...files.slice(0, 1)], count: 2 })).toThrow(
    new Error("Duplicate source target")
  );
});

const root = new URL("../", import.meta.url).pathname;

it("gives every scanning runner of the CI workflow one partition, with or without SCA", () =>
  Bun.file(`${root}.github/workflows/ci.yml`)
    .text()
    .then((workflow) => {
      const indexes = Array.from(
        workflow.matchAll(/partition-source-scan\.ts "([^/"]+)\/\$SOURCE_PARTITION_COUNT"/gu),
        ([, index]) => index
      );

      expect(indexes).toStrictEqual(["1", "2", "$SOURCE_PARTITION_INDEX"]);
      expect(sourceScanPlan({ sca: false }).count).toBe(2);
      expect(sourceScanPlan({ sca: true })).toStrictEqual({ count: 3, sca: 3 });
    }));

const run = (
  cwd: string,
  command: ReadonlyArray<string>
): Effect.Effect<Readonly<{ exitCode: number; output: string }>> =>
  Effect.tryPromise(() => {
    const child = Bun.spawn([...command], {
      cwd,
      env: { PATH: Bun.env.PATH },
      stdout: "pipe",
      stderr: "pipe",
    });

    return Promise.all([child.exited, child.stdout.text(), child.stderr.text()]).then(
      ([exitCode, stdout, stderr]) => ({ exitCode, output: stdout + stderr })
    );
  }).pipe(Effect.orDie);

layer(BunFileSystem.layer)((it) => {
  it.effect("writes the selected partition of the tracked files into a copy of the policy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-source-scan-" });
      const policyPath = `${directory}/.fluidattacks/sast.yaml`;

      const policy = {
        namespace: "fidy",
        sast: {
          multifile: false,
          include: ["."],
          exclude: ["glob(.repos/**)", "glob(**/node_modules/**)"],
        },
      };

      yield* Effect.forEach([".fluidattacks", ".repos", "node_modules"], (name) =>
        fs.makeDirectory(`${directory}/${name}`)
      );
      yield* Effect.forEach(
        [
          [policyPath, Bun.YAML.stringify(policy)],
          [`${directory}/.repos/upstream.ts`, "excluded"],
          [`${directory}/node_modules/package.ts`, "excluded"],
          [`${directory}/large.ts`, "x".repeat(3000)],
          [`${directory}/medium.ts`, "x".repeat(2000)],
          [`${directory}/small ñ.ts`, "x".repeat(500)],
        ] as const,
        ([path, content]) => fs.writeFileString(path, content)
      );
      expect(
        yield* run(directory, ["sh", "-c", "git init --quiet && git add --force ."])
      ).toStrictEqual({ exitCode: 0, output: "" });
      yield* fs.writeFileString(`${directory}/untracked.ts`, "x".repeat(9000));

      const partition = (selection: string): ReturnType<typeof run> =>
        run(directory, [
          process.execPath,
          `${root}scripts/partition-source-scan.ts`,
          selection,
          `${directory}/scan.yaml`,
        ]);

      const [selected, refused] = yield* Effect.all([partition("2/2"), partition("1/4")], {
        concurrency: 2,
      });

      expect(selected).toMatchObject({ exitCode: 0 });
      expect(Bun.YAML.parse(yield* fs.readFileString(`${directory}/scan.yaml`))).toStrictEqual({
        ...policy,
        sast: { ...policy.sast, include: [".fluidattacks/sast.yaml", "medium.ts", "small ñ.ts"] },
      });
      expect(refused.exitCode).toBe(1);
      expect(refused.output).toContain(
        "Use one complete source partition from a 1–3 existing runner plan"
      );
    })
  );
});
