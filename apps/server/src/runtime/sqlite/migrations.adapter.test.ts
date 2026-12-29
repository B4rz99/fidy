import { it } from "@effect/vitest";
import { Clock, Config, Console, Context, Effect, Layer, Option, Schema } from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { localMiniflare } from "~/test-support/local-runtime";
import { native, workerManifest } from "~/test-support/user-store.test-fixture";

const Contents = Schema.Struct({
  markers: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  statements: Schema.Array(Schema.String),
  attempts: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
});

const measured = Effect.runSync(
  Config.String("FIDY_STORE_MIGRATION_MEASURE").pipe(
    Config.option,
    Effect.map((flag) => Option.contains(flag, "1")),
    Effect.orDie
  )
);

const Measurement = Schema.Struct({ peakBytes: Schema.Int, transactions: Schema.Int });

class Probes extends Context.Service<Probes, Miniflare>()(
  "@fidy/server/runtime/sqlite/migrations.adapter.test/Probes"
) {}

const probes = Layer.effect(
  Probes,
  Effect.gen(function* () {
    const manifest = yield* workerManifest("./runtime/store-migrations.test-fixture.ts");

    return yield* Effect.acquireRelease(
      Effect.sync(() =>
        localMiniflare({
          workers: [
            {
              config: {
                type: "worker",
                name: "migrations",
                compatibilityDate: "2026-09-08",
                manifest,
                exports: { MigrationProbe: { type: "durable-object", storage: "sqlite" } },
                env: {
                  PROBE: {
                    type: "durable-object",
                    worker: "migrations",
                    exportName: "MigrationProbe",
                  },
                },
              },
            },
          ],
        })
      ),
      (runtime) => native(() => runtime.dispose())
    );
  })
);

const send = Effect.fnUntraced(function* (store: string, path: string) {
  const runtime = yield* Probes;
  const namespace = yield* native(() => runtime.getDurableObjectNamespace("PROBE"));

  return yield* native(() =>
    namespace
      .getByName(store)
      .fetch("https://fixture.invalid/" + path)
      .then((response) => response.text())
  );
});

const activate = (store: string, as: string): ReturnType<typeof send> =>
  send("control", `activate?store=${store}&as=${as}`);

const contentsOf = (store: string): Effect.Effect<typeof Contents.Type, never, Probes> =>
  send(store, "contents").pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Contents))),
    Effect.orDie
  );

const encodeActivations = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const activationOf = Effect.fnUntraced(function* (store: string) {
  const startedAt = yield* Clock.currentTimeMillis;

  const activated = yield* send(store, "measure").pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Measurement))),
    Effect.orDie
  );

  return { ...activated, elapsedMs: (yield* Clock.currentTimeMillis) - startedAt };
});

it.layer(probes, { excludeTestServices: true })((test) => {
  test.effect("keeps the generated User store baseline equal to its replayed history", () =>
    Effect.gen(function* () {
      yield* activate("replayed", "replayed");
      const { markers, statements } = yield* contentsOf("replayed");

      yield* native(() =>
        expect(
          JSON.stringify({ markers, statements }, null, 2) + "\n",
          "The User store baseline is stale: run `bun run user-store:generate`"
        ).toMatchFileSnapshot("../../user-store/internal/store-baseline.generated.json")
      );
    })
  );

  test.effect("starts a new User store from the generated baseline in one attempt", () =>
    Effect.gen(function* () {
      yield* activate("replayed", "replayed");
      const { markers, statements } = yield* contentsOf("replayed");

      expect(yield* contentsOf("new")).toEqual({
        markers,
        statements,
        attempts: [{ version: 1, release: "release-1", attempts: 1, terminal: 0 }],
      });
    })
  );

  test.effect("answers nothing after a failed step until a corrected release completes it", () =>
    Effect.gen(function* () {
      yield* activate("refused", "broken");
      expect((yield* Effect.exit(contentsOf("refused")))._tag).toBe("Failure");
      expect((yield* Effect.exit(contentsOf("refused")))._tag).toBe("Failure");
      yield* activate("refused", "corrected");
      const { statements, attempts } = yield* contentsOf("refused");

      expect(statements).toEqual([
        "CREATE TABLE kept(id INTEGER) STRICT",
        "CREATE TABLE added(id INTEGER) STRICT",
      ]);
      expect(attempts).toEqual([
        { version: 1, release: "release-1", attempts: 1, terminal: 0 },
        { version: 2, release: "release-1", attempts: 1, terminal: 1 },
        { version: 2, release: "release-2", attempts: 1, terminal: 0 },
      ]);
    })
  );

  test.effect.skipIf(!measured)(
    "activates an empty and a 100,000-Transaction User store within time and storage limits",
    () =>
      Effect.gen(function* () {
        const runtime = yield* Probes;
        yield* activate("large", "oldest");
        yield* send("large", "seed");
        yield* native(() =>
          runtime.unsafeEvictDurableObject("migrations", "MigrationProbe", { name: "large" })
        );
        yield* activate("large", "current");

        const empty = yield* activationOf("empty");
        const large = yield* activationOf("large");
        yield* Console.log("MIGRATION_ACTIVATION", yield* encodeActivations({ empty, large }));

        expect([empty.transactions, large.transactions]).toEqual([0, 100_000]);
        expect(Math.max(empty.elapsedMs, large.elapsedMs)).toBeLessThan(15_000);
        expect(Math.max(empty.peakBytes, large.peakBytes)).toBeLessThan(512 * 1024 * 1024);
      })
  );
});
