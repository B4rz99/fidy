import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, DateTime, Effect } from "effect";
import { expect } from "vitest";
import {
  alice,
  grantProcessingForJourney,
  makeNativeTransactionJourney,
  seedNativePAT,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativeBillingPlatform,
  settledRows,
  userStoreOf,
  workflowReaches,
} from "~/test-support/user-store.test-fixture";

const paidAttempt = "30000000-0000-4000-8000-000000000001";

const wompiSource = 78_001;

const day = 86_400_000;

const token = `fin_abcdefgh_${"p".repeat(43)}`;

const openJourney = Effect.gen(function* () {
  const db = yield* makeNativeTransactionJourney(undefined, nativeBillingPlatform);
  yield* grantProcessingForJourney(db);
  const { runtime } = db;

  const provider = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", { name: "provider" })
  );

  yield* native(() => provider.exec("CREATE TABLE received_voids(source INTEGER)"));

  return {
    ...db,
    voids: native(() => provider.exec("SELECT source FROM received_voids")),
    now: yield* Clock.currentTimeMillis,
  };
});

type Journey = Effect.Success<typeof openJourney>;

const seedPaid = Effect.fn(function* (journey: Journey, user: string, method: string) {
  const exec = Effect.fnUntraced(function* (
    sql: string,
    ...values: ReadonlyArray<string | number>
  ) {
    return yield* native(() => journey.owner(user).exec(sql, ...values));
  });

  yield* exec("INSERT INTO subscriptions(id,user_id) VALUES('subscription',?)", user);
  yield* exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment) VALUES('source','subscription',NULLIF(?,''),?,'sandbox')",
    method,
    wompiSource
  );
  yield* exec(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_environment,status,paid_starts_at_ms,paid_ends_at_ms) VALUES(?,'subscription','source','sandbox','succeeded',?,?)",
    paidAttempt,
    journey.now - day,
    journey.now + day
  );
  yield* exec("UPDATE subscriptions SET current_paid_attempt_id=?", paidAttempt);

  return exec;
});

const seedCancellation = Effect.fn(function* (
  journey: Journey,
  exec: Effect.Success<ReturnType<typeof seedPaid>>,
  offerAt: number
) {
  yield* exec(
    "INSERT INTO subscription_cancellations(paid_attempt_id,subscription_id,payment_source_id,cancelled_at_ms,paid_through_ms,source_cancellation_state,next_offer_at_ms) VALUES(?,'subscription','source',?,?,'void-pending',?)",
    paidAttempt,
    journey.now,
    journey.now + day,
    offerAt
  );
});

const bodyOf = (response: Response): Effect.Effect<unknown> => native(() => response.json());

const paidThroughOf = (journey: Journey): string =>
  DateTime.formatIso(DateTime.makeUnsafe(journey.now + day));

const progress =
  "SELECT source_cancellation_state AS state,void_started_at_ms IS NOT NULL AS started,void_verified_at_ms>=void_started_at_ms AS verified,verification_count AS checks,next_offer_at_ms AS offer FROM subscription_cancellations";

const voided = { state: "voided", started: 1, verified: 1, checks: 1, offer: null };

const cancelWith = (
  journey: Journey,
  credential: Readonly<Record<string, string>>
): Effect.Effect<Response> =>
  native(() =>
    journey.send(
      new Request("https://api.fidyapp.com/subscription/cancellation", {
        method: "POST",
        headers: { ...credential, "fidy-retry-key": "cancel-once" },
      })
    )
  );

const grantPAT = Effect.fn(function* (journey: Journey) {
  yield* seedNativePAT({
    db: journey,
    userId: alice.user,
    token,
    scopes: ["write"],
    current: journey.now,
  });
});

const cancelAsAgent = (journey: Journey): Effect.Effect<Response> =>
  cancelWith(journey, { authorization: `Bearer ${token}` });

const cancelFrom = (journey: Journey, { session, bearer }: typeof alice): Effect.Effect<Response> =>
  cancelWith(journey, {
    origin: "https://app.fidyapp.com",
    cookie: `__Host-fidy_session=${bearer}`,
    "Fidy-Session-Binding": session,
  });

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("cancels for a PAT once and voids its DaviPlata source exactly once", () =>
    Effect.gen(function* () {
      const journey = yield* openJourney;
      const exec = yield* seedPaid(journey, alice.user, "daviplata");
      const user = yield* userStoreOf(journey.runtime)(alice.user);
      const cancel = cancelAsAgent(journey);
      yield* grantPAT(journey);

      const first = yield* cancel;
      expect(first.status).toBe(200);
      const accepted = yield* bodyOf(first);
      expect(accepted).toMatchObject({
        data: { paidThrough: paidThroughOf(journey), sourceCancellation: "void-pending" },
      });
      expect(
        yield* settledRows(user, `${progress} WHERE source_cancellation_state='voided'`)
      ).toStrictEqual([voided]);

      const replay = yield* cancel;
      expect(replay.status).toBe(200);
      expect(yield* bodyOf(replay)).toStrictEqual(accepted);
      expect(yield* exec("SELECT operation FROM canonical_request_receipts")).toStrictEqual([
        { operation: "subscription.cancelSubscription" },
      ]);
      yield* exec("UPDATE pats SET revoked_at_ms=created_at_ms");
      expect((yield* cancel).status).toBe(401);
      expect(yield* journey.voids).toStrictEqual([{ source: wompiSource }]);
    })
  );

  test.effect("stores a cancellation with its receipt and alarm or not at all", () =>
    Effect.gen(function* () {
      const journey = yield* openJourney;
      const exec = yield* seedPaid(journey, alice.user, "");
      const cancel = cancelAsAgent(journey);
      const check = native(() => journey.checkWork(alice.user));
      yield* grantPAT(journey);

      const kept = exec(
        "SELECT (SELECT count(*) FROM subscription_cancellations) AS cancellations,(SELECT count(*) FROM audit_entries) AS audits,(SELECT count(*) FROM canonical_request_receipts) AS receipts"
      );

      const nothing = [{ cancellations: 0, audits: 0, receipts: 0 }];
      expect((yield* cancel).status).toBe(503);
      expect(yield* kept).toStrictEqual(nothing);
      yield* exec("UPDATE payment_sources SET method='card'");
      yield* exec(
        "CREATE TRIGGER refuse_receipt BEFORE INSERT ON canonical_request_receipts BEGIN SELECT RAISE(ABORT,'refused'); END"
      );
      expect((yield* cancel).status).toBe(503);
      expect(yield* kept).toStrictEqual(nothing);

      yield* check;
      expect(yield* check).toStrictEqual({ status: 204, repaired: "0" });
      const later = journey.now + 600_000;
      yield* exec("UPDATE payment_sources SET method='daviplata'");
      yield* seedCancellation(journey, exec, later);
      expect((yield* cancel).status).toBe(503);
      expect(yield* check).toStrictEqual({ status: 204, repaired: "1" });
      yield* exec("DROP TRIGGER refuse_receipt");
      yield* native(() =>
        journey.runtime.unsafeEvictDurableObject("core", "UserStore", { name: alice.user })
      );
      expect(yield* check).toStrictEqual({ status: 204, repaired: "0" });
      expect(
        yield* exec("SELECT next_offer_at_ms AS offer FROM subscription_cancellations")
      ).toStrictEqual([{ offer: later }]);

      yield* exec("DELETE FROM subscription_cancellations");
      yield* exec("UPDATE payment_sources SET method='card'");
      expect((yield* cancelFrom(journey, { ...alice, bearer: "9".repeat(43) })).status).toBe(401);
      const detached = yield* cancelFrom(journey, alice);
      expect(detached.status).toBe(200);
      expect(yield* bodyOf(detached)).toMatchObject({
        data: { paidThrough: paidThroughOf(journey), sourceCancellation: "detached" },
      });
    })
  );

  test.effect("restarts an errored cancellation Workflow and sends a single void", () =>
    Effect.gen(function* () {
      const journey = yield* openJourney;
      const { runtime } = journey;
      const exec = yield* seedPaid(journey, alice.user, "daviplata");
      const user = yield* userStoreOf(runtime)(alice.user);
      yield* seedCancellation(journey, exec, 1);
      yield* exec(
        "CREATE TRIGGER refuse_claim BEFORE UPDATE OF void_started_at_ms ON subscription_cancellations BEGIN SELECT RAISE(ABORT,'refused'); END"
      );
      expect(yield* native(() => journey.checkWork(alice.user))).toStrictEqual({
        status: 204,
        repaired: "1",
      });

      const workflow = {
        binding: "BILLING_COLLECTION_WORKFLOW",
        id: `source-cancel-v3-${alice.user}-${paidAttempt}`,
      };

      yield* workflowReaches(runtime)({ ...workflow, status: "errored" });
      expect(
        yield* exec(
          "SELECT void_started_at_ms AS started,verification_count AS checks FROM subscription_cancellations"
        )
      ).toStrictEqual([{ started: null, checks: 0 }]);
      expect(yield* journey.voids).toStrictEqual([]);
      yield* exec("DROP TRIGGER refuse_claim");

      const work = {
        version: 3,
        kind: "source-cancellation",
        userId: alice.user,
        paidAttemptId: paidAttempt,
      };

      const queue = yield* native(() =>
        runtime.getQueueProducer("BILLING_COLLECTION_QUEUE", "core")
      );

      yield* native(() => queue.sendBatch([{ body: work }, { body: work }]));
      expect(
        yield* settledRows(user, `${progress} WHERE source_cancellation_state='voided'`)
      ).toStrictEqual([voided]);
      yield* workflowReaches(runtime)({ ...workflow, status: "complete" });
      yield* native(() =>
        runtime.unsafeEvictDurableObject("core", "UserStore", { name: alice.user })
      );

      const repeated = yield* native(() =>
        user.fetch("https://user-store.internal/work/source-cancellation/observe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(work),
        })
      );

      expect(repeated.status).toBe(204);
      expect(yield* journey.voids).toStrictEqual([{ source: wompiSource }]);
      expect(yield* exec(progress)).toStrictEqual([voided]);
    })
  );
});
