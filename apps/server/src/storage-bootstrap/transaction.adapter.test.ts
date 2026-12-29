import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import type { Miniflare } from "miniflare";
import { expect } from "vitest";
import { releaseProbeName, storeTransactionUrl } from "~/runtime/sqlite/sqlite-contract";
import {
  InProcessStorage,
  asDurableObjectStorage,
} from "~/test-support/in-process-storage.test-fixture";
import { native, nativeUserPlatform, userStoreOf } from "~/test-support/user-store.test-fixture";
import { verifyReleaseTransaction } from "./storage-bootstrap";

const otherUser = "10000000-0000-4000-8000-000000000051";

it("refuses the release of a store that keeps rolled-back writes", () => {
  class WithoutRollback extends InProcessStorage {
    override transactionSync<Result>(body: () => Result): Result {
      return body();
    }
  }

  expect(() =>
    verifyReleaseTransaction(asDurableObjectStorage(new WithoutRollback()))
  ).toThrowError("Release transaction failed");
});

const probe = Effect.fnUntraced(function* (runtime: Miniflare, name: string) {
  const owner = yield* userStoreOf(runtime)(name);
  const reply = yield* native(() => owner.fetch(storeTransactionUrl, { method: "POST" }));
  yield* native(() => reply.arrayBuffer());

  return reply.status;
});

const probeRemains = Effect.fnUntraced(function* (runtime: Miniflare) {
  const storage = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("core", "UserStore", { name: releaseProbeName })
  );

  return yield* native(() =>
    storage.exec(
      "SELECT (SELECT count(*) FROM users) AS users,(SELECT count(*) FROM sqlite_schema WHERE name='fidy_release_probe') AS probes"
    )
  );
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("proves commit and rollback only in the reserved release object", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeUserPlatform)();

      expect(yield* probe(runtime, releaseProbeName)).toBe(204);
      expect(yield* probe(runtime, releaseProbeName)).toBe(204);
      expect(yield* probe(runtime, otherUser)).toBe(404);
      expect(yield* probeRemains(runtime)).toEqual([{ users: 0, probes: 0 }]);
    })
  );
});
