import { NodeFileSystem } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { erasureRegistryName } from "./erasure-contract";
import { admitPurge, caseDriver } from "~/test-support/erasure-purge.test-fixture";
import {
  alice,
  bob,
  history,
  receivedStatus,
  seed,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativePurgePlatform,
  settledRows,
  userStoreOf,
} from "~/test-support/user-store.test-fixture";

const sample = (serial: number): string => "30000000-0000-4000-8000-00000000000" + String(serial);

it.layer(NodeFileSystem.layer, { excludeTestServices: true })("in workerd", (it) => {
  it.effect("erases one User through real alarms while another keeps working", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativePurgePlatform)();
      const { exec, now, local, user } = yield* seed(runtime, alice);
      const peer = yield* seed(runtime, bob);
      const samples = yield* native(() => runtime.getR2Bucket("SAMPLE_BUCKET", "core"));
      const removed = "samples/" + sample(2);

      const placeholder = yield* native(() =>
        samples.put(removed, "nonce", {
          customMetadata: { purpose: "sample-placeholder", nonce: "nonce" },
        })
      );

      const decide = (serial: number, phase: "approved" | "removing"): ReturnType<typeof exec> =>
        exec(
          "INSERT INTO ingest_sample_decisions(candidate_id,user_id,revision,digest,issuer,operator,decided_at_ms,sample_id,artifact,phase,due_ms) VALUES(?,?,1,'digest','issuer','operator',?,?,iif(?='approved','{}',NULL),?,1)",
          "candidate-" + String(serial),
          alice.user,
          now,
          sample(serial),
          phase,
          phase
        );

      const fixture = (path: string): Effect.Effect<number> =>
        native(() =>
          user.fetch("https://fixture.invalid/" + path, { method: "POST", body: "" })
        ).pipe(Effect.map(({ status }) => status));

      const grant =
        "INSERT INTO consent_history(id,user_id,record_type,occurred_at_ms) VALUES('grant',?,'processing_grant',?)";

      yield* exec(grant, alice.user, now);
      yield* peer.exec(grant, bob.user, peer.now);
      yield* fixture("hold-sample");
      yield* decide(1, "approved");

      const published = yield* fixture("user-alarm").pipe(
        Effect.forkChild({ startImmediately: true })
      );

      yield* settledRows(
        user,
        "SELECT nonce FROM ingest_sample_reservations WHERE length(upload_id)>0"
      );
      yield* decide(2, "removing");
      yield* exec(
        "INSERT INTO ingest_sample_reservations(nonce,sample_id) VALUES('nonce',?)",
        sample(2)
      );

      expect((yield* admitPurge(runtime)).status).toBe(202);
      const cases = yield* caseDriver(runtime);
      expect(
        yield* cases
          .step()
          .pipe(Effect.repeat({ until: (state) => state === "ExternalPending", times: 12 }))
      ).toBe("ExternalPending");
      const snapshot = "SELECT reference,state FROM erasure_cases ORDER BY reference";
      const pending = yield* native(() => cases.storage.exec(snapshot));
      expect(pending).toHaveLength(1);
      yield* native(() =>
        runtime.unsafeEvictDurableObject("core", "Erasure", { name: erasureRegistryName })
      );
      yield* fixture("release-sample");
      yield* Fiber.join(published);

      const schema = native(() =>
        local.exec(
          "SELECT name FROM sqlite_schema WHERE name NOT IN('_cf_KV','_cf_METADATA','__miniflare_do_name')"
        )
      );

      expect(yield* schema).toStrictEqual([]);
      yield* native(() =>
        runtime.unsafeEvictDurableObject("core", "UserStore", { name: alice.user })
      );
      expect(yield* receivedStatus(history(runtime))).toBe(401);
      expect(yield* schema).toStrictEqual([]);
      const erased = yield* userStoreOf(runtime)(alice.user);
      const kept = yield* native(() => erased.fetch("https://fixture.invalid/storage"));
      expect(yield* native(() => kept.json())).toStrictEqual({ keys: 0, alarm: null });
      expect(yield* receivedStatus(history(runtime, bob))).toBe(200);
      expect((yield* native(() => samples.list())).objects).toStrictEqual([]);
      expect(
        yield* native(() =>
          samples.put(removed, "late", { onlyIf: { etagMatches: placeholder.etag } })
        )
      ).toBeNull();
      const resumed = yield* caseDriver(runtime);
      expect(yield* resumed.step()).toBe("ExternalPending");
      expect(yield* native(() => resumed.storage.exec(snapshot))).toStrictEqual(pending);
      expect(yield* schema).toStrictEqual([]);
      expect((yield* native(() => samples.list())).objects).toStrictEqual([]);
      expect(yield* receivedStatus(history(runtime, bob))).toBe(200);
    })
  );
});
