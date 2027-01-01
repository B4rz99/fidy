import { expect, layer } from "@effect/vitest";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Option } from "effect";
import { validateCatalog } from "./production-catalog";
import { VerificationFailure, encodeJson } from "./production-fixture";

const refusalOf = Effect.fnUntraced(function* (catalog: ReadonlyArray<unknown>) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "fidy-catalog-" });
  yield* fs.writeFileString(`${root}/codex-catalog-private.json`, encodeJson(catalog));

  return yield* Effect.flip(validateCatalog(root, "codex"));
});

layer(BunFileSystem.layer)((it) => {
  it.effect("accepts the nameless web_search tool but requires the Fidy namespace", () =>
    Effect.gen(function* () {
      expect(yield* refusalOf([{ type: "web_search" }, { name: "shell" }])).toStrictEqual(
        new VerificationFailure({
          message: "Native restricted catalog did not match the permission contract",
          cause: Option.none(),
        })
      );
    })
  );

  it.effect("refuses any other nameless tool", () =>
    Effect.gen(function* () {
      const refusal = yield* refusalOf([{ type: "image_generation" }]);
      expect(refusal.message).toBe("Invalid verification state");
    })
  );
});
