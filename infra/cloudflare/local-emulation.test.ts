import { BunServices } from "@effect/platform-bun";
import { layer } from "@effect/vitest";
import { Clock, Data, Effect, FileSystem, Stream } from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { ChildProcess } from "effect/process";
import { expect } from "vitest";
import { localCanonicalReadBearer } from "../../apps/server/src/runtime/runtime-contract";

class EmulationFailed extends Data.TaggedError("EmulationFailed")<{ readonly message: string }> {}

type Answer = Readonly<{ status: number; body: string }>;

type Progress = Readonly<{ ready: ReadonlySet<string>; done: boolean }>;

const ansiStyle = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "gu");

const resourceLine = /\[(\w+)\] (?:created|ready at )|Done: /u;

const advance = ({ ready }: Progress, line: string): Progress => ({
  ready: line.includes("] ready at ")
    ? new Set([...ready, resourceLine.exec(line)?.[1] ?? ""])
    : ready,
  done: line.includes("Done: "),
});

const read = Effect.fnUntraced(function* (url: string, headers: Record<string, string> = {}) {
  const send = yield* FetchHttpClient.Fetch;

  return yield* Effect.tryPromise(() =>
    send(url, { headers }).then((response) =>
      response.text().then((body): Answer => ({ status: response.status, body }))
    )
  );
});

const unavailable: Answer = { status: 503, body: '{"status":"unavailable"}' };

const restarting = ({ status, body }: Answer): boolean =>
  status === unavailable.status && body === unavailable.body;

const readThroughCore = (...request: Parameters<typeof read>): Effect.Effect<Answer> =>
  read(...request).pipe(Effect.orElseSucceed(() => unavailable));

const probe = Effect.fnUntraced(function* ({ done }: Progress) {
  const answers = yield* Effect.all({
    health: readThroughCore("http://127.0.0.1:8787/health"),
    categories: readThroughCore("http://127.0.0.1:8787/categories", {
      authorization: `Bearer ${localCanonicalReadBearer}`,
    }),
    web: read("http://127.0.0.1:5173/src/app/application.tsx"),
  });

  return { ...answers, done };
});

layer(BunServices.layer, { excludeTestServices: true })("local emulation", (it) => {
  it.effect("brings up the ingress, Core and the web application on their fixed local ports", () =>
    Effect.gen(function* () {
      const files = yield* FileSystem.FileSystem;
      yield* files.makeDirectory(".alchemy", { recursive: true });
      yield* files.writeFileString(
        ".alchemy/version-check.json",
        `{"checkedAt":${yield* Clock.currentTimeMillis},"distTags":{}}`
      );

      const development = yield* ChildProcess.make("bun", ["run", "dev"], {
        env: { ALCHEMY_STAGE: `test-${SecureRandom.uuidV4Unsafe()}`, BUN_OPTIONS: "" },
        extendEnv: true,
        stdin: "ignore",
        killSignal: "SIGINT",
        forceKillAfter: "1 second",
      });

      const settled = yield* development.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => line.replaceAll(ansiStyle, "")),
        Stream.mapEffect((line) =>
          line.includes("Failed: ")
            ? Effect.fail(new EmulationFailed({ message: line }))
            : Effect.succeed(line)
        ),
        Stream.filter((line) => resourceLine.test(line)),
        Stream.scan((): Progress => ({ ready: new Set(), done: false }), advance),
        Stream.filter(({ ready, done }) => done || (ready.has("Ingress") && ready.has("Web"))),
        Stream.mapEffect(probe),
        Stream.filter(
          ({ health, categories, done }) => done || ![health, categories].some(restarting)
        ),
        Stream.runHead
      );

      const { health, categories, web } = yield* Effect.fromOption(settled);

      expect(health).toEqual({
        status: 200,
        body: `{"contractDigest":"${"0".repeat(64)}","gitRevision":"${"0".repeat(40)}","status":"available"}`,
      });
      expect(categories.status).toBe(401);
      expect(categories.body).toContain('"code":"unauthenticated"');
      expect(categories.body).toContain("Present a currently authorized credential and retry.");
      expect(web.status).toBe(200);
      expect(web.body).toContain('"VITE_API_ORIGIN": "http://127.0.0.1:8787"');
    })
  );
});
