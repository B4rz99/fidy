import type { Miniflare } from "miniflare";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Context, Effect, Layer, Schema } from "effect";
import { expect } from "vitest";
import { UserId } from "~/identity/model.pure";
import { ownerCheckUrl } from "~/maintenance/maintenance-contract";
import { browserOrigins } from "~/runtime/runtime-contract";
import { caseDriver } from "~/test-support/erasure-purge.test-fixture";
import {
  type NativeSubject,
  alice,
  bob,
  nativeIngress,
  seed,
} from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativeBillingPlatform,
  providerStateOf,
  releaseProvider,
  settledRows,
  workflowReaches,
} from "~/test-support/user-store.test-fixture";
import { RefundAttemptId, RefundRequestId, type StartRefundInput } from "./model.pure";
import {
  LocalRefundWork,
  RefundRead,
  RefundSupportAdmission,
  VoidRecheck,
} from "./subscription-contract";

const carol: NativeSubject = {
  user: "10000000-0000-4000-8000-000000000053",
  session: "10000000-0000-4000-8000-000000000063",
  bearer: "3".repeat(43),
};

const dave: NativeSubject = {
  user: "10000000-0000-4000-8000-000000000054",
  session: "10000000-0000-4000-8000-000000000064",
  bearer: "4".repeat(43),
};

const refundedCharge = "20000000-0000-4000-8000-000000000001";

const voidedCharge = "20000000-0000-4000-8000-000000000002";

const voidedTransaction = "12345-1000000000-12345";

const chargedCents = 2_890_000;

const subscription = "20000000-0000-4000-8000-000000000003";

type Intent = (typeof StartRefundInput.Encoded)["intent"];

const partial = (amount: string): Intent => ({
  kind: "refund",
  money: { amount, currency: "COP" },
});

const authority = {
  operatorId: "billing-operator",
  expiresAtMs: Number.MAX_SAFE_INTEGER,
  permission: "billing.refund",
} as const;

class Billing extends Context.Service<Billing, Miniflare>()(
  "@fidy/server/subscription/refund-journey.adapter.test/Billing"
) {}

const billing = Layer.effect(
  Billing,
  nativeBillingPlatform.pipe(Effect.flatMap((create) => create()))
).pipe(Layer.provideMerge(NodeFileSystem.layer));

const chargedUser = Effect.fnUntraced(function* (runtime: Miniflare, subject: NativeSubject) {
  const { exec, user, now } = yield* seed(runtime, subject, false);
  yield* exec("INSERT INTO subscriptions(id,user_id) VALUES(?,?)", subscription, subject.user);
  yield* exec(
    "INSERT INTO payment_sources(id,subscription_id,method,wompi_source_id,wompi_environment) VALUES('source',?,'card',5101,'sandbox')",
    subscription
  );
  yield* Effect.forEach(
    [
      { charge: refundedCharge, transaction: "12345-1000000001-12345" },
      { charge: voidedCharge, transaction: voidedTransaction },
    ],
    Effect.fnUntraced(function* ({ charge, transaction }) {
      yield* exec(
        `INSERT INTO billing_attempts(id,subscription_id,payment_source_id,paid_starts_at_ms,paid_ends_at_ms,wompi_environment,wompi_reference,amount,currency,collection_state,status,finalized_at_ms,created_at_ms,price_terms)
         VALUES(?,?,'source',?,?,'sandbox','fidy-'||?,'28900','COP','sent','succeeded',?,?,json_object('id','22700000-0000-4000-8000-000000000002','serviceMarket','CO','taxTreatment','not-taxable'))`,
        charge,
        subscription,
        now,
        now + 1,
        charge,
        now,
        now
      );
      yield* exec(
        "INSERT INTO billing_provider_transactions(transaction_id,attempt_id,status) VALUES(?,?,'APPROVED')",
        transaction,
        charge
      );
    }),
    { discard: true }
  );

  const post = (path: string, body: string): Effect.Effect<{ status: number; text: string }> =>
    native(() =>
      user
        .fetch(`https://user.invalid${path}`, { method: "POST", body })
        .then((response) => response.text().then((text) => ({ status: response.status, text })))
    );

  const start = (billingAttemptId: string, intent: Intent): ReturnType<typeof post> =>
    post(
      "/billing/refund-support",
      JSON.stringify(
        RefundSupportAdmission.make({
          authority,
          input: {
            userId: subject.user,
            billingAttemptId,
            requestId: billingAttemptId,
            intent,
            reason: "user-request",
          },
        })
      )
    );

  const read = (refundAttemptId: RefundAttemptId): ReturnType<typeof post> =>
    post(
      "/billing/refund-support",
      JSON.stringify(
        RefundRead.make({ authority, userId: UserId.make(subject.user), refundAttemptId })
      )
    );

  const deliver = (refundAttemptId: RefundAttemptId, verification: number): Effect.Effect<number> =>
    post(
      "/work/refund",
      JSON.stringify(
        LocalRefundWork.make({ userId: UserId.make(subject.user), refundAttemptId, verification })
      )
    ).pipe(Effect.map(({ status }) => status));

  const recheck = (refundAttemptId: RefundAttemptId, requestId: string): Effect.Effect<number> =>
    post(
      "/billing/refund-support",
      JSON.stringify(
        VoidRecheck.make({
          authority,
          userId: UserId.make(subject.user),
          refundAttemptId,
          requestId: RefundRequestId.make(requestId),
        })
      )
    ).pipe(Effect.map(({ status }) => status));

  return { exec, user, subject, start, read, deliver, recheck };
});

type ChargedUser = Effect.Success<ReturnType<typeof chargedUser>>;

const Accepted = Schema.fromJsonString(
  Schema.Struct({ data: Schema.Struct({ id: RefundAttemptId }) })
);

const acceptedId = (text: string): Effect.Effect<RefundAttemptId> =>
  Schema.decodeEffect(Accepted)(text).pipe(
    Effect.map(({ data }) => data.id),
    Effect.orDie
  );

const accept = Effect.fnUntraced(function* (
  { start }: ChargedUser,
  charge: string,
  intent: Intent
) {
  const { status, text } = yield* start(charge, intent);
  expect(status).toBe(202);

  return yield* acceptedId(text);
});

const providerStorage = Effect.fnUntraced(function* (runtime: Miniflare) {
  yield* providerStateOf(runtime);

  const storage = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", { name: "provider" })
  );

  yield* native(() =>
    storage.exec("CREATE TABLE IF NOT EXISTS refund_requests(reference TEXT,amount INTEGER)")
  );

  return (query: string): ReturnType<typeof storage.exec> => storage.exec(query);
});

const refundsPosted = (
  query: Effect.Success<ReturnType<typeof providerStorage>>,
  id: RefundAttemptId
): Effect.Effect<ReadonlyArray<unknown>> =>
  native(() => query(`SELECT amount FROM refund_requests WHERE reference='${id}'`));

const refundState = ({ exec }: ChargedUser, id: RefundAttemptId): ReturnType<typeof exec> =>
  exec(
    "SELECT status,progress,verification_attempts AS checks FROM refund_attempts WHERE id=?",
    id
  );

const startErasure = (
  runtime: Miniflare,
  { session, bearer }: NativeSubject
): Effect.Effect<number> =>
  native(() =>
    nativeIngress(runtime)("https://api.fidyapp.com/web/privacy/erasure", {
      method: "POST",
      headers: {
        origin: browserOrigins.production,
        "content-type": "application/json",
        "Fidy-Session-Binding": session,
        cookie: `__Host-fidy_session=${bearer}`,
      },
      body: '{"confirm":true}',
    })
  ).pipe(Effect.map(({ status }) => status));

const erasureOf = Effect.fnUntraced(function* (runtime: Miniflare, { user }: NativeSubject) {
  const { step, storage } = yield* caseDriver(runtime);

  const next = step().pipe(
    Effect.andThen(
      native(() => storage.exec("SELECT state FROM erasure_cases WHERE user_id=?", user))
    ),
    Effect.map(([row]) => row?.state)
  );

  return { next };
});

const finished = (
  runtime: Miniflare,
  { subject }: ChargedUser,
  work: string
): Effect.Effect<void> =>
  workflowReaches(runtime)({
    binding: "BILLING_REFUND_WORKFLOW",
    id: `refund-${subject.user}-${work}`,
    status: "complete",
  });

it.layer(billing, { excludeTestServices: true })((test) => {
  test.effect("retains an accepted refund across erasure and restart before its first offer", () =>
    Effect.gen(function* () {
      const runtime = yield* Billing;
      const query = yield* providerStorage(runtime);

      const subject = {
        user: "10000000-0000-4000-8000-000000000055",
        session: "10000000-0000-4000-8000-000000000065",
        bearer: "5".repeat(43),
      };

      const owner = yield* chargedUser(runtime, subject);
      yield* owner.exec(
        "CREATE TRIGGER defer_offer AFTER INSERT ON refund_attempts BEGIN UPDATE refund_attempts SET dispatch_last_attempt_at_ms=4102444800000 WHERE id=NEW.id; END"
      );
      const id = yield* accept(owner, refundedCharge, partial("28900"));
      yield* owner.exec("DROP TRIGGER defer_offer");

      expect(yield* startErasure(runtime, subject)).toBe(202);
      const erasure = yield* erasureOf(runtime, subject);
      expect(yield* erasure.next).toBe("Draining");
      expect(yield* refundsPosted(query, id)).toStrictEqual([]);
      yield* native(() =>
        runtime.unsafeEvictDurableObject("core", "UserStore", { name: subject.user })
      );
      yield* owner.exec("UPDATE refund_attempts SET dispatch_last_attempt_at_ms=1");
      yield* native(() => owner.user.fetch(ownerCheckUrl, { method: "POST", body: "" }));
      yield* finished(runtime, owner, `${id}-0`);
      expect(yield* refundState(owner, id)).toMatchObject([{ status: "succeeded" }]);
      expect(yield* refundsPosted(query, id)).toStrictEqual([{ amount: chargedCents }]);
      expect(yield* erasure.next).toBe("Sealing");
    })
  );

  test.effect("accepts two identical requests as one refund that reaches Wompi once", () =>
    Effect.gen(function* () {
      const runtime = yield* Billing;
      const query = yield* providerStorage(runtime);
      const owner = yield* chargedUser(runtime, carol);
      const request = owner.start(refundedCharge, partial("10000.50"));
      const replies = yield* Effect.all([request, request], { concurrency: "unbounded" });
      expect(replies.map(({ status }) => status)).toStrictEqual([202, 202]);

      const ids = yield* Effect.forEach(replies, ({ text }) => acceptedId(text));

      const attempts = yield* settledRows(
        owner.user,
        "SELECT id FROM refund_attempts WHERE status='succeeded'"
      );

      const id = RefundAttemptId.make(String(attempts[0]?.["id"]));
      expect(ids).toStrictEqual([id, id]);
      expect(yield* owner.exec("SELECT id FROM refund_attempts")).toStrictEqual([{ id }]);
      yield* finished(runtime, owner, `${id}-0`);
      yield* native(() =>
        runtime.unsafeEvictDurableObject("core", "UserStore", { name: carol.user })
      );
      expect(yield* owner.deliver(id, 0)).toBe(204);
      expect(yield* refundsPosted(query, id)).toStrictEqual([{ amount: 1_000_050 }]);
      expect(yield* owner.exec("SELECT user_id FROM subscription_renewal_fences")).toStrictEqual([
        { user_id: carol.user },
      ]);

      const found = yield* owner.read(id);
      expect(found.status).toBe(200);
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(found.text)
      ).toMatchObject({
        data: { id, status: "succeeded", money: { amount: "10000.5", currency: "COP" } },
      });
    })
  );

  test.effect(
    "waits across restart for a held refund, a lost void and the matching original writer",
    () =>
      Effect.gen(function* () {
        const runtime = yield* Billing;
        const query = yield* providerStorage(runtime);
        const owner = yield* chargedUser(runtime, alice);
        yield* native(() =>
          query(
            "CREATE TABLE card_void_control(posts INTEGER,checks INTEGER,amount INTEGER,reference TEXT)"
          )
        );
        yield* native(() =>
          query(
            `INSERT INTO card_void_control VALUES(0,0,${chargedCents - 1},'fidy-${voidedCharge}')`
          )
        );
        const calls = native(() => query("SELECT posts,checks FROM card_void_control"));

        const voided = yield* accept(owner, voidedCharge, { kind: "card-void" });
        yield* finished(runtime, owner, `${voided}-0`);
        expect(yield* calls).toStrictEqual([{ posts: 1, checks: 0 }]);
        yield* owner.exec("UPDATE refund_attempts SET dispatch_last_attempt_at_ms=1");
        yield* native(() => owner.user.fetch(ownerCheckUrl, { method: "POST", body: "" }));
        yield* finished(runtime, owner, `${voided}-1`);
        expect(yield* calls).toStrictEqual([{ posts: 1, checks: 1 }]);
        const unconfirmed = { status: "pending", progress: "outcome-unknown" };
        expect(yield* refundState(owner, voided)).toStrictEqual([{ ...unconfirmed, checks: 1 }]);

        yield* native(() => query("CREATE TABLE held_refund(released INTEGER)"));
        yield* native(() => query("INSERT INTO held_refund VALUES(0)"));
        const held = yield* accept(owner, refundedCharge, partial("28900"));
        yield* settledRows(
          yield* providerStateOf(runtime),
          "SELECT 1 FROM refund_requests WHERE reference=?",
          held
        );
        const key = "users/" + alice.user + "/late";
        const email = yield* native(() => runtime.getR2Bucket("EMAIL_BUCKET", "core"));
        yield* owner.exec(
          "INSERT INTO original_writers(nonce,bucket,object_key) VALUES('writer','email',?)",
          key
        );
        expect(yield* startErasure(runtime, alice)).toBe(202);
        const erasure = yield* erasureOf(runtime, alice);
        expect(yield* erasure.next).toBe("Draining");
        yield* releaseProvider(runtime)("held_refund");
        yield* finished(runtime, owner, `${held}-0`);
        expect(yield* refundState(owner, held)).toStrictEqual([
          { status: "succeeded", progress: "verifying", checks: 0 },
        ]);
        expect(yield* refundsPosted(query, held)).toStrictEqual([{ amount: chargedCents }]);

        const verify = Effect.fnUntraced(function* (verification: number) {
          const work = owner.deliver(voided, verification);

          expect(yield* Effect.all([work, work], { concurrency: "unbounded" })).toStrictEqual([
            204, 204,
          ]);
          expect(yield* calls).toStrictEqual([{ posts: 1, checks: verification }]);
        });

        yield* Effect.forEach([2, 3, 4, 5, 6, 7, 8], verify, { discard: true });
        yield* owner.exec(
          "UPDATE refund_attempts SET last_verification_at_ms=1 WHERE id=?",
          voided
        );
        const unresolved = owner.recheck(voided, refundedCharge);
        expect(
          yield* Effect.all([unresolved, unresolved], { concurrency: "unbounded" })
        ).toStrictEqual([202, 202]);
        expect(yield* calls).toStrictEqual([{ posts: 1, checks: 9 }]);
        expect(yield* owner.exec("SELECT request_id AS id FROM card_void_rechecks")).toStrictEqual([
          { id: refundedCharge },
        ]);
        expect(yield* refundState(owner, voided)).toStrictEqual([{ ...unconfirmed, checks: 8 }]);
        yield* native(() =>
          runtime.unsafeEvictDurableObject("core", "UserStore", { name: alice.user })
        );
        expect(yield* owner.deliver(voided, 0)).toBe(204);
        expect(yield* erasure.next).toBe("Draining");

        yield* native(() => query(`UPDATE card_void_control SET amount=${chargedCents}`));
        yield* owner.exec("UPDATE card_void_rechecks SET claimed_at_ms=1");
        expect(yield* owner.recheck(voided, voidedCharge)).toBe(204);
        expect(yield* calls).toStrictEqual([{ posts: 1, checks: 10 }]);
        expect(yield* refundState(owner, voided)).toStrictEqual([
          { status: "succeeded", progress: "outcome-unknown", checks: 8 },
        ]);
        expect(yield* erasure.next).toBe("Draining");
        yield* native(() => email.put(key, "alice", { customMetadata: { writer: "earlier" } }));
        expect(yield* erasure.next).toBe("Draining");
        yield* native(() => email.put(key, "alice", { customMetadata: { writer: "writer" } }));
        expect(yield* erasure.next).toBe("Sealing");
        expect(yield* owner.recheck(voided, voidedCharge)).toBe(404);
        expect(yield* erasure.next).toBe("Erasing");
        expect(
          yield* erasure.next.pipe(
            Effect.repeat({ until: (state) => state === "ExternalPending", times: 12 })
          )
        ).toBe("ExternalPending");
        expect(yield* native(() => email.head(key))).toBeNull();
      })
  );

  test.effect.each([
    { status: 503, subject: bob },
    { status: 422, subject: dave },
  ])(
    "never repeats a refund that Wompi answered with $status and keeps its erasure draining",
    (scenario) =>
      Effect.gen(function* () {
        const runtime = yield* Billing;
        const query = yield* providerStorage(runtime);
        const owner = yield* chargedUser(runtime, scenario.subject);
        yield* native(() =>
          query(`CREATE TABLE refund_unavailable AS SELECT ${scenario.status} AS status`)
        );
        const id = yield* accept(owner, refundedCharge, partial("100"));
        yield* finished(runtime, owner, `${id}-0`);
        yield* native(() => query("DROP TABLE refund_unavailable"));

        expect(yield* startErasure(runtime, scenario.subject)).toBe(202);
        const erasure = yield* erasureOf(runtime, scenario.subject);
        expect(yield* erasure.next).toBe("Draining");
        expect(yield* owner.deliver(id, 0)).toBe(204);
        expect(yield* owner.deliver(id, 1)).toBe(204);
        expect(yield* erasure.next).toBe("Draining");
        expect(yield* refundsPosted(query, id)).toStrictEqual([{ amount: 10_000 }]);
        expect(yield* refundState(owner, id)).toStrictEqual([
          { status: "pending", progress: "outcome-unknown", checks: 0 },
        ]);
      })
  );
});
