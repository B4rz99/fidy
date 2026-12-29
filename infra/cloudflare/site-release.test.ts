import { BunServices } from "@effect/platform-bun";
import { Credentials, DEFAULT_API_BASE_URL } from "@distilled.cloud/cloudflare/Credentials";
import { putScript } from "@distilled.cloud/cloudflare/workers";
import { layer } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Command from "alchemy/Command";
import { deploy } from "alchemy/Deploy";
import { Effect, FileSystem, Layer, Path, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { expect } from "vitest";
import siteStack from "./alchemy.site";
import { planStack, release, stackServices } from "./planned-stack.test-fixture";
import { freeTierWorkerObservability } from "./worker-observability";

const Build = Schema.Struct({
  command: Schema.String,
  outdir: Schema.String,
  memo: Schema.optional(Schema.Boolean),
});

layer(Layer.merge(BunServices.layer, stackServices), { excludeTestServices: true })(
  "site build",
  (it) => {
    it.effect("rebuilds the site for a missing output or changed inputs, not for test output", () =>
      Effect.gen(function* () {
        const plan = yield* planStack(siteStack, { stage: "review", environment: release });
        const files = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* files.makeTempDirectoryScoped();
        const site = path.join(root, "apps/site");
        const repository = path.resolve("../..");

        const builds = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Build))(
          plan.props("Command.Build")
        );

        const write = Effect.fnUntraced(function* (file: string, content: string) {
          yield* files.makeDirectory(path.dirname(path.join(root, file)), { recursive: true });
          yield* files.writeFileString(path.join(root, file), content);
        });

        yield* files.makeDirectory(path.join(root, ".git"));
        yield* write("bun.lock", "first lock");
        yield* write("apps/site/src/index.astro", "first source");

        yield* Effect.forEach([".gitignore", "apps/site/.gitignore"], (ignore) =>
          files.copyFile(path.join(repository, ignore), path.join(root, ignore))
        );

        const state = Alchemy.inMemoryState({});

        const stack = Alchemy.Stack(
          "SiteRelease",
          { providers: Command.providers(), state },
          Command.Build("Build", {
            ...builds["Site/Build"],
            command: "cp -r src dist",
            outdir: "dist",
            cwd: site,
          })
        );

        const planned = planStack(stack, { stage: "production", environment: {} }).pipe(
          Effect.map(({ resources }) => resources[0]?.action)
        );

        expect(builds).toMatchObject({
          "Site/Build": { command: "bun run build:production", outdir: "dist" },
        });
        yield* deploy({ stack, stage: "production" });
        expect(yield* files.readFileString(path.join(site, "dist/index.astro"))).toBe(
          "first source"
        );

        yield* files.rename(path.join(site, "dist"), path.join(root, "retained"));
        expect(yield* planned).toBe("update");
        yield* files.rename(path.join(root, "retained"), path.join(site, "dist"));
        expect(yield* planned).toBe("noop");

        yield* Effect.forEach(["test-results", "playwright-report", ".astro"], (directory) =>
          write(`apps/site/${directory}/generated.json`, directory)
        );

        expect(yield* planned).toBe("noop");

        yield* write("bun.lock", "second lock");
        expect(yield* planned).toBe("update");
        yield* write("bun.lock", "first lock");
        expect(yield* planned).toBe("noop");
        yield* write("apps/site/src/index.astro", "second source");
        expect(yield* planned).toBe("update");
      })
    );
  }
);

layer(FetchHttpClient.layer)("Worker upload", (it) => {
  it.effect("uploads Workers with redacted queries, issues and logs without invocation logs", () =>
    Effect.gen(function* () {
      const uploads: Array<Promise<FormData>> = [];

      const accept = (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit
      ): Promise<Response> => {
        uploads.push(new Request(input, init).formData());

        return Promise.resolve(
          Response.json({ success: true, errors: [], messages: [], result: { startup_time_ms: 1 } })
        );
      };

      yield* putScript({
        accountId: "0".repeat(32),
        scriptName: "fidy-observed",
        metadata: { mainModule: "worker.js", observability: freeTierWorkerObservability },
        files: [new File(["export default {}"], "worker.js")],
      }).pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          Object.assign(accept, { preconnect: (): void => undefined })
        ),
        Effect.provideService(
          Credentials,
          Effect.succeed({
            type: "apiToken",
            apiToken: Redacted.make("upload-token"),
            apiBaseUrl: DEFAULT_API_BASE_URL,
          })
        )
      );

      const forms = yield* Effect.tryPromise(() => Promise.all(uploads));

      const metadata = yield* Effect.forEach(forms, (form) =>
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ observability: Schema.Unknown }))
        )(form.get("metadata"))
      );

      expect(metadata).toEqual([
        {
          observability: {
            enabled: true,
            head_sampling_rate: 1,
            redact_query_string: true,
            issues: { enabled: true },
            logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true },
          },
        },
      ]);
    })
  );
});
