import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";
import { localMiniflare } from "~/test-support/local-runtime";
import { native, workerManifest } from "~/test-support/user-store.test-fixture";

it.live("refuses writes by the size the store itself reports and keeps its obligations", () =>
  Effect.gen(function* () {
    const manifest = yield* workerManifest("./runtime/sqlite/capacity.test-fixture.ts");

    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() =>
        localMiniflare({
          workers: [
            {
              config: {
                type: "worker",
                name: "capacity",
                compatibilityDate: "2026-09-08",
                manifest,
                exports: { CapacityProbe: { type: "durable-object", storage: "sqlite" } },
                env: {
                  PROBE: {
                    type: "durable-object",
                    worker: "capacity",
                    exportName: "CapacityProbe",
                  },
                },
              },
            },
          ],
        })
      ),
      (started) => native(() => started.dispose())
    );

    const namespace = yield* native(() => runtime.getDurableObjectNamespace("PROBE"));

    const after = (path: string): Effect.Effect<unknown> =>
      native(() =>
        namespace
          .getByName("user")
          .fetch("https://fixture.invalid/" + path)
          .then((response) => response.json())
      );

    const written = { accountability: 1, effects: 1, padded: 0, deadline: 123456 };
    const normal = { ...written, band: "normal" };
    const restricted = { ...written, band: "restricted", padded: 1 };

    expect(yield* after("growth")).toEqual({ ...normal, admitted: true });
    expect(yield* after("large-growth")).toEqual({ ...normal, admitted: false });
    expect(yield* after("large-required")).toEqual({ ...normal, admitted: false });
    expect(yield* after("fill")).toEqual({ ...restricted, admitted: true });
    expect(yield* after("growth")).toEqual({ ...restricted, admitted: false });
    expect(yield* after("required")).toEqual({
      ...restricted,
      admitted: true,
      accountability: 2,
      effects: 2,
    });
    expect(yield* after("cleanup")).toMatchObject({
      admitted: true,
      accountability: 2,
      effects: 2,
      padded: 0,
      deadline: 123456,
    });
  })
);
