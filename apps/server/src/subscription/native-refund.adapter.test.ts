import { admitPurge, caseDriver } from "~/test-support/erasure-purge.test-fixture";
import type { Miniflare } from "miniflare";
import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Data, Effect, Schema } from "effect";
import { expect } from "vitest";
import { alice, bob, seed } from "~/test-support/financial-user-store.test-fixture";
import {
  native,
  nativeBillingPlatform,
  providerStateOf,
  releaseProvider,
  settledCount,
} from "~/test-support/user-store.test-fixture";
import {
  type LocalRefundWork,
  type RefundRead,
  type RefundSupportAdmission,
  type VoidRecheck,
} from "./subscription-contract";

const RefundWire = Data.taggedEnum<
  | typeof RefundSupportAdmission.Encoded
  | typeof RefundRead.Encoded
  | typeof VoidRecheck.Encoded
  | typeof LocalRefundWork.Encoded
>();

const attempt = "40000000-0000-4000-8000-000000000001";

const subscription = "40000000-0000-4000-8000-000000000002";

const price = "40000000-0000-4000-8000-000000000003";

const requestId = "50000000-0000-4000-8000-000000000001";

const submitTo =
  (ns: Awaited<ReturnType<Miniflare["getDurableObjectNamespace"]>>) =>
  (
    target: string,
    expiresAtMs: number,
    { amount = "4000", key = requestId, voidCard = false } = {}
  ): Effect.Effect<Response> =>
    Effect.gen(function* () {
      const data = RefundWire.BillingRefundSupport({
        authority: {
          operatorId: "refund-reviewer",
          permission: "billing.refund",
          expiresAtMs,
        },
        input: {
          userId: alice.user,
          billingAttemptId: attempt,
          requestId: key,
          reason: "user-request",
          intent: voidCard
            ? { kind: "card-void" }
            : { kind: "refund", money: { amount, currency: "COP" } },
        },
      });

      const response = yield* native(() =>
        ns.getByName(target).fetch("https://user.invalid/billing/refund-support", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(data),
        })
      );

      return new Response(yield* native(() => response.text()), { status: response.status });
    });

const runVoidStep = (
  users: Awaited<ReturnType<Miniflare["getDurableObjectNamespace"]>>,
  id: string
): ((verification: number, target?: string) => Effect.Effect<void>) =>
  Effect.fn(function* (verification: number, target: string = alice.user) {
    const response = yield* native(() =>
      users.getByName(target).fetch("https://user.invalid/work/refund", {
        method: "POST",
        body: JSON.stringify(
          RefundWire.RunUserRefund({ userId: alice.user, refundAttemptId: id, verification })
        ),
      })
    );

    expect(response.status).toBe(204);
  });

const recheck = (
  users: Parameters<typeof runVoidStep>[0],
  refundAttemptId: string,
  expiresAtMs: number
): ((requestId: string, target?: string) => Effect.Effect<number>) =>
  Effect.fnUntraced(function* (requestId: string, target: string = alice.user) {
    const command = RefundWire.RecheckCardVoid({
      userId: alice.user,
      refundAttemptId,
      requestId,
      authority: { operatorId: "reviewer", permission: "billing.refund", expiresAtMs },
    });

    const response = yield* native(() =>
      users.getByName(target).fetch("https://user.invalid/billing/refund-support", {
        method: "POST",
        body: JSON.stringify(command),
      })
    );

    return response.status;
  });

const paidOwner = Effect.fn(function* (runtime: Miniflare) {
  const owner = yield* seed(runtime, alice, false);
  yield* seed(runtime, bob, false);
  yield* owner.exec("INSERT INTO subscriptions(id,user_id) VALUES(?,?)", subscription, alice.user);
  yield* owner.exec(
    "INSERT INTO payment_sources(id,subscription_id,billing_email,method,wompi_environment,wompi_source_id) VALUES('src',?,'payer@example.test','card','sandbox',5101)",
    subscription
  );
  yield* owner.exec(
    "INSERT INTO billing_attempts(id,subscription_id,payment_source_id,wompi_environment,wompi_reference,amount,currency,billing_period,time_zone,collection_state,status,paid_starts_at_ms,paid_ends_at_ms,price_terms) VALUES(?,?,'src','sandbox',?,'10000','COP','monthly','America/Bogota','sent','succeeded',?,?,json_object('id',?,'serviceMarket','CO','taxTreatment','not-taxable'))",
    attempt,
    subscription,
    "fidy-" + attempt,
    owner.now,
    owner.now + 86400000,
    price
  );
  yield* owner.exec(
    "INSERT INTO billing_provider_transactions(transaction_id,attempt_id,status,first_observed_at_ms,finalized_at_ms) VALUES('12345-1000000000-12345',?,'APPROVED',?,?)",
    attempt,
    owner.now,
    owner.now
  );

  return owner;
});

const lostVoid = Effect.fn(function* () {
  const runtime = yield* (yield* nativeBillingPlatform)(),
    owner = yield* paidOwner(runtime);

  const provider = yield* native(() =>
    runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", {
      name: "provider",
    })
  );

  yield* native(() =>
    provider.exec(
      "CREATE TABLE card_void_control(posts INTEGER,checks INTEGER,amount INTEGER,reference TEXT); INSERT INTO card_void_control VALUES(0,0,1,'foreign')"
    )
  );
  const users = yield* native(() => runtime.getDurableObjectNamespace("USER_STORE", "core"));
  const receipt = yield* submitTo(users)(alice.user, owner.now + 600000, { voidCard: true });
  expect(receipt.status).toBe(202);

  const accepted = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ data: Schema.Struct({ id: Schema.String }) })
  )(yield* native(() => receipt.json()));

  const id = accepted.data.id;
  yield* settledCount(1)(
    users.getByName(alice.user),
    "SELECT id FROM refund_attempts WHERE id=? AND progress='outcome-unknown'",
    id
  );

  return { users, id, owner, provider, runtime };
});

it.layer(NodeFileSystem.layer, { excludeTestServices: true })((test) => {
  test.effect("a refund response arriving during drain settles only the issued attempt", () =>
    Effect.gen(function* () {
      const runtime = yield* (yield* nativeBillingPlatform)();
      const owner = yield* paidOwner(runtime);
      const users = yield* native(() => runtime.getDurableObjectNamespace("USER_STORE", "core"));

      const provider = yield* native(() =>
        runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", {
          name: "provider",
        })
      );

      const driver = yield* caseDriver(runtime);

      yield* native(() =>
        provider.exec(
          "CREATE TABLE refund_requests(reference TEXT NOT NULL,amount INTEGER NOT NULL); CREATE TABLE held_refund(released INTEGER); INSERT INTO held_refund VALUES(0)"
        )
      );
      expect((yield* submitTo(users)(alice.user, owner.now + 600000)).status).toBe(202);
      yield* settledCount(1)(yield* providerStateOf(runtime), "SELECT 1 FROM refund_requests");
      expect((yield* admitPurge(runtime)).status).toBe(202);
      yield* releaseProvider(runtime)("held_refund");
      yield* settledCount(1)(
        owner.user,
        "SELECT id FROM refund_attempts WHERE status='succeeded' AND verified_status='APPROVED'"
      );
      expect(
        yield* driver
          .step()
          .pipe(Effect.repeat({ until: (phase) => phase === "Sealing", times: 4 }))
      ).toBe("Sealing");
      expect(yield* native(() => provider.exec("SELECT count(*) n FROM refund_requests"))).toEqual([
        { n: 1 },
      ]);
    })
  );
  test.effect("a lost evidence write consumes the request without reporting success", () =>
    Effect.gen(function* () {
      const { users, owner, provider, id } = yield* lostVoid();
      const check = recheck(users, id, owner.now + 600000);
      const run = runVoidStep(users, id);

      yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], (step) => run(step));
      yield* owner.exec("UPDATE refund_attempts SET last_verification_at_ms=1");
      yield* owner.exec(
        "CREATE TRIGGER skip_evidence BEFORE UPDATE OF verified_status ON refund_attempts BEGIN SELECT RAISE(IGNORE); END"
      );
      yield* native(() =>
        provider.exec("UPDATE card_void_control SET amount=1000000,reference=?", "fidy-" + attempt)
      );
      expect(yield* check(requestId)).toBe(503);
      expect(yield* check(requestId)).toBe(202);
      expect(yield* owner.exec("SELECT status,verified_status FROM refund_attempts")).toEqual([
        { status: "pending", verified_status: null },
      ]);
      expect(
        yield* native(() => provider.exec("SELECT posts,checks FROM card_void_control"))
      ).toEqual([{ posts: 1, checks: 9 }]);
    })
  );
  test.effect("an exhausted void permits one audited GET per support request during drain", () =>
    Effect.gen(function* () {
      const { users, owner, runtime, provider, id } = yield* lostVoid();
      const check = recheck(users, id, owner.now + 600000);
      const driver = yield* caseDriver(runtime);
      const run = runVoidStep(users, id);

      expect(yield* check(requestId)).toBe(404);

      yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], (step) => run(step));
      expect((yield* admitPurge(runtime)).status).toBe(202);
      expect(yield* driver.step().pipe(Effect.repeat({ times: 2 }))).toBe("Draining");
      expect(yield* check(requestId)).toBe(429);
      yield* owner.exec("UPDATE refund_attempts SET last_verification_at_ms=1");
      expect(yield* check(requestId, bob.user)).toBe(403);
      expect(yield* recheck(users, id, 1)(requestId)).toBe(403);
      expect(yield* Effect.all([check(requestId), check(requestId)], { concurrency: 2 })).toEqual([
        202, 202,
      ]);
      expect(yield* check(alice.session)).toBe(429);
      expect(yield* driver.step()).toBe("Draining");
      yield* owner.exec("UPDATE card_void_rechecks SET claimed_at_ms=1");
      yield* native(() =>
        provider.exec("UPDATE card_void_control SET amount=1000000,reference=?", "fidy-" + attempt)
      );
      expect(yield* check(requestId)).toBe(202);
      expect(yield* check(alice.session)).toBe(204);
      expect(yield* check(alice.session)).toBe(204);
      yield* run(0);
      expect(
        yield* native(() => provider.exec("SELECT posts,checks FROM card_void_control"))
      ).toEqual([{ posts: 1, checks: 10 }]);
      expect(
        yield* owner.exec("SELECT count(*) n FROM card_void_rechecks WHERE operator_id='reviewer'")
      ).toEqual([{ n: 2 }]);
      expect(yield* owner.exec("SELECT status,verification_attempts FROM refund_attempts")).toEqual(
        [{ status: "succeeded", verification_attempts: 8 }]
      );
      expect(yield* driver.step()).toBe("Sealing");
      expect(yield* check(alice.session)).toBe(404);
    })
  );
  test.effect("draining reconciles a claimed void once and never repeats its POST", () =>
    Effect.gen(function* () {
      const { users, id, owner, provider, runtime } = yield* lostVoid();
      const driver = yield* caseDriver(runtime);
      const run = runVoidStep(users, id);

      expect((yield* admitPurge(runtime)).status).toBe(202);
      expect(yield* driver.step().pipe(Effect.repeat({ times: 2 }))).toBe("Draining");
      expect(
        (yield* submitTo(users)(alice.user, owner.now + 600000, { key: bob.user })).status
      ).toBe(403);
      yield* run(0);
      yield* run(1, bob.user);
      yield* run(1);
      expect(yield* driver.step()).toBe("Draining");
      expect(yield* owner.exec("SELECT status,verification_attempts FROM refund_attempts")).toEqual(
        [{ status: "pending", verification_attempts: 1 }]
      );
      yield* native(() =>
        provider.exec("UPDATE card_void_control SET amount=1000000,reference=?", "fidy-" + attempt)
      );
      yield* Effect.all([run(2), run(2)], { concurrency: 2 });
      yield* run(0);
      expect(
        yield* native(() => provider.exec("SELECT posts,checks FROM card_void_control"))
      ).toEqual([{ posts: 1, checks: 2 }]);
      expect(yield* owner.exec("SELECT status,verified_status FROM refund_attempts")).toEqual([
        { status: "succeeded", verified_status: "VOIDED" },
      ]);
      expect(yield* driver.step()).toBe("Sealing");
      expect(
        yield* driver
          .step()
          .pipe(Effect.repeat({ until: (phase) => phase === "ExternalPending", times: 6 }))
      ).toBe("ExternalPending");
    })
  );
  test.effect.each([422, 503] as const)(
    "retains a refund after HTTP %i through repeated erasure checks without a second submission",
    (status) =>
      Effect.gen(function* () {
        const runtime = yield* (yield* nativeBillingPlatform)();
        const owner = yield* paidOwner(runtime);
        const users = yield* native(() => runtime.getDurableObjectNamespace("USER_STORE", "core"));

        const provider = yield* native(() =>
          runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", {
            name: "provider",
          })
        );

        yield* native(() =>
          provider.exec(
            "CREATE TABLE refund_requests(reference TEXT NOT NULL,amount INTEGER NOT NULL); CREATE TABLE refund_unavailable(status INTEGER)"
          )
        );

        yield* native(() => provider.exec("INSERT INTO refund_unavailable VALUES(?)", status));
        const response = yield* submitTo(users)(alice.user, owner.now + 600000);
        expect(response.status).toBe(202);

        const receipt = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ data: Schema.Struct({ id: Schema.String }) })
        )(yield* native(() => response.json()));

        yield* settledCount(1)(
          owner.user,
          "SELECT id FROM refund_attempts WHERE progress='outcome-unknown'"
        );

        const driver = yield* caseDriver(runtime);

        expect((yield* admitPurge(runtime)).status).toBe(202);
        const run = runVoidStep(users, receipt.data.id);
        expect(yield* recheck(users, receipt.data.id, owner.now + 600000)(requestId)).toBe(404);

        yield* run(0);
        yield* run(1);
        expect(yield* driver.step().pipe(Effect.repeat({ times: 3 }))).toBe("Draining");
        expect(yield* owner.exec("SELECT status,amount_in_cents FROM refund_attempts")).toEqual([
          { status: "pending", amount_in_cents: 400000 },
        ]);
        expect(
          yield* native(() => provider.exec("SELECT count(*) n FROM refund_requests"))
        ).toEqual([{ n: 1 }]);
      })
  );
  test.effect(
    "binds sandbox refund acceptance, exact replay and bounded reservations to the original paid User",
    Effect.fnUntraced(function* () {
      const runtime = yield* (yield* nativeBillingPlatform)();

      const provider = yield* native(() =>
        runtime.unsafeGetDurableObjectStorage("wompi-fixture", "ProviderState", {
          name: "provider",
        })
      );

      yield* native(() =>
        provider.exec(
          "CREATE TABLE refund_requests(reference TEXT NOT NULL,amount INTEGER NOT NULL)"
        )
      );
      const owner = yield* paidOwner(runtime);
      const ns = yield* native(() => runtime.getDurableObjectNamespace("USER_STORE", "core"));
      const submit = submitTo(ns);
      const expires = owner.now + 600000;
      expect((yield* submit(bob.user, expires)).status).toBe(403);
      expect((yield* submit(alice.user, owner.now - 1)).status).toBe(403);

      const [first, replay] = yield* Effect.all(
        [submit(alice.user, expires), submit(alice.user, expires)],
        { concurrency: 2 }
      );

      expect(first.status).toBe(202);
      expect(replay.status).toBe(202);

      const accepted = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ data: Schema.Struct({ id: Schema.String, status: Schema.String }) })
      )(yield* native(() => first.json()));

      expect(yield* native(() => replay.json())).toMatchObject({
        data: { id: accepted.data.id },
      });
      expect((yield* submit(alice.user, expires, { amount: "5000" })).status).toBe(409);
      expect((yield* submit(alice.user, expires, { amount: "8000", key: bob.user })).status).toBe(
        409
      );
      expect(
        yield* owner.exec(
          "SELECT user_id,request_id,amount_in_cents FROM refund_attempts WHERE request_id IS NOT NULL"
        )
      ).toEqual([{ user_id: alice.user, request_id: requestId, amount_in_cents: 400000 }]);
      yield* settledCount(1)(
        ns.getByName(alice.user),
        "SELECT status FROM refund_attempts WHERE id=? AND status='succeeded'",
        accepted.data.id
      );
      expect(
        yield* native(() => provider.exec("SELECT count(*) AS count FROM refund_requests"))
      ).toEqual([{ count: 1 }]);
      expect(
        yield* owner.exec(
          "SELECT count(*) AS count FROM subscription_renewal_fences WHERE user_id=?",
          alice.user
        )
      ).toEqual([{ count: 1 }]);

      const receipt = yield* native(() =>
        ns.getByName(alice.user).fetch("https://user.invalid/billing/refund-support", {
          method: "POST",
          body: JSON.stringify(
            RefundWire.ReadBillingRefund({
              authority: {
                operatorId: "operator",
                permission: "billing.refund",
                expiresAtMs: expires,
              },
              userId: alice.user,
              refundAttemptId: accepted.data.id,
            })
          ),
        })
      );

      const replayWork = RefundWire.RunUserRefund({
        userId: alice.user,
        refundAttemptId: accepted.data.id,
        verification: 0,
      });

      yield* Effect.forEach(
        [alice.user, bob.user],
        Effect.fnUntraced(function* (named) {
          const retry = yield* native(() =>
            ns.getByName(named).fetch("https://user.invalid/work/refund", {
              method: "POST",
              body: JSON.stringify(replayWork),
            })
          );

          expect(retry.status).toBe(204);
        }),
        { discard: true }
      );

      expect(
        yield* native(() => provider.exec("SELECT count(*) AS count FROM refund_requests"))
      ).toEqual([{ count: 1 }]);
      expect(yield* native(() => receipt.json())).toMatchObject({
        data: {
          id: accepted.data.id,
          status: "succeeded",
          money: { amount: "4000", currency: "COP" },
        },
      });
    })
  );
  test.effect(
    "a lost sandbox card-void response stays pending until exact read-only confirmation and never repeats the charge mutation",
    () =>
      Effect.gen(function* () {
        const { users, id, owner, provider } = yield* lostVoid();
        const run = runVoidStep(users, id);
        yield* run(0);
        yield* run(1, bob.user);
        yield* run(1);
        expect(
          yield* owner.exec(
            "SELECT status,verified_status,verification_attempts FROM refund_attempts WHERE id=?",
            id
          )
        ).toEqual([{ status: "pending", verified_status: null, verification_attempts: 1 }]);
        expect(
          yield* native(() => provider.exec("SELECT posts,checks FROM card_void_control"))
        ).toEqual([{ posts: 1, checks: 1 }]);
        yield* native(() =>
          provider.exec(
            "UPDATE card_void_control SET amount=1000000,reference=?",
            "fidy-" + attempt
          )
        );
        yield* run(1);
        yield* run(2);
        yield* run(2);
        yield* run(0);
        expect(
          yield* owner.exec(
            "SELECT status,verified_status,verification_attempts FROM refund_attempts WHERE id=?",
            id
          )
        ).toEqual([{ status: "succeeded", verified_status: "VOIDED", verification_attempts: 2 }]);
        expect(
          yield* native(() => provider.exec("SELECT posts,checks FROM card_void_control"))
        ).toEqual([{ posts: 1, checks: 2 }]);
      })
  );
});
