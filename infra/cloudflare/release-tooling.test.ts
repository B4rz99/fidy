import { BunServices } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { whatsappSignupDisclosure } from "@fidy/server/consent-operations";
import { Effect, FileSystem, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { expect } from "vitest";
import { flushEgressReports, takeLocalRuntimeEscapes } from "~/test-support/egress-guard";
import { localMiniflare } from "~/test-support/local-runtime";

const shellPath = String(Bun.env.PATH);

const execute = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  PATH: string = shellPath
) {
  const child = yield* ChildProcess.make(command, args, {
    env: { PATH },
    extendEnv: true,
    forceKillAfter: "1 second",
  });

  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: 3 }
  );

  return { stdout, stderr, exitCode: Number(exitCode) };
}, Effect.scoped);

const verified = {
  stdout:
    "Kapso launch evidence is complete; verify provider settings still match before enabling traffic.\n",
  stderr: "",
  exitCode: 0,
};

const refused = {
  stdout: "",
  stderr: "check=kapso_launch category=kapso_launch_not_verified\n",
  exitCode: 1,
};

type Change = Readonly<Record<string, Schema.Json>>;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const words = (text: string): ReadonlyArray<string> => text.trim().split(/\s+/u);

const statements = words(`
  reviewedAt reviewer contractingEntity termsEvidence dpaEvidence subprocessorsEvidence
  transcriptProvider transcriptConfigurationEvidence retentionEvidence
  unusedFeaturesEvidence deletionTestEvidence
`);

const features = ["agents", "models", "workflows", "replay", "sandbox", "mcp", "analytics"];

const disabled = Object.fromEntries(features.map((feature) => [feature, "disabled"]));

const kapsoCheck = "scripts/check-kapso-launch.sh";

type StaticAssets = ReturnType<typeof localMiniflare>;

const staticAssets = (directory: string): StaticAssets =>
  localMiniflare({
    workers: [
      {
        config: {
          name: "installers",
          type: "worker",
          compatibilityDate: "2026-09-08",
          manifest: {
            mainModule: "index.mjs",
            modules: { "index.mjs": { contents: "export default {}", type: "esm" } },
          },
          assets: {
            directory,
            hasUserWorker: false,
            htmlHandling: "none",
            notFoundHandling: "single-page-application",
          },
        },
      },
    ],
  });

const dispose = (runtime: StaticAssets): Effect.Effect<void> =>
  Effect.tryPromise(() => runtime.dispose()).pipe(Effect.orDie);

const served = Effect.fnUntraced(function* (runtime: StaticAssets, path: string) {
  const response = yield* Effect.tryPromise(() =>
    runtime.dispatchFetch(`https://app.fidyapp.com${path}`)
  );

  return {
    type: response.headers.get("content-type"),
    content: yield* Effect.tryPromise(() => response.text()),
  };
});

layer(BunServices.layer, { excludeTestServices: true })("release tooling", (it) => {
  it.effect(
    "approves Kapso traffic only for complete, matching evidence, still pending in the repository",
    () =>
      Effect.gen(function* () {
        const files = yield* FileSystem.FileSystem;
        const directory = yield* files.makeTempDirectoryScoped();
        const policy = yield* files.readFileString("../../apps/site/src/assets/policy.html");

        yield* files.writeFileString(`${directory}/bun`, "#!/bin/sh\nprintf stub-onboarding\n", {
          mode: 0o755,
        });

        const evidence = {
          ...Object.fromEntries(statements.map((name) => [name, "private evidence"])),
          retentionDays: 30,
          unusedFeatures: disabled,
          policyRevision: /policy-\d[\w-]*/u.exec(policy)?.[0],
          onboardingRevision: "stub-onboarding",
        };

        const check = Effect.fnUntraced(function* (change: Change, path: string = shellPath) {
          const file = yield* files.makeTempFileScoped({ directory });
          yield* files.writeFileString(file, yield* encodeJson({ ...evidence, ...change }));

          return yield* execute("bash", [kapsoCheck, file], path);
        });

        const stubbed = `${directory}:${shellPath}`;

        const accepted: ReadonlyArray<Change> = [
          { retentionDays: 1 },
          { unusedFeatures: { ...disabled, replay: "justified" } },
        ];

        const rejected: ReadonlyArray<Change> = [
          ...statements.map((name) => ({ [name]: "PENDING" })),
          ...features.map((name) => ({ unusedFeatures: { ...disabled, [name]: "PENDING" } })),
          ...["reviewer", "retentionDays", "unusedFeatures"].map((name) => ({ [name]: null })),
          ...[0, 31, 1.5, "30"].map((retentionDays) => ({ retentionDays })),
          { reviewer: "" },
          { reviewer: true },
          { policyRevision: "policy-2020-01-01-older" },
          { onboardingRevision: "older-onboarding" },
        ];

        expect(
          yield* check({ onboardingRevision: whatsappSignupDisclosure().revision })
        ).toStrictEqual(verified);
        expect(
          yield* Effect.forEach([...accepted, ...rejected], (change) => check(change, stubbed), {
            concurrency: 4,
          })
        ).toStrictEqual([...accepted.map(() => verified), ...rejected.map(() => refused)]);

        const workflow = yield* files.readFileString("../../.github/workflows/deploy-app.yml");

        expect(yield* execute("bash", [kapsoCheck])).toStrictEqual(refused);
        expect(
          yield* files.readFileString("../../docs/operations/kapso-launch-evidence.json")
        ).toContain('"reviewer": "PENDING"');
        expect(workflow).toContain("KAPSO_API_KEY");
        expect(workflow).not.toContain("kapso-launch");
      })
  );

  it.effect("serves the CLI installers as plain text instead of the application shell", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      const directory = `${yield* files.makeTempDirectoryScoped()}/web/dist`;

      yield* files.makeDirectory(directory, { recursive: true });
      yield* files.writeFileString(`${directory}/index.html`, "<html>shell</html>");
      yield* files.copyFile(
        "../../apps/web/cloudflare/production/_headers",
        `${directory}/_headers`
      );
      expect(
        yield* execute("bash", ["../../scripts/cli-release/stage-installers.sh", directory])
      ).toStrictEqual({ stdout: "", stderr: "", exitCode: 0 });

      expect(yield* files.readFileString(`${directory}/_headers`)).toContain(
        yield* files.readFileString("../../apps/web/cloudflare/production/_headers")
      );

      const runtime = yield* Effect.acquireRelease(
        Effect.sync(() => staticAssets(directory)),
        dispose
      );

      const source = (name: string): ReturnType<typeof files.readFileString> =>
        files.readFileString(`../../scripts/cli-release/${name}`);

      const type = "text/plain; charset=utf-8";

      expect(yield* served(runtime, "/install.sh")).toEqual({
        type,
        content: yield* source("install.sh"),
      });
      expect(yield* served(runtime, "/install.ps1")).toEqual({
        type,
        content: yield* source("install.ps1"),
      });
      expect((yield* served(runtime, "/transactions")).content).toBe("<html>shell</html>");
    })
  );

  it.effect("keeps infrastructure tests and their child processes off the internet", () =>
    Effect.gen(function* () {
      const send = yield* FetchHttpClient.Fetch;

      const refusal = yield* Effect.tryPromise({
        try: () => send("https://egress-probe.invalid/process"),
        catch: String,
      }).pipe(Effect.flip);

      const names = words(`
        WRANGLER_SEND_METRICS ALCHEMY_TELEMETRY_DISABLED
        HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy NO_PROXY no_proxy
      `);

      const probe = [
        `echo "${names.map((name) => `$${name}`).join(" ")} own=$OWN"`,
        "curl --silent http://egress-probe.invalid",
        "curl --silent https://egress-probe.invalid",
      ].join("; ");

      const conflicting = Object.fromEntries(names.map((name) => [name, "http://127.0.0.1:9"]));

      const inherited = process
        .getBuiltinModule("node:child_process")
        .spawnSync("sh", ["-c", probe])
        .stdout.toString();

      const bare = Bun.spawnSync(["curl", "--silent", "http://egress-probe.invalid"]);

      const child = Bun.spawn(["sh", "-c", probe], {
        env: { ...conflicting, PATH: shellPath, OWN: "kept" },
      });

      const own = yield* Effect.tryPromise(() => child.stdout.text());

      expect(refusal).toContain("refused before it left the machine");
      expect(inherited).toMatch(
        /^false 1 (http:\/\/127\.0\.0\.1:\d+)(?: \1){5} (\S+) \2 own=\nRefused: tests reach only the local runtime \(#2635\)\.$/u
      );
      expect(bare.stdout.toString()).toBe("Refused: tests reach only the local runtime (#2635).");
      expect(own).toBe(inherited.replace("own=", "own=kept"));
      yield* Effect.tryPromise(() => flushEgressReports());
      expect(takeLocalRuntimeEscapes()).toEqual([
        "The test process addressed https://egress-probe.invalid",
        "A child process addressed http://egress-probe.invalid",
        "A child process addressed egress-probe.invalid:443",
        "A child process addressed http://egress-probe.invalid",
        "A child process addressed http://egress-probe.invalid",
        "A child process addressed egress-probe.invalid:443",
      ]);
    })
  );
});
